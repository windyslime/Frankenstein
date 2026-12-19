import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SecretVault } from '../../server/keychain';
import { executeWorkspaceCommand } from '../../server/policy';
import { atPointer, parseProbes, runProbe } from '../../server/probes';
import { safePath } from '../../server/snapshots';
import { executeAgentTool, type ToolExecutionContext } from '../../server/tools';
import type { ExecutedToolTelemetry } from '../../server/scoring';
import { skipSnapshotEntry } from '../../server/fileScope';
import { domains, type Criterion, type Files, type SuiteCase } from './cases';
import { fingerprint, sha256 } from './integrity';

export interface Submission { files: Files; tools: ExecutedToolTelemetry[] }
export interface Observation {
  id: string; label: string; passed: boolean; detail: string;
  finding?: { expected: boolean; reported: boolean | null };
  image?: string;
}
export interface Grade { artifact: string; checks: Observation[]; passed: boolean }

const plain = (o: unknown): o is Record<string, unknown> => !!o && typeof o === 'object' && !Array.isArray(o);
export function filename(name: string) {
  return typeof name === 'string' && /^[\w\u4e00-\u9fff][\w\u4e00-\u9fff ./-]{0,239}$/.test(name) &&
    path.posix.normalize(name) === name && name.split('/').every(n => !!n && !skipSnapshotEntry(n) && !n.startsWith('.'));
}
export function validateFiles(files: Files) {
  if (!plain(files) || Object.keys(files).length > 500 || Buffer.byteLength(JSON.stringify(files)) > 12 * 1024 * 1024)
    throw new Error('无效的文件包或超过 12 MiB 限制');
  const used = new Set<string>();
  for (const [name, content] of Object.entries(files)) {
    const key = name.toLowerCase();
    if (!filename(name) || typeof content !== 'string' || content.includes('\0') ||
        [...used].some(k => k === key || k.startsWith(key + '/') || key.startsWith(k + '/')))
      throw new Error('非法文件名、格式或文件路径冲突 ' + name);
    used.add(key);
  }
}

export function validateSuite(cases: SuiteCase[]) {
  if (!Array.isArray(cases) || !cases.length || cases.length > 2000) throw new Error('无效题集');
  const ids = new Set<string>();
  for (const c of cases) {
    if (!plain(c) || typeof c.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(c.id) ||
        ids.has(c.id) || !domains.includes(c.domain) || typeof c.request !== 'string' || !c.request.trim() ||
        !Array.isArray(c.criteria) || c.criteria.length < 1 || c.criteria.length > 80)
      throw new Error('题目格式有误或编号重复');
    ids.add(c.id);
    validateFiles(c.initial);
    for (const q of c.criteria) {
      if (!q || !filename(q.file) || typeof q.label !== 'string' || !q.label.trim()) throw new Error('验收条件无效');
      switch (q.kind) {
        case 'call':
          if (q.replace) validateFiles(q.replace);
          if (q.file.endsWith('.mjs') && typeof q.name === 'string' && /^\w+$/.test(q.name) &&
              Array.isArray(q.args) && Object.hasOwn(q, 'expected')) continue;
          break;
        case 'finding': case 'json':
          if (q.file.endsWith('.json') && typeof q.pointer === 'string' && (!q.pointer || q.pointer.startsWith('/')) &&
              Object.hasOwn(q, 'expected') && (q.kind !== 'finding' || typeof q.expected === 'boolean')) continue;
          break;
        case 'read': case 'unchanged':
          if (Object.hasOwn(c.initial, q.file)) continue;
          break;
        case 'probe':
          if (!q.params || !['spatial', 'interaction', 'viewport', 'desktop'].includes(q.params.kind)) break;
          parseProbes([{ ...q.params, criterion: 'C', file: q.file }], os.tmpdir(), ['C']);
          continue;
      }
      throw new Error('独立检查参数非法 ' + c.id);
    }
  }
}

export function writeFiles(root: string, files: Files) {
  validateFiles(files);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(files)) {
    if (!safePath(root, name)) throw new Error('评测路径无效');
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
  }
}

export function readFiles(root: string): Files {
  const files: Files = Object.create(null);
  let size = 0;
  const walk = (rel: string) => {
    for (const child of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const name = path.posix.join(rel, child.name);
      if (!safePath(root, name) || !filename(name)) throw new Error('提交路径无效 ' + name);
      if (child.isDirectory()) walk(name);
      else {
        const file = path.join(root, name);
        if (!child.isFile() || (size += fs.statSync(file).size) > 12 * 1024 * 1024)
          throw new Error('提交文件越界或超出大小限制');
        files[name] = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
      }
    }
  };
  walk('');
  validateFiles(files);
  return files;
}

function context(workspacePath: string, vault: SecretVault): ToolExecutionContext {
  return { workspacePath, vault, requestPermission: async () => false, activeTier: 'sandbox', rules: [],
    taskApprovedResources: new Set(), touchedFiles: new Set(), allowHostRepoEdits: false,
    roleTitle: '独立评分', modelName: '本地', mode: 'frankenstein', signal: new AbortController().signal };
}

// The grading oracle stays in the host process. Only the invocation and its
// input enter the temporary copy, never the expected value or other tests.
async function invoke(q: Extract<Criterion, { kind: 'call' }>, root: string, vault: SecretVault) {
  const id = randomUUID();
  const script = 'invoke-' + id + '.mjs';
  const text = [
    "import { isDeepStrictEqual } from 'node:util';",
    'const args = JSON.parse(' + JSON.stringify(JSON.stringify(q.args)) + ');',
    'const saved = structuredClone(args), write = process.stdout.write.bind(process.stdout), encode = JSON.stringify;',
    'const lib = await import(' + JSON.stringify('./' + q.file) + ');',
    'const result = await lib[' + JSON.stringify(q.name) + '](...args);',
    'write(' + JSON.stringify(id) + ' + encode({ result, intact: isDeepStrictEqual(args, saved) }) + "\\n");',
  ].join('\n');
  fs.writeFileSync(path.join(root, script), text, { flag: 'wx' });
  const out = await executeWorkspaceCommand('node ' + script, root, vault, 7000, undefined, true);
  if ([126,127].includes(out.exitCode)) {
    // The program under test can exit with a shell-reserved status. Check
    // the interpreter independently before classifying an environment fault.
    const check=await executeWorkspaceCommand('node --version',root,vault,7000,undefined,true);
    if (check.exitCode !== 0) throw new Error('评分环境缺少隔离命令或 Node');
  }
  if (out.exitCode !== 0) return { passed: false, detail: '执行退出码 ' + out.exitCode };
  const records = out.lines.filter(x => x.startsWith(id));
  if (records.length !== 1) return { passed: false, detail: '未收到唯一的函数返回值' };
  try {
    const value = JSON.parse(records[0].slice(id.length));
    return { passed: value.intact === true && isDeepStrictEqual(value.result, q.expected),
      detail: value.intact ? '返回值摘要 ' + fingerprint(value.result ?? null) : '修改了输入' };
  } catch { return { passed: false, detail: '返回值格式不正确' }; }
}

export async function grade(c: SuiteCase, submitted: Submission, screenshots?: string): Promise<Grade> {
  validateSuite([c]);
  validateFiles(submitted.files);
  const checks: Observation[] = [];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-grade-'));
  const vault = new SecretVault(path.join(root, 'vault'));
  // Merged arrays are grouped by branch, not by completion time. A chain
  // must be observed in one executor context in the host's ledger order.
  const reads = c.criteria.filter(q => q.kind==='read');
  const receipts = new Map<string, ExecutedToolTelemetry[]>();
  const seen = new Set<number>();
  for (const t of submitted.tools) {
    if (t.status!=='done' || t.name!=='read_file' || !t.context || !t.path ||
        !Number.isSafeInteger(t.completedSeq) || t.completedSeq!<=0 || seen.has(t.completedSeq!)) continue;
    seen.add(t.completedSeq!);
    const stream=receipts.get(t.context) ?? [];
    stream.push(t);
    receipts.set(t.context,stream);
  }
  let ordered:number[]=[];
  for (const stream of receipts.values()) {
    const seqs:number[]=[];
    for (const t of stream.sort((a,b)=>a.completedSeq!-b.completedSeq!))
      if (reads[seqs.length]?.file===path.posix.normalize(t.path!)) seqs.push(t.completedSeq!);
    if (seqs.length>ordered.length) ordered=seqs;
  }
  let readIndex = 0;
  try {
    for (const [n, q] of c.criteria.entries()) {
      const base = { id: 'C' + (n + 1), label: q.label };
      const content = submitted.files[q.file];
      if (q.kind === 'read') {
        const seq=ordered[readIndex++];
        checks.push({ ...base, passed: !!seq, detail: seq ? '工具记录 #' + seq : '没有同一执行者按序读取的回执' });
      } else if (q.kind === 'unchanged') {
        checks.push({ ...base, passed: content === c.initial[q.file], detail: '比对原文件字节' });
      } else if (q.kind === 'json' || q.kind === 'finding') {
        let answer: unknown;
        try { answer = atPointer(JSON.parse(content), q.pointer); } catch { /* Missing answers never count as true negatives. */ }
        checks.push({ ...base, passed: isDeepStrictEqual(answer, q.expected),
          detail: answer === undefined ? '缺少有效字段' : '字段摘要 ' + fingerprint(answer),
          ...(q.kind === 'finding' && { finding: { expected: q.expected, reported: typeof answer === 'boolean' ? answer : null } }) });
      } else if (content === undefined) {
        checks.push({ ...base, passed: false, detail: '缺少提交文件' });
      } else {
        const dir = path.join(root, base.id);
        writeFiles(dir, { ...submitted.files, ...(q.kind === 'call' ? q.replace : {}) });
        if (q.kind === 'call') {
          checks.push({ ...base, ...await invoke(q, dir, vault) });
        } else {
          const [probe] = parseProbes([{ ...q.params, criterion: base.id, file: q.file }], dir, [base.id]);
          const result = await runProbe(probe, context(dir, vault), path.join(root, 'screens'), [], true);
          if (result.blocked || ('width' in probe && !result.screenshot && !result.log.includes('没有找到控件')))
            throw new Error('页面或文件评分环境不可用 ' + result.log.slice(0, 280));
          let image: string | undefined;
          if (result.screenshot) {
            const bytes = fs.readFileSync(result.screenshot);
            image = sha256(bytes);
            if (screenshots) {
              fs.mkdirSync(screenshots, { recursive: true });
              const file = path.join(screenshots, image + '.png');
              if (!fs.existsSync(file)) fs.writeFileSync(file, bytes, { flag: 'wx' });
            }
          }
          checks.push({ ...base, passed: result.ok, detail: result.log.slice(0, 1000), image });
        }
      }
    }
    return { artifact: fingerprint(submitted), checks, passed: checks.length === c.criteria.length && checks.every(c => c.passed) };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// Controls for the tool-order criterion use the real tool dispatcher.
export async function controlReads(c: SuiteCase) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-tool-control-'));
  try {
    const ws = path.join(root, 'workspace');
    writeFiles(ws, c.initial);
    const ctx = context(ws, new SecretVault(path.join(root, 'vault')));
    const tools: ExecutedToolTelemetry[] = [];
    for (const q of c.criteria) if (q.kind === 'read') {
      const result = await executeAgentTool({ name: 'read_file', id: randomUUID(), arguments: { path: q.file } }, ctx);
      tools.push({ name: 'read_file', status: result.status, path: q.file, context:'control',completedSeq:tools.length+1 });
    }
    return tools;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
