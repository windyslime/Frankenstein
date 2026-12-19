import path from 'node:path';
import type { WorkNode } from '../src/types/runtime';
import { safePath, workspaceRevision, type Snapshots } from './snapshots';
import { digest } from './runStore';
import { textList } from './protocol';
import type { Candidate, Evaluated } from './tournament';
import type { Recovery } from './recovery';

function invalid(reason: string): never { throw new Error('依赖图无效，' + reason); }
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 8000;
const canonical = (s: string) => s.normalize('NFC').toLowerCase();

// Plan fields, including scope and interfaces, are frozen before any executor
// starts. The coordinator cannot supply a status, attempt count or permission.
export function compileGraph(raw: unknown, workspace: string, budget: number, checks: string[]): WorkNode[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 24) invalid('节点数超出限制');
  const ids = new Set<string>();
  const paths: string[] = [];
  let total = 0;
  const nodes = raw.map((spec): WorkNode => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) invalid('缺少节点');
    const { id, owner, input, output, dependencies, files, contract, acceptance, budgetCny, timeoutMs, retries } = spec;
    if (!text(id) || !/^[a-zA-Z0-9_-]{1,48}$/.test(id) || ids.has(id)) invalid('节点编号重复或非法');
    ids.add(id);
    if (!text(input) || !text(output) || !text(contract) || !textList(dependencies, 24) ||
        !textList(files, 100) || !files.length || !textList(acceptance) || !acceptance.length ||
        acceptance.some(a => !checks.includes(a)) || !['right_arm','left_arm'].includes(owner) ||
        new Set(dependencies).size !== dependencies.length) invalid('输入、输出、文件、验收编号或角色不正确');
    if (!Number.isFinite(budgetCny) || budgetCny <= 0 || !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 100 || timeoutMs > 1_800_000 || !Number.isSafeInteger(retries) || retries < 0 || retries > 2)
      invalid('节点预算、超时或重试次数不正确');
    total += budgetCny;
    // Absolute paths are accepted only when they point inside this workspace
    // and are rewritten to the equivalent relative path before freezing.
    const normalizedFiles = files.map(file => {
      if (!path.isAbsolute(file)) return file;
      const rel = path.relative(path.resolve(workspace), path.resolve(file));
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : file;
    });
    for (const file of normalizedFiles) {
      if (file !== file.trim() || file === '.' || file.endsWith('/') || path.posix.normalize(file) !== file ||
          /[*?[\]]/.test(file) || !safePath(workspace, file)) invalid('文件范围越界');
      const key = canonical(file);
      if (paths.some(p => p === key || p.startsWith(key + '/') || key.startsWith(p + '/'))) invalid('文件范围冲突 ' + file);
      paths.push(key);
    }
    return { id, owner, input, output, dependencies: [...dependencies], files: normalizedFiles, contract,
      acceptance: [...acceptance], budgetCny, timeoutMs, retries, attempts: 0, status: 'pending' };
  });
  if (total > budget + 1e-9) invalid('分配超过剩余预算');
  if (nodes.length && checks.some(id => !nodes.some(n => n.acceptance.includes(id)))) invalid('遗漏必验项');
  const done = new Set<string>();
  while (done.size < nodes.length) {
    const ready = nodes.filter(n => !done.has(n.id) && n.dependencies.every(id => done.has(id)));
    if (!ready.length) invalid('存在循环或未知依赖');
    ready.forEach(n => done.add(n.id));
  }
  return nodes;
}

export function invalidateDownstream(nodes: WorkNode[], failed: string) {
  const blocked = new Set([failed]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of nodes) if (!blocked.has(node.id) && node.dependencies.some(id => blocked.has(id))) {
      blocked.add(node.id);
      node.status = 'invalidated';
      node.error = '前置节点失败 ' + failed;
      changed = true;
    }
  }
}

export interface NodeContext { node: WorkNode; signal: AbortSignal; attempt: number }
interface GraphExecution {
  workers?: 1 | 2;
  pool: Snapshots;
  recovery?: Recovery;
  base: string;
  nodes: WorkNode[];
  signal: AbortSignal;
  wave: number;
  original?: Evaluated;
  progress(node: WorkNode): void;
  checkpoint(): Promise<void>;
  execute(dir: string, context: NodeContext): Promise<Candidate>;
  redact(error: unknown): string;
}

export async function runGraph(opts: GraphExecution): Promise<Candidate> {
  const { nodes, signal, pool, recovery, wave } = opts;
  let tree = opts.base;
  let cost: number | null = 0;
  let tokens = 0;
  const authors = new Set<string>(opts.original?.authors);
  const authorIds = new Set<string>(opts.original?.authorIds);
  const operations: string[] = [];
  const toolRecords = [...(opts.original?.toolRecords ?? [])];
  const started = performance.now();
  const failedChecks = opts.original?.report.checks.filter(c=>!c.met).map(c=>c.id) ?? [];
  const retry = new Set(nodes.filter(n=>!failedChecks.length || n.acceptance.some(id=>failedChecks.includes(id))).map(n=>n.id));
  for (let i=0; i<nodes.length; i++) {
    const size=retry.size;
    for (const node of nodes) if (node.dependencies.some(id=>retry.has(id))) retry.add(node.id);
    if (retry.size===size) break;
  }
  for (const node of nodes) Object.assign(node, { status:retry.has(node.id)?'pending':'done',attempts:0,error:undefined,reusedFromWave:undefined });
  while (nodes.some(n => n.status !== 'done')) {
    await opts.checkpoint();
    const ready = nodes.filter(n => n.status === 'pending' &&
      n.dependencies.every(id => nodes.some(p => p.id === id && p.status === 'done')));
    const batch = [...new Map(ready.map(n => [n.owner, n])).values()].slice(0, opts.workers ?? 2);
    if (!batch.length) invalid('没有可执行的节点');
    const base = tree;
    const revision=recovery ? workspaceRevision(base) : undefined;
    const runNode = async (node: WorkNode) => {
      const lane = 'node/' + node.id;
      // A completed sibling survives another branch's failure. Contract,
      // input tree, parent and dependency changes all force a fresh run.
      const nodeInput=digest([revision,opts.original?.report.id,node.id,node.owner,node.files,node.input,
        node.output,node.contract,node.dependencies,node.acceptance,nodes.map(n=>[n.id,n.contract])]);
      const prior = recovery?.nodeOutput(pool,wave,lane,nodeInput);
      if (prior) {
        if (pool.changedPaths(prior.candidate.dir,base).some(f=>!node.files.includes(f)))
          throw new Error('节点检查点超出文件范围');
        if (prior.wave!==wave) node.reusedFromWave=prior.wave;
        return prior.candidate;
      }
      const deadline = AbortSignal.timeout(node.timeoutMs);
      const local = AbortSignal.any([signal, deadline]);
      for (let attempt = 1; attempt <= node.retries + 1; attempt++) {
        node.status = 'running';
        node.attempts = attempt;
        opts.progress(node);
        try {
          local.throwIfAborted();
          const dir = pool.fork(base);
          const result = await opts.execute(dir, { node, signal: local, attempt });
          local.throwIfAborted();
          const changed = pool.changedPaths(result.dir, base);
          if (dir !== result.dir || result.document || !changed.length ||
              changed.some(file => !node.files.includes(file))) throw new Error('节点缺少实际变更或超出冻结文件范围');
          recovery?.save(pool, wave, lane, 'executed', 'node-' + wave + '-' + node.id, result, pool.diff(dir),undefined,undefined,nodeInput);
          return result;
        } catch (error) {
          node.error = deadline.aborted ? '节点超时 · ' + opts.redact(error) : opts.redact(error);
          if (local.aborted || attempt > node.retries || /权限|越界|超出冻结|中断待核对|操作结果未知|预算/.test(node.error)) {
            node.status = 'failed';
            invalidateDownstream(nodes, node.id);
            opts.progress(node);
            throw new Error(node.error);
          }
        }
      }
      return invalid('重试已耗尽');
    };
    const results = await Promise.allSettled(batch.map(runNode));
    signal.throwIfAborted();
    let failed: Error | undefined;
    for (const [i, result] of results.entries()) {
      const node = batch[i];
      if (result.status === 'rejected') { failed ??= result.reason; continue; }
      const next = result.value;
      tree = pool.merge(tree, next.dir, base);
      next.authors.forEach(a => authors.add(a));
      next.authorIds?.forEach(id=>authorIds.add(id));
      toolRecords.push(...(next.toolRecords ?? []));
      operations.push(...(next.operations ?? []));
      cost = cost === null || next.costCny == null ? null : cost + next.costCny;
      tokens += next.tokens ?? 0;
      node.status = 'done';
      node.error = undefined;
      opts.progress(node);
    }
    if (failed) throw failed;
  }
  return { dir: tree, authors: [...authors], authorIds:[...authorIds], operations, toolRecords, costCny: cost, tokens,
    durationMs: Math.round(performance.now() - started) };
}
