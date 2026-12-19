#!/usr/bin/env node
// Operator CLI for the offline evaluation and reversible strategy-release flow.
//
// Run through `pnpm eval -- <command> ...` (see package.json). No command here
// dispatches a model call unless `run --authorize --profile <hash> --count <n>
// --cap-cny <n>` explicitly authorizes the exact frozen profile and spend cap.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Release } from '../../server/strategy';
import { blind, recordVotes, type Vote } from './blind';
import { validateControls } from './controls';
import { fingerprint } from './integrity';
import {
  applyRelease, disableRelease, nominate, prepareRelease, readTargetConfig, rollbackRelease,
  statusRelease, verifyRelease,
} from './promotion';
import {
  readFreeze, register, registerAt, referenceStudy, type Condition, type Experiment, type Pack, type Split,
} from './registration';
import { report } from './report';
import { collect, importBill, runSeries } from './trials';

type Options = Record<string, string | true>;

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

const stdio: CliIo = {
  out: line => { process.stdout.write(line + '\n'); },
  err: line => { process.stderr.write(line + '\n'); },
};

const USAGE = [
  'Frankenstein 离线评测与策略发布 CLI（不会隐式产生付费调用）',
  '',
  '  controls [--pack <pack.json>]',
  '  register --split <public|discovery|holdout> (--dir <dir> | --name <name>) --experiment <experiment.json>',
  '           [--pack <pack.json>] [--prior <discovery-dir> [--nomination <hash>]]',
  '  纯对照留出集使用 G、reference 和三组预算，需 --prior，禁止附带策略提名。',
  '  run --dir <dir> [--authorize --profile <freeze-fingerprint> --count <n> --cap-cny <n>]',
  '  report --dir <dir> [--out <report.json>]',
  '  import-bill --dir <dir> --attempt <hash> --billed-cny <n> --receipt <file>',
  '  blind --dir <dir> --condition <condition> --arm <arm> --other <arm>',
  '  votes --dir <dir> --condition <condition> --arm <arm> --other <arm> --input <packet.json>',
  '  nominate --dir <discovery-dir> [--create]',
  '  verify-release --discovery <dir> --holdout <dir> --db <db>',
  '  prepare-release --discovery <dir> --holdout <dir> --regression <hash> --db <db> [--out <release.json>]',
  '  apply --release <release.json> --discovery <dir> --holdout <dir> --db <db> --project <dir>',
  '        --prior <hash|none> --approve <release-version>',
  '  rollback --db <db> --project <dir> --to <hash> --prior <hash|none> --approve <hash>',
  '  disable --db <db> --project <dir> --prior <hash|none> --approve disabled',
  '  status --db <db> --project <dir>',
].join('\n');

export function parseArgs(argv: string[]) {
  if (argv[0] === '--') argv = argv.slice(1);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h')
    return { command: 'help', options: {} as Options };
  const [command, ...rest] = argv;
  const options: Options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (!arg.startsWith('--') || arg.length < 3) throw new Error('无法解析的参数：' + arg);
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const key = arg.slice(2, eq);
      if (Object.hasOwn(options, key)) throw new Error('重复选项 --' + key);
      options[key] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (Object.hasOwn(options, key)) throw new Error('重复选项 --' + key);
    const next = rest[i + 1];
    if (key === 'json' || key === 'confirm') {
      options[key] = true;
      continue;
    }
    if (next !== undefined && !next.startsWith('--')) { options[key] = next; i += 1; }
    else options[key] = true;
  }
  return { command, options };
}

function allow(options: Options, keys: string[]) {
  for (const key of Object.keys(options)) if (!keys.includes(key)) throw new Error('未知选项 --' + key);
}

function required(options: Options, key: string) {
  const value = options[key];
  if (typeof value !== 'string' || !value) throw new Error('缺少 --' + key);
  return value;
}

const optional = (options: Options, key: string) => typeof options[key] === 'string' ? options[key] as string : undefined;
const flag = (options: Options, key: string) => options[key] === true || options[key] === 'true';

function readJson<T>(file: string, label: string): T {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('找不到' + label + '：' + file);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; }
  catch { throw new Error(label + '不是合法 JSON：' + file); }
}

function writeJsonOnce(file: string, value: unknown) {
  const target = path.resolve(file);
  if (fs.existsSync(target)) throw new Error('输出文件已存在，拒绝覆盖：' + target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return target;
}

function experimentDirectory(options: Options) {
  const dir = optional(options, 'dir');
  const name = optional(options, 'name');
  if (dir && name) throw new Error('--dir 与 --name 只能二选一');
  if (name) return registerAt(name);
  if (dir) return path.resolve(dir);
  throw new Error('缺少 --dir（或 --name）');
}

function priorOption(options: Options) {
  const value = required(options, 'prior');
  if (value === 'none') return null;
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('--prior 必须是 64 位版本摘要或 none');
  return value;
}

async function registerCommand(options: Options) {
  allow(options, ['dir', 'name', 'split', 'experiment', 'pack', 'prior', 'nomination']);
  const dir = experimentDirectory(options);
  const split = required(options, 'split') as Split;
  if (!['public', 'discovery', 'holdout'].includes(split))
    throw new Error('--split 必须是 public、discovery 或 holdout');
  const experiment = readJson<Experiment>(required(options, 'experiment'), '实验登记');
  const packFile = optional(options, 'pack');
  const pack = packFile ? readJson<Pack>(packFile, '题包') : undefined;
  const priorDir = optional(options, 'prior');
  const nominationHash = optional(options, 'nomination');
  if (split === 'public') {
    if (pack || priorDir || nominationHash)
      throw new Error('公开诊断集不能附加 --pack、--prior 或 --nomination');
    const freeze = await register(dir, experiment, 'public');
    return { dir, profile: fingerprint(freeze), split, cases: freeze.cases.length };
  }
  if (!pack) throw new Error('登记 ' + split + ' 需要 --pack');
  if (split === 'discovery') {
    if (priorDir || nominationHash) throw new Error('发现集不能附带 --prior 或 --nomination');
    const freeze = await register(dir, experiment, 'discovery', pack);
    return { dir, profile: fingerprint(freeze), split, cases: freeze.cases.length };
  }
  if (priorDir && referenceStudy(experiment)) {
    const prior = readFreeze(priorDir, true);
    const freeze = await register(dir, experiment, 'holdout', pack, prior, nominationHash);
    return { dir, profile:fingerprint(freeze), split, cases:freeze.cases.length, comparisonOnly:true, parent:freeze.parent };
  }
  if (!priorDir || !nominationHash)
    throw new Error('留出登记需要 --prior <发现集目录> 与 --nomination <提名摘要>');
  const prior = readFreeze(priorDir, true);
  const current = nominate(priorDir);
  if (current.hash !== nominationHash)
    throw new Error('--nomination 与发现集当前提名摘要不一致');
  const freeze = await register(dir, experiment, 'holdout', pack, prior, nominationHash);
  return {
    dir, profile: fingerprint(freeze), split, cases: freeze.cases.length,
    nomination: nominationHash, parent: freeze.parent,
  };
}

async function runCommand(options: Options) {
  allow(options, ['dir', 'authorize', 'profile', 'count', 'cap-cny']);
  const dir = path.resolve(required(options, 'dir'));
  const authorize = flag(options, 'authorize');
  const profile = optional(options, 'profile');
  const countText = optional(options, 'count');
  const capText = optional(options, 'cap-cny');
  let authorization: { profile: string; count: number; capCny: number } | undefined;
  if (!authorize) {
    if (profile !== undefined || countText !== undefined || capText !== undefined)
      throw new Error('--profile、--count、--cap-cny 只能与 --authorize 一起使用；本次不会派发');
  } else {
    if (!profile || !countText || !capText)
      throw new Error('--authorize 需要同时提供 --profile、--count、--cap-cny');
    const count = Number(countText);
    const capCny = Number(capText);
    if (!Number.isSafeInteger(count) || count <= 0) throw new Error('--count 必须是正整数');
    if (!Number.isFinite(capCny) || capCny <= 0) throw new Error('--cap-cny 必须是正数');
    authorization = { profile, count, capCny };
  }
  const before = collect(dir, readFreeze(dir));
  const result = await runSeries(dir, authorization);
  const after = collect(dir, readFreeze(dir));
  return {
    ...result, authorized: !!authorization, pendingBefore: before.pending.length,
    pendingAfter: after.pending.length,
    ...(authorization ? { authorization } : {}),
  };
}

async function reportCommand(options: Options) {
  allow(options, ['dir', 'out']);
  const dir = path.resolve(required(options, 'dir'));
  const value = report(dir);
  const out = optional(options, 'out');
  if (out) writeJsonOnce(out, value);
  return out ? { out: path.resolve(out), format: value.format, profile: value.profile,
    observed: value.observed, planned: value.planned, pending: value.pending.length } : value;
}

async function importBillCommand(options: Options) {
  allow(options, ['dir', 'attempt', 'billed-cny', 'receipt']);
  const dir = path.resolve(required(options, 'dir'));
  const attempt = required(options, 'attempt');
  const billedCny = Number(required(options, 'billed-cny'));
  if (!Number.isFinite(billedCny) || billedCny < 0) throw new Error('--billed-cny 必须是非负数');
  return importBill(dir, attempt, billedCny, path.resolve(required(options, 'receipt')));
}

function pairing(options: Options) {
  return {
    dir: path.resolve(required(options, 'dir')),
    condition: required(options, 'condition') as Condition,
    arm: required(options, 'arm'),
    other: required(options, 'other'),
  };
}

async function blindCommand(options: Options) {
  allow(options, ['dir', 'condition', 'arm', 'other']);
  const { dir, condition, arm, other } = pairing(options);
  return blind(dir, condition, arm, other);
}

async function votesCommand(options: Options) {
  allow(options, ['dir', 'condition', 'arm', 'other', 'input']);
  const { dir, condition, arm, other } = pairing(options);
  const packet = readJson<{ ballot?: unknown; votes?: unknown }>(required(options, 'input'), '盲评包');
  if (!packet || typeof packet.ballot !== 'string' || !Array.isArray(packet.votes))
    throw new Error('盲评包缺少 ballot 或 votes');
  return recordVotes(dir, condition, arm, other,
    { ballot: packet.ballot, votes: packet.votes as Vote[] });
}

async function nominateCommand(options: Options) {
  allow(options, ['dir', 'create']);
  return nominate(path.resolve(required(options, 'dir')), flag(options, 'create'));
}

async function verifyReleaseCommand(options: Options) {
  allow(options, ['discovery', 'holdout', 'db']);
  const target = readTargetConfig(path.resolve(required(options, 'db')));
  return verifyRelease(path.resolve(required(options, 'discovery')),
    path.resolve(required(options, 'holdout')), { target });
}

async function prepareReleaseCommand(options: Options) {
  allow(options, ['discovery', 'holdout', 'regression', 'db', 'out']);
  const target = readTargetConfig(path.resolve(required(options, 'db')));
  const prepared = prepareRelease(path.resolve(required(options, 'discovery')),
    path.resolve(required(options, 'holdout')), required(options, 'regression'), target);
  const out = optional(options, 'out');
  if (out) writeJsonOnce(out, prepared.release);
  return out ? { ...prepared, out: path.resolve(out) } : prepared;
}

async function applyCommand(options: Options) {
  allow(options, ['release', 'discovery', 'holdout', 'db', 'project', 'prior', 'approve']);
  const release = readJson<Release>(required(options, 'release'), '发布版本');
  return applyRelease({
    dbPath: path.resolve(required(options, 'db')),
    project: path.resolve(required(options, 'project')),
    discovery: path.resolve(required(options, 'discovery')),
    holdout: path.resolve(required(options, 'holdout')),
    release,
    prior: priorOption(options),
    approve: required(options, 'approve'),
  });
}

async function rollbackCommand(options: Options) {
  allow(options, ['db', 'project', 'to', 'prior', 'approve']);
  return rollbackRelease(path.resolve(required(options, 'db')), path.resolve(required(options, 'project')),
    required(options, 'to'), priorOption(options), required(options, 'approve'));
}

async function disableCommand(options: Options) {
  allow(options, ['db', 'project', 'prior', 'approve']);
  return disableRelease(path.resolve(required(options, 'db')), path.resolve(required(options, 'project')),
    priorOption(options), required(options, 'approve'));
}

async function statusCommand(options: Options) {
  allow(options, ['db', 'project']);
  return statusRelease(path.resolve(required(options, 'db')), path.resolve(required(options, 'project')));
}

async function controlsCommand(options: Options) {
  allow(options, ['pack']);
  const file = optional(options, 'pack');
  if (!file) return validateControls();
  const pack = readJson<Pack>(file, '题包');
  if (!pack || !Array.isArray(pack.cases) || !pack.controls || typeof pack.controls !== 'object')
    throw new Error('题包必须包含 cases 与 controls');
  return validateControls(pack.cases, pack.controls);
}

async function dispatch(command: string, options: Options): Promise<unknown> {
  switch (command) {
    case 'controls': return controlsCommand(options);
    case 'register': return registerCommand(options);
    case 'run': return runCommand(options);
    case 'report': return reportCommand(options);
    case 'import-bill': return importBillCommand(options);
    case 'blind': return blindCommand(options);
    case 'votes': return votesCommand(options);
    case 'nominate': return nominateCommand(options);
    case 'verify-release': return verifyReleaseCommand(options);
    case 'prepare-release': return prepareReleaseCommand(options);
    case 'apply': return applyCommand(options);
    case 'rollback': return rollbackCommand(options);
    case 'disable': return disableCommand(options);
    case 'status': return statusCommand(options);
    default: throw new Error('未知命令：' + command + '（运行 help 查看用法）');
  }
}

export async function main(argv: string[], io: CliIo = stdio): Promise<number> {
  try {
    const { command, options } = parseArgs(argv);
    if (command === 'help' || flag(options, 'help')) { io.out(USAGE); return 0; }
    const result = await dispatch(command, options);
    io.out(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    return 0;
  } catch (error) {
    io.err('错误：' + (error instanceof Error ? error.message : String(error)));
    return 1;
  }
}

function invokedDirectly() {
  try {
    const entry = process.argv[1];
    return !!entry && import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch { return false; }
}

if (invokedDirectly()) {
  void main(process.argv.slice(2)).then(code => { if (code) process.exitCode = code; });
}
