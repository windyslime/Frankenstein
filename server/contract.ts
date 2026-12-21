import { RunFailure } from './failures';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AcceptanceCheck } from '../src/types/domain';
import type { CheckSpec, Constraint, DecisionContract, ExecutionConstraints, RoutingChoices } from '../src/types/verification';
import {
  validPlaybackRate, VIEWPORT_LIMITS,
  CHECK_FIELDS, CHECK_KINDS, CONSTRAINT_LABELS, CONSTRAINT_NAMES, CONSTRAINT_VALUES,
  DIFF_OPERATIONS, PROBE_KINDS, ROUTING_MODES, ROUTING_SCOPES, READING_FIELDS, ROUTING_FIELDS,
} from '../src/types/verification';
import { ALL_ACTION_SKILLS } from '../src/data/modelCharacters';
import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import { safePath, skipSnapshotEntry } from './snapshots';
import { probeProblem } from './probes';

const invalid = (detail: string): never => { throw new RunFailure('requirement', '需求清单格式不正确：' + detail); };
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown, limit = 512): v is string =>
  typeof v === 'string' && !!v.trim() && !v.includes('\0') && v.length <= limit;

// A path-aware validation problem is collected per reading so a repair request
// can point at the exact field instead of an opaque "invalid list" message.
class SchemaProblem extends Error {
  constructor(readonly path: string, readonly detail: string) { super(detail); }
}
const bad = (path: string, detail: string): never => { throw new SchemaProblem(path, detail); };

export interface ReadingIssue { path: string; message: string }
export interface ParsedDecision {
  remember: string[];
  constraints: ExecutionConstraints;
  routing: RoutingChoices;
  acceptance: { text: string; checks: DraftCheck[] }[];
}
export type DecisionInspection = { ok: true; reading: ParsedDecision } | { ok: false; issues: ReadingIssue[] };

export function explainIssues(issues: ReadingIssue[]): string {
  return issues.slice(0, 12).map(i => (i.path ? i.path + '：' : '') + i.message).join('；') +
    (issues.length > 12 ? '；等 ' + issues.length + ' 项' : '');
}

function target(root: string, file: unknown): file is string {
  return string(file) && file !== '.' && !file.endsWith('/') && path.posix.normalize(file) === file &&
    safePath(root, file) && !fs.statSync(path.join(root, file), { throwIfNoEntry: false })?.isDirectory();
}

export function pageFile(root: string, entry: string) {
  let file: string;
  try { file = decodeURIComponent(entry.split(/[?#]/, 1)[0]); }
  catch { return invalid('页面路径编码错误'); }
  if (!target(root, file) || !/\.html?$/i.test(file)) return invalid('页面入口必须是工作区内的 HTML 文件');
  return file;
}

// A truncated preview cannot establish that an entry is unique.
function onlyEntry(root: string, planned: string[]) {
  const entries = new Set(planned);
  const queue = [''];
  let count = 0;
  while (queue.length && entries.size < 2) {
    const folder = queue.pop()!;
    for (const item of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
      if (++count > 10000 || entries.size > 1) return;
      if (skipSnapshotEntry(item.name)) continue;
      const file = path.posix.join(folder, item.name);
      if (item.isDirectory()) queue.push(file);
      if (item.isFile() && /\.html?$/i.test(file)) entries.add(file);
    }
  }
  if (entries.size === 1) return [...entries][0];
}

export type DraftCheck = CheckSpec & { anyOf?: string };

// Accept a misplaced probe container, but never guess files from shell arguments.
function normalizeCheckShape(raw: unknown): unknown {
  if (!record(raw)) return raw;
  if (typeof raw.kind === 'string' && PROBE_KINDS.some(kind => kind === raw.kind)) {
    const { id, anyOf, visualReview, ...probe } = raw;
    return { kind: 'assertion', probe, ...(id !== undefined && { id }),
      ...(anyOf !== undefined && { anyOf }), ...(visualReview !== undefined && { visualReview }) };
  }
  return raw;
}

function parseCheck(raw: unknown, root: string, ids: Set<string>, at: string): DraftCheck {
  const shaped = normalizeCheckShape(raw);
  if (!record(shaped)) bad(at, '检查项必须是对象');
  const v: Record<string, unknown> = { ...(shaped as Record<string, unknown>) };
  const id = v.id;
  delete v.id;
  if (id !== undefined) {
    if (!string(id) || ids.has(id)) bad(at + '.id', '检查编号重复或为空');
    ids.add(id as string);
  }
  if (v.anyOf !== undefined && !string(v.anyOf, 64)) bad(at + '.anyOf', '替代组编号无效');
  const kind = v.kind;
  if (typeof kind !== 'string' || !(CHECK_KINDS as readonly string[]).includes(kind))
    bad(at + '.kind', '未知检查类型 ' + JSON.stringify(kind) + '；必须是 ' + CHECK_KINDS.join('/'));
  const k = kind as (typeof CHECK_KINDS)[number];
  const allowed = ['kind', 'anyOf', ...CHECK_FIELDS[k]];
  const extra = Object.keys(v).find(key => !allowed.includes(key));
  if (extra !== undefined)
    bad(at + '.' + extra, '未知字段 ' + extra + '；' + k + ' 只接受 kind/' +
      (CHECK_FIELDS[k].length ? CHECK_FIELDS[k].join('/') + '/' : '') + 'anyOf');
  if (v.visualReview !== undefined && typeof v.visualReview !== 'boolean')
    bad(at + '.visualReview', 'visualReview 必须为布尔值');
  switch (k) {
    case 'diff':
      if (!target(root, v.target)) bad(at + '.target', 'diff 需要工作区相对路径 target');
      if (v.operation !== undefined && !(DIFF_OPERATIONS as readonly string[]).includes(v.operation as string))
        bad(at + '.operation', 'operation 必须为 ' + DIFF_OPERATIONS.join('/') + ' 或省略');
      break;
    case 'browser': case 'replay':
      if (v.entry !== undefined) {
        if (!string(v.entry, 2048)) bad(at + '.entry', '页面入口为空');
        try { pageFile(root, v.entry as string); } catch (error) { bad(at + '.entry', (error as Error).message); }
      }
      if (k === 'replay' && v.fps !== undefined && !validPlaybackRate(v.fps))
        bad(at + '.fps', '回放 fps 必须是正的有限数值');
      if (v.width !== undefined || v.height !== undefined) {
        const {minWidth,maxWidth,minHeight,maxHeight} = VIEWPORT_LIMITS;
        if (!Number.isSafeInteger(v.width) || !Number.isSafeInteger(v.height) ||
            Number(v.width) < minWidth || Number(v.width) > maxWidth || Number(v.height) < minHeight || Number(v.height) > maxHeight)
          bad(at + '.width', `页面视口需同时提供 ${minWidth}-${maxWidth} 的 width 与 ${minHeight}-${maxHeight} 的 height`);
      }
      if (v.selector !== undefined || v.assert !== undefined) {
        if (k === 'replay' || !string(v.selector, 120) || v.assert !== 'visible')
          bad(at + '.assert', '可见性检查需要 selector（120 字内）和 assert:"visible"；replay 不接受 selector/assert');
      }
      if (v.screenshot !== undefined && v.screenshot !== true) bad(at + '.screenshot', 'screenshot 只能为 true 或省略');
      break;
    case 'command':
      if (!string(v.command, 2000) || (v.command as string).trim() !== v.command)
        bad(at + '.command', 'command 需要完整命令字符串，首尾不能有空格');
      if (v.exitCode !== undefined && (!Number.isInteger(v.exitCode) || Number(v.exitCode) < 0 || Number(v.exitCode) > 123))
        bad(at + '.exitCode', 'exitCode 必须为 0-123 的整数或省略（默认 0）');
      break;
    case 'assertion': {
      if (!record(v.probe)) bad(at + '.probe', 'assertion 需要 probe 对象');
      const probe = v.probe as Record<string, unknown>;
      if ('criterion' in probe) bad(at + '.probe.criterion', 'probe 不应包含 criterion');
      const problem = probeProblem({ ...probe, criterion: 'draft' }, root, ['draft']);
      if (problem) bad(at + '.probe' + (problem.field ? '.' + problem.field : ''), problem.message);
      if (v.visualReview && !('width' in probe))
        bad(at + '.visualReview', 'visualReview 需要带 width/height 的页面探针');
      break;
    }
    case 'workflow':
      if (v.rule !== 'noCommands')
        bad(at + '.rule', 'workflow.rule 只能为 "noCommands"；禁止浏览器请写 constraints.browser:"forbidden"');
      break;
    case 'history':
      if (v.repair !== undefined && typeof v.repair !== 'boolean') bad(at + '.repair', 'repair 必须为布尔值');
      break;
    case 'document': break;
  }
  return v as DraftCheck;
}

function inspectRouting(raw: unknown, issues: ReadingIssue[]): RoutingChoices {
  if (raw === undefined) return {};
  if (!record(raw)) { issues.push({ path: 'routing', message: '分工必须是对象' }); return {}; }
  const allowed: readonly string[] = ROUTING_FIELDS;
  for (const key of Object.keys(raw)) if (!allowed.includes(key))
    issues.push({ path: 'routing.' + key, message: '未知字段 ' + key });
  if (raw.providerId !== undefined && !string(raw.providerId))
    issues.push({ path: 'routing.providerId', message: '服务商编号无效' });
  for (const key of ['highRisk', 'continuation'] as const)
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean')
      issues.push({ path: 'routing.' + key, message: '必须是布尔值' });
  if (raw.mode !== undefined && !(ROUTING_MODES as readonly string[]).includes(raw.mode as string))
    issues.push({ path: 'routing.mode', message: 'mode 必须为 ' + ROUTING_MODES.join('/') +
      ' 之一（“标准复核”用 standard），收到 ' + JSON.stringify(raw.mode) });
  for (const key of ['excludedExecutorIds', 'requiredSkills'] as const) {
    const list = raw[key];
    if (list !== undefined && (!Array.isArray(list) || list.length > 128 ||
        list.some(s => !string(s) || (key === 'requiredSkills' && !ALL_ACTION_SKILLS.some(id => id === s)))))
      issues.push({ path: 'routing.' + key, message: key === 'requiredSkills'
        ? 'requiredSkills 必须为目录中精确的能力 ID 数组'
        : 'excludedExecutorIds 必须为模型 ID 数组' });
  }
  if (raw.assignments !== undefined) {
    if (!Array.isArray(raw.assignments)) issues.push({ path: 'routing.assignments', message: '角色分配必须是数组' });
    else {
      const seen = new Set<string>();
      raw.assignments.forEach((a, i) => {
        const at = `routing.assignments[${i}]`;
        if (!record(a)) { issues.push({ path: at, message: '角色分配必须是对象' }); return; }
        for (const key of Object.keys(a)) if (!['slotId', 'modelId', 'scope'].includes(key))
          issues.push({ path: at + '.' + key, message: '未知字段 ' + key + '（只需 slotId/modelId/scope）' });
        if (!ANATOMICAL_SLOTS.some(s => s.id === a.slotId))
          issues.push({ path: at + '.slotId', message: 'slotId 必须为 ' + ANATOMICAL_SLOTS.map(s => s.id).join('/') });
        else if (seen.has(a.slotId as string))
          issues.push({ path: at + '.slotId', message: '同一槽位只能分配一次' });
        else seen.add(a.slotId as string);
        if (!string(a.modelId)) issues.push({ path: at + '.modelId', message: 'modelId 无效' });
        if (!(ROUTING_SCOPES as readonly string[]).includes(a.scope as string))
          issues.push({ path: at + '.scope', message: 'scope 必须为 task 或 global' });
      });
    }
  }
  return raw as RoutingChoices;
}

export function inspectDecision(data: Record<string, unknown>, root: string): DecisionInspection {
  const issues: ReadingIssue[] = [];
  const add = (path: string, message: string) => { issues.push({ path, message }); };
  const topAllowed: readonly string[] = READING_FIELDS;
  for (const key of Object.keys(data)) if (!topAllowed.includes(key))
    add(key, '未知顶层字段 ' + key + '；可用字段 ' + topAllowed.join('/'));
  if (data.schemaVersion !== 2) add('schemaVersion', '必须为数字 2');

  let remember: string[] = [];
  const rawRemember = data.remember ?? [];
  if (!Array.isArray(rawRemember) || rawRemember.length > 8 || rawRemember.some(v => !string(v, 600)))
    add('remember', 'remember 必须是最多 8 条、每条 600 字以内的用户原文数组');
  else remember = [...rawRemember] as string[];

  const constraints: ExecutionConstraints = { browser: 'unknown', commands: 'unknown', network: 'unknown' };
  if (!record(data.constraints)) add('constraints', 'constraints 必须为对象，含 browser/commands/network');
  else {
    for (const key of Object.keys(data.constraints)) if (!(CONSTRAINT_NAMES as readonly string[]).includes(key))
      add('constraints.' + key, '未知字段 ' + key);
    for (const key of CONSTRAINT_NAMES) {
      const value = data.constraints[key];
      if (key === 'network' && value === undefined) continue; // Older v2 drafts default to disabled.
      if (!(CONSTRAINT_VALUES as readonly string[]).includes(value as string))
        add('constraints.' + key, '必须为 permitted/forbidden/unknown，收到 ' + JSON.stringify(value));
      else constraints[key] = value as Constraint;
    }
  }

  const routing = inspectRouting(data.routing, issues);

  let acceptance: ParsedDecision['acceptance'] = [];
  const rawAcceptance = data.acceptance;
  if (!Array.isArray(rawAcceptance)) add('acceptance', 'acceptance 必须为数组');
  else if (rawAcceptance.length > 120) add('acceptance', '必验项最多 120 条');
  else {
    const rowIds = new Set<string>(), checkIds = new Set<string>();
    const rows: ParsedDecision['acceptance'] = [];
    let failed = false;
    rawAcceptance.forEach((rawRow, i) => {
      const at = `acceptance[${i}]`;
      const before = issues.length;
      try {
        if (!record(rawRow)) bad(at, '必验项必须是对象');
        const row: Record<string, unknown> = rawRow as Record<string, unknown>;
        for (const key of Object.keys(row)) if (!['id', 'text', 'checks'].includes(key))
          add(at + '.' + key, '未知字段 ' + key);
        if (issues.length > before) { failed = true; return; }
        if (!string(row.text, 8000)) bad(at + '.text', '必验项需要 text（8000 字以内）');
        if (row.id !== undefined) {
          if (!string(row.id) || rowIds.has(row.id)) bad(at + '.id', '必验编号重复或为空');
          rowIds.add(row.id as string);
        }
        if (!Array.isArray(row.checks) || !row.checks.length || row.checks.length > 24) {
          bad(at + '.checks', 'checks 必须为非空数组且不超过 24 项');
        }
        const rawChecks = row.checks as unknown[];
        const parsed: DraftCheck[] = [];
        let checkFailed = false;
        rawChecks.forEach((c, j) => {
          const field = `${at}.checks[${j}]`;
          try {
            // A standalone {anyOf: [check, ...]} is one alternative group.
            // Never reinterpret a check with other fields or nested groups.
            if (record(c) && Array.isArray(c.anyOf) && Object.keys(c).length === 1) {
              if (c.anyOf.length < 2 || parsed.length + c.anyOf.length > 24)
                bad(field + '.anyOf', '替代组至少两项，展开后每行最多 24 项');
              let group = `group-${i + 1}-${j + 1}`;
              while (rawChecks.some(other => record(other) && other.anyOf === group)) group += '-';
              for (const [index, option] of c.anyOf.entries()) {
                const optionPath = `${field}.anyOf[${index}]`;
                const check = parseCheck(option, root, checkIds, optionPath);
                if (check.anyOf !== undefined) bad(optionPath + '.anyOf', '替代组不能嵌套');
                parsed.push({ ...check, anyOf: group });
              }
            } else {
              if (parsed.length >= 24) bad(field, '展开后每行最多 24 项');
              parsed.push(parseCheck(c, root, checkIds, field));
            }
          } catch (error) {
            if (error instanceof SchemaProblem) add(error.path, error.detail);
            else throw error;
            checkFailed = true;
          }
        });
        if (checkFailed) { failed = true; return; }
        rows.push({ text: (row.text as string).trim(), checks: parsed });
      } catch (error) {
        if (error instanceof SchemaProblem) add(error.path, error.detail);
        else throw error;
        failed = true;
      }
    });
    acceptance = failed ? [] : rows;
  }

  if (!issues.length && !acceptance.length && !(typeof data.question === 'string' && data.question.trim()))
    add('acceptance', '验收清单为空时必须用 question 提出具体问题');

  if (issues.length) return { ok: false, issues };
  return { ok: true, reading: { remember: [...new Set(remember)].sort(), constraints, routing, acceptance } };
}

export function parseDecision(data: Record<string, unknown>, root: string) {
  const checked = inspectDecision(data, root);
  if (!checked.ok) return invalid(explainIssues(checked.issues));
  return checked.reading;
}

export const criterionKey = (s: string) => s.replace(/[。.]$/, '').trim();

function canonicalDraft(c: DraftCheck): DraftCheck {
  const copy = structuredClone(c) as DraftCheck;
  if (copy.kind === 'command') copy.exitCode = copy.exitCode ?? 0;
  if (copy.kind === 'diff' && (!copy.operation || copy.operation === 'change')) delete copy.operation;
  if (copy.kind === 'browser' || copy.kind === 'replay') {
    if (copy.screenshot === true) delete copy.screenshot;
    if (copy.visualReview === false) delete copy.visualReview;
  }
  if (copy.kind === 'assertion' && copy.visualReview === false) delete copy.visualReview;
  if (copy.kind === 'assertion' && 'maxMs' in copy.probe && copy.probe.maxMs !== undefined &&
      copy.probe.comparison === undefined)
    copy.probe = { ...copy.probe, comparison: 'lte' };
  return copy;
}

export function sameCheck(a: DraftCheck, b: DraftCheck) {
  return isDeepStrictEqual(canonicalDraft(a), canonicalDraft(b));
}

// Keys include every parameter except the label, including nested expected
// values, request bodies, visual review and viewports. Object order is immaterial.
function optionSet(checks: DraftCheck[]) {
  const keys = checks.map(check => {
    const { anyOf: _, ...option } = canonicalDraft(check);
    return JSON.stringify(option, (_key, value) => record(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  });
  return JSON.stringify([...new Set(keys)].sort());
}

// Recognize a narrow, read-only subset of validation commands. Never execute
// a suggested filter to decide if it duplicates a structured data check.
function coveredJsonCommand(command: string, files: Set<string>, checks: DraftCheck[], request: string) {
  if (request.includes(command) || request.includes(command.split(' ', 1)[0])) return false;
  const parse = /^(?:python3? -m json\.tool|jq (?:-e )?(?:\.|"\."|'\.')) (?:\.\/)?([\w./-]+\.json)$/.exec(command)
    ?? /^python3? -c "import json;\s*json\.load\(open\('([\w./-]+\.json)'(?:,\s*encoding='utf-8')?\)\)"$/.exec(command);
  if (parse) return files.has(parse[1]);
  const filter = /^jq -e '([^'\n]+)' ([\w./-]+\.json)$/.exec(command);
  if (!filter || !files.has(filter[2])) return false;
  const clauses = filter[1].split(/\s+and\s+/);
  return checks.some(c => {
    if (c.kind !== 'assertion' || c.probe.kind !== 'data' || c.probe.file !== filter[2]) return false;
    const { pointer, expected } = c.probe;
    const guards = new Set<string>();
    let path = '';
    for (const part of pointer.split('/').slice(1)) {
      const index = /^(0|[1-9]\d*)$/.test(part);
      if (!index && !/^[A-Za-z_]\w*$/.test(part)) return false;
      if (path) guards.add('(' + path + ' | type) == "' + (index ? 'array' : 'object') + '"');
      path += index ? '[' + part + ']' : '.' + part;
    }
    guards.add('(' + path + ' | type) == "' + (expected === null ? 'null' : typeof expected) + '"');
    const equals = path + ' == ' + JSON.stringify(expected);
    return clauses.includes(equals) && clauses.every(test => test === equals || guards.has(test));
  });
}

interface WorkingRow {
  text: string;
  checks: DraftCheck[];
  sources: Set<number>;
}

type Reading = ParsedDecision & { data?: Record<string, unknown>; source?: number };

// Only reconcile an unspecified command capability when both readings
// require the same local handler requests. The card must explicitly scope
// consent to these requests, excluding shell commands and later suggestions.
function sameLocalRequests(readings: Reading[]) {
  const requests = readings.map(r => {
    const keys = new Set<string>();
    for (const check of r.acceptance.flatMap(row => row.checks)) {
      if (!usesCommand(check)) continue;
      if (check.anyOf || check.kind !== 'assertion' || check.probe.kind !== 'api') return;
      const p = check.probe;
      keys.add(JSON.stringify([p.file, p.method, p.url, p.body, p.status]));
    }
    return keys;
  });
  return requests.length === 2 && !!requests[0]?.size && isDeepStrictEqual(requests[0], requests[1]);
}

export function reconcile(readings: Reading[], root: string, questions: string[], request: string) {
  const working: WorkingRow[] = [];
  const groups = new Map<string, { name: string; sources: Set<number> }>();
  const labels = new Set<string>();
  for (const [index, reading] of readings.entries()) {
    const source = reading.source ?? index + 1;
    for (const row of reading.acceptance) {
      // Before dropping screenshot markers, eliminate only a visibility
      // check already measured in the same static viewport observation.
      const checks = row.checks.filter(c => !coveredVisibility(c, row.checks)).map(canonicalDraft);
      const names = new Set(checks.flatMap(c => c.anyOf ? [c.anyOf] : []));
      const byName = [...names].map(label => ({ label, members: checks.filter(c => c.anyOf === label) }));
      for (const { label, members } of byName) {
        const key = optionSet(members);
        let group = groups.get(key);
        if (!group) {
          let name = label;
          for (let i = 2; labels.has(name); i++) name = label.slice(0, 56) + '-' + i;
          labels.add(name);
          group = { name, sources: new Set() };
          groups.set(key, group);
        }
        group.sources.add(source);
        for (const item of members) item.anyOf = group.name;
      }
      // Keep distinct obligations about one file. Only complete alternative
      // sets are interchangeable across differently worded rows.
      const onlyGroup = names.size === 1 && checks.every(c => c.anyOf);
      const existing = working.find(w => criterionKey(w.text) === criterionKey(row.text) ||
        (onlyGroup && w.checks.every(c => c.anyOf === checks[0].anyOf)));
      if (existing) {
        existing.checks.push(...checks);
        existing.sources.add(source);
      } else working.push({ text: row.text, checks, sources: new Set([source]) });
    }
  }

  // Combine complementary observations of exactly the same API request.
  // Never fold a timed shell command into a handler timing measurement.
  const apis: Extract<DraftCheck, { kind: 'assertion' }>[] = [];
  for (const row of working) {
    row.checks = row.checks.filter(c => {
      if (c.anyOf || c.kind !== 'assertion' || c.probe.kind !== 'api') return true;
      const p = c.probe;
      for (const prior of apis) {
        const a = prior.probe;
        if (a.kind !== 'api' || a.file !== p.file || a.method !== p.method || a.url !== p.url || a.body !== p.body) continue;
        if (a.status !== p.status || (a.pointer !== undefined && a.pointer === p.pointer && a.expected !== p.expected))
          questions.push(p.method + ' ' + p.url + ' 的预期响应不一致，请核对。');
        if (a.pointer !== undefined && p.pointer !== undefined && a.pointer !== p.pointer) continue;
        if (a.maxMs !== undefined && p.maxMs !== undefined && (a.maxMs !== p.maxMs || a.comparison !== p.comparison)) continue;
        if (a.status === p.status && (a.pointer === undefined || p.pointer === undefined || a.expected === p.expected)) {
          prior.probe = { ...a, ...p };
          return false;
        }
      }
      apis.push(c);
      return true;
    });
  }

  const required = working.flatMap(row => row.checks.filter(c => !c.anyOf));
  const structured = new Set<string>(), json = new Set<string>(), timed = new Set<string>();
  for (const c of required) {
    if (c.kind !== 'assertion') continue;
    const p = c.probe;
    if (p.kind === 'data' || p.kind === 'spatial') structured.add(p.file);
    if (p.kind === 'json' || structured.has(p.file)) json.add(p.file);
    if (p.kind === 'performance') timed.add(p.command);
  }
  for (const row of working) {
    row.checks = row.checks.filter(c => {
      if (c.anyOf) return true;
      if (c.kind === 'assertion' && c.probe.kind === 'json') return !structured.has(c.probe.file);
      if (c.kind === 'command' && c.exitCode === 0)
        return !timed.has(c.command) && !coveredJsonCommand(c.command, json, required, request);
      if (c.kind === 'browser')
        return !required.some(strong => browserCovers(strong, c, row.checks.includes(strong)));
      return true;
    });
  }

  // Remove rows that only carried checks now covered elsewhere, and merge
  // remaining identical checks inside one criterion.
  const cleaned = working.filter(row => row.checks.length > 0);
  for (const row of cleaned) {
    const seen: DraftCheck[] = [];
    row.checks = row.checks.filter(c => {
      if (seen.some(s => sameCheck(s, c))) return false;
      seen.push(c);
      return true;
    });
  }

  // ---- Conflicts and capability reconciliation -------------------------
  const checks = cleaned.flatMap(row => row.checks.map(canonicalDraft));
  const constraints: ExecutionConstraints = { browser: 'unknown', commands: 'unknown', network: 'unknown' };
  const rank: Record<Constraint, number> = { forbidden: 0, unknown: 1, permitted: 2 };
  for (const key of CONSTRAINT_NAMES) {
    const values = readings.map(r => r.constraints[key]);
    let chosen = values[0];
    for (const value of values) if (rank[value] < rank[chosen]) chosen = value;
    if (values.length === 1 && chosen === 'permitted') {
      if (key === 'network') questions.push('只有一份清单提出联网，请明确是否允许联网。');
      if ((key === 'browser' && !checks.some(usesBrowser)) || (key === 'commands' && !checks.some(usesCommand)))
        chosen = 'unknown';
    }
    if (key === 'commands' && chosen === 'unknown' && values.includes('permitted') &&
        sameLocalRequests(readings)) {
      constraints.commands = 'permitted';
      constraints.apiOnly = true;
      continue;
    }
    if (new Set(values).size > 1) {
      const needed = key === 'browser' ? checks.some(usesBrowser)
        : key === 'commands' ? checks.some(usesCommand) : values.includes('permitted');
      if (needed) questions.push('两份清单对' + CONSTRAINT_LABELS[key] + '的限制不一致，请确认是否允许。');
    }
    constraints[key] = chosen;
  }

  const routes = readings.map(r => r.routing);
  const first = (key: 'providerId' | 'mode') => {
    const defined = routes.map(r => r[key]).filter((v): v is string => !!v);
    if (new Set(defined).size > 1) questions.push('两份清单的 ' + key + ' 不一致，请确认。');
    return defined[0];
  };
  const routing: RoutingChoices = {};
  const providerId = first('providerId'), mode = first('mode') as RoutingChoices['mode'];
  if (providerId) routing.providerId = providerId;
  if (mode) routing.mode = mode;
  routing.highRisk = routes.some(r => r.highRisk);
  routing.continuation = routes.every(r => r.continuation);
  routing.excludedExecutorIds = [...new Set(routes.flatMap(r => r.excludedExecutorIds ?? []))];
  routing.requiredSkills = [...new Set(routes.flatMap(r => r.requiredSkills ?? []))];
  const assignments = new Map<string, NonNullable<RoutingChoices['assignments']>[number]>();
  for (const item of routes.flatMap(r => r.assignments ?? [])) {
    const prior = assignments.get(item.slotId);
    if (prior && !isDeepStrictEqual(prior, item)) questions.push(item.slotId + ' 有不同分配，请确认。');
    assignments.set(item.slotId, item);
  }
  routing.assignments = [...assignments.values()];
  for (const item of routing.assignments) {
    if (item.scope === 'global' && (readings.length !== 2 || !readings.every(r => r.routing.assignments?.some(a => isDeepStrictEqual(a, item)))))
      questions.push(item.slotId + ' 的全局变更未获两份清单一致确认，请明确作用范围。');
  }
  const remember = readings[0].remember;
  if ((remember.length && readings.length !== 2) || !readings.every(r => isDeepStrictEqual(r.remember, remember)))
    questions.push('两份清单对保存项目偏好的理解不同，请明确是否长期保存。');

  // Assemble acceptance rows with stable C/K ids.
  let nextId = 0;
  const acceptance: AcceptanceCheck[] = cleaned.map((row, index) => ({
    id: 'C' + (index + 1), text: row.text, met: false,
    readings: [...row.sources].sort(),
    checks: row.checks.map(c => ({ ...canonicalDraft(c), id: 'K' + ++nextId })),
  }));
  if (nextId > 240) return invalid('检查总数超过 240');

  // Must continue to confirm every real conflict: blockers that are not merely
  // stylistic become questions even when acceptance is otherwise complete.
  for (const group of groups.values()) {
    if (group.sources.size !== 2)
      questions.push('两份清单的替代组备选不同，请确认哪些检查可以任选其一。');
  }
  for (const row of acceptance) {
    const groups = new Set(row.checks!.flatMap(c => c.anyOf ? [c.anyOf] : []));
    for (const group of groups) {
      if (row.checks!.filter(c => c.anyOf === group).length < 2)
        questions.push(row.id + ' · 替代组 ' + group + ' 至少需要两个可任选的检查。');
    }
    if (row.checks!.some(c => c.kind === 'history') && !row.checks!.every(c => c.kind === 'history'))
      return invalid('跨轮过程与最终结果请分为独立必验项');
    if (row.checks!.every(c => c.kind === row.checks![0].kind)) row.requires = row.checks![0].kind;
  }

  const planned = acceptance.flatMap(c => c.checks!.flatMap(k =>
    k.kind === 'diff' && /\.html?$/i.test(k.target) ? [k.target] : []));
  let unique: string | undefined;
  const codes = new Map([...timed].map(command => [command, 0]));
  const edits = new Map<string, string>();
  const expected = new Map<string, unknown>();
  for (const row of acceptance) {
    const issue = (message: string) => questions.push(row.id + ' · ' + row.text + ' — ' + message);
    for (const c of row.checks!) {
      if ((c.kind === 'browser' || c.kind === 'replay') && !c.entry) {
        unique ??= onlyEntry(root, planned) ?? '';
        if (!unique) issue('请明确唯一的页面入口。');
        else { c.entry = unique; c.entrySource = 'unique'; }
      }
      if (usesBrowser(c) && constraints.browser !== 'permitted') issue('需要浏览器，请核对浏览器限制。');
      if (usesCommand(c) && constraints.commands !== 'permitted') issue('需要执行命令，请核对命令限制。');
      if (c.kind === 'workflow' && constraints.commands !== 'forbidden') issue('禁止命令的检查与执行限制不一致。');
      if (c.anyOf) continue;
      if (c.kind === 'diff' && c.operation) {
        if (edits.has(c.target) && edits.get(c.target) !== c.operation) issue('同一文件同时要求新建与修改，请核对。');
        edits.set(c.target, c.operation);
      }
      if (c.kind === 'assertion' && c.probe.kind === 'data') {
        const target = JSON.stringify([c.probe.file, c.probe.pointer]);
        if (expected.has(target) && expected.get(target) !== c.probe.expected) issue('同一数据字段的预期值不同，请核对。');
        expected.set(target, c.probe.expected);
      }
      if (c.kind === 'command') {
        const code = c.exitCode ?? 0;
        if (codes.has(c.command) && codes.get(c.command) !== code) issue('同一命令有不同的期望退出码。');
        codes.set(c.command, code);
      }
    }
  }
  if (!acceptance.length && !questions.length) questions.push('没有可确认的验收目标，请补充具体要求。');
  const contract: DecisionContract = { schemaVersion: 2, constraints, routing, remember };
  return { contract, acceptance };
}

function coveredVisibility(check: DraftCheck, siblings: DraftCheck[]) {
  if (check.kind !== 'browser' || check.anyOf || check.visualReview || check.screenshot ||
      check.assert !== 'visible' || !check.selector) return false;
  return siblings.some(other => {
    if (other.kind !== 'assertion' || other.anyOf || other.probe.kind !== 'viewport') return false;
    const p = other.probe;
    return !p.click && !p.input && p.file === check.entry && p.width === check.width &&
      p.height === check.height && p.target === check.selector;
  });
}

// A screenshot-only browser check is subsumed by a stronger check on the same
// entry and viewport. Equal checks are NOT collapsed: two criteria can require
// the same capture independently (the compiler shares one capture by check id).
function browserCovers(strong: DraftCheck, weak: DraftCheck, sameCriterion: boolean): boolean {
  if (strong === weak || weak.kind !== 'browser') return false;
  if (strong.kind === 'replay')
    return sameCriterion && strong.entry === weak.entry && strong.width === weak.width &&
      strong.height === weak.height && !weak.selector && !weak.visualReview;
  if (strong.kind !== 'browser') return false;
  if (strong.entry !== weak.entry || strong.width !== weak.width || strong.height !== weak.height) return false;
  if (weak.visualReview && !strong.visualReview) return false;
  if (weak.selector && !(strong.selector === weak.selector && strong.assert === 'visible')) return false;
  const extra = (!!strong.selector && !weak.selector) || (!!strong.visualReview && !weak.visualReview);
  return extra;
}

export const usesBrowser = (c: CheckSpec) => c.kind === 'browser' || c.kind === 'replay' ||
  (c.kind === 'assertion' && 'width' in c.probe);
export const usesCommand = (c: CheckSpec) => c.kind === 'command' ||
  (c.kind === 'assertion' && ['api','performance','fullstack'].includes(c.probe.kind));
