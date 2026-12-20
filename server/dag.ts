import { ProviderUnavailable, RunFailure, failure } from './failures';
import path from 'node:path';
import type { WorkNode } from '../src/types/runtime';
import { safePath, workspaceRevision, type Snapshots } from './snapshots';
import { digest } from './runStore';
import { textList } from './protocol';
import type { Candidate, Evaluated } from './tournament';
import type { Recovery } from './recovery';

function invalid(reason: string): never { throw new RunFailure('planning','依赖图无效，' + reason); }
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 8000;
const canonical = (s: string) => s.normalize('NFC').toLowerCase();
// Keep graph and dependency limits consistent. One node per independent
// output leaves room for integration, even for larger file inventories.
const maxNodes = 64;

// Plan fields, including scope and interfaces, are frozen before any executor
// starts. The coordinator cannot supply a status, attempt count or permission.
export function compileGraph(raw: unknown, workspace: string, budget: number, checks: string[]): WorkNode[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxNodes) invalid('节点数超出限制');
  const ids = new Set<string>();
  const paths: string[] = [];
  let total = 0;
  const nodes = raw.map((spec): WorkNode => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) invalid('缺少节点');
    const { id, owner, input, output, dependencies, files, contract, acceptance, budgetCny, timeoutMs, retries } = spec;
    if (!text(id) || !/^[a-zA-Z0-9_-]{1,48}$/.test(id) || ids.has(id)) invalid('节点编号重复或非法');
    ids.add(id);
    if (!text(input) || !text(output) || !text(contract) || !textList(dependencies, maxNodes) ||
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

// Only the planner may revise a graph, before any execution.
// The same structural checks apply to the revised graph and to its replay.
export function reviseGraph(nodes:WorkNode[],revisions:unknown,workspace:string,checks:string[],allowContract=false) {
  if(!Array.isArray(revisions)||revisions.length>nodes.length)invalid('无效的分工修订');
  const seen=new Set<string>();
  const next=structuredClone(nodes);
  const mutable=['id','dependencies','input','output'];
  if(allowContract)mutable.push('contract');
  for(const change of revisions){
    if(!change||typeof change!=='object'||Array.isArray(change)||seen.has(change.id)||
        Object.keys(change).some(k=>!mutable.includes(k)))
      invalid('修订可用字段 '+mutable.join('、'));
    const node=next.find(n=>n.id===change.id);
    if(!node)invalid('修订引用未知节点');
    seen.add(node.id);
    Object.assign(node,change);
  }
  return compileGraph(next,workspace,nodes.reduce((n,node)=>n+node.budgetCny,0),checks);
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
  workers?: number;
  parallelism?: Partial<Record<WorkNode['owner'],number>>;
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
  let cost: number | null = 0;
  let tokens = 0;
  const authors = new Set<string>(opts.original?.authors);
  const authorIds = new Set<string>(opts.original?.authorIds);
  const operations: string[] = [];
  const toolRecords = [...(opts.original?.toolRecords ?? [])];
  const started = performance.now();
  const failedChecks = opts.original?.report.checks.filter(c=>!c.met).map(c=>c.id) ?? [];
  // Independent examples can fail while every named criterion already
  // passes. Retry just the owner and consumers if every failure was localized.
  const failures=opts.original?.report.evidence.filter(e=>!e.ok)??[];
  const localized=failures.length>0&&failures.every(e=>e.kind==='command'&&e.target&&nodes.some(n=>n.files.includes(e.target!)));
  const retry = new Set(nodes.filter(n=>!failedChecks.length&&!localized ||
    n.acceptance.some(id=>failedChecks.includes(id))||failures.some(e=>e.target&&n.files.includes(e.target))).map(n=>n.id));
  for (let i=0; i<nodes.length; i++) {
    const size=retry.size;
    for (const node of nodes) if (node.dependencies.some(id=>retry.has(id))) retry.add(node.id);
    if (retry.size===size) break;
  }
  for (const node of nodes) Object.assign(node, { status:retry.has(node.id)?'pending':'done',attempts:0,error:undefined,
    reusedFromWave:retry.has(node.id)?undefined:opts.original?.report.wave });
  const capacity = opts.workers ?? 2;
  const width = (owner: WorkNode['owner']) => opts.parallelism?.[owner] ?? 1;
  if (![capacity,width('right_arm'),width('left_arm')].every(n=>Number.isSafeInteger(n)&&n>0))
    invalid('并发额度非法');
  const outputs = new Map<string,{dir:string;files:string[];candidate:Candidate}>();
  const index = new Map(nodes.map(n=>[n.id,n]));
  // The input of a node is a pure function of its declared ancestors. This
  // keeps resume hashes stable even if a different sibling finishes first.
  const inputs = (ids: string[]) => {
    const required = new Set<string>();
    const include = (id:string) => {
      if (required.has(id)) return;
      required.add(id);
      index.get(id)!.dependencies.forEach(include);
    };
    ids.forEach(include);
    const deltas = nodes.flatMap(n=>required.has(n.id)&&outputs.has(n.id)?[outputs.get(n.id)!]:[]);
    if (!deltas.length) return opts.base;
    if (ids.length===1 && outputs.has(ids[0])) return outputs.get(ids[0])!.dir;
    return pool.compose(opts.base,deltas);
  };
  async function runNode(node: WorkNode,base:string) {
    const revision=recovery ? workspaceRevision(base) : undefined;
    const lane = 'node/' + node.id;
    // A completed sibling survives another branch's failure. Contract,
    // input tree, parent and dependency changes all force a fresh run.
    const nodeInput=digest([revision,opts.original?.report.id,node.id,node.owner,node.files,node.input,
      node.output,node.contract,node.dependencies,node.acceptance,nodes.map(n=>[n.id,n.contract])]);
    const prior = recovery?.nodeOutput(pool,wave,lane,nodeInput);
    if (prior) {
      if (pool.changedPaths(prior.candidate.dir,base).some(f=>!node.files.includes(f)))
        throw new RunFailure('conflict','节点检查点超出文件范围');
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
        if (dir !== result.dir || result.document || changed.some(file => !node.files.includes(file)))
          throw new RunFailure('permission','节点超出冻结文件范围');
        if (!changed.length) throw new RunFailure('implementation','节点缺少实际变更',true);
        recovery?.save(pool, wave, lane, 'executed', 'node-' + wave + '-' + node.id, result, pool.diff(dir),undefined,undefined,nodeInput);
        return result;
      } catch (error) {
        node.error = deadline.aborted ? '节点超时 · ' + opts.redact(error) : opts.redact(error);
        const issue = deadline.aborted ? new RunFailure('environment', node.error) : failure(error);
        node.failureCause = issue.cause;
        if (error instanceof ProviderUnavailable) {
          node.status='pending';
          opts.progress(node);
          throw error;
        }
        if (local.aborted || attempt > node.retries || !issue.retryable) {
          node.status = 'failed';
          invalidateDownstream(nodes, node.id);
          opts.progress(node);
          throw new RunFailure(issue.cause,node.error,issue.retryable);
        }
      }
    }
    return invalid('重试已耗尽');
  }
  const active = new Map<WorkNode,Promise<void>>();
  const failuresByNode: {error:unknown}[] = [];
  function start(node:WorkNode) {
    const base = inputs(node.dependencies);
    const job = runNode(node,base).then(next=>{
      const files=pool.changedPaths(next.dir,base);
      if (!files.length || files.some(file=>!node.files.includes(file)))
        throw new RunFailure('conflict','节点结果与登记的文件范围不一致');
      outputs.set(node.id,{dir:next.dir,files,candidate:next});
      node.status='done';
      node.error=undefined;
      node.failureCause=undefined;
      opts.progress(node);
    }).catch(error=>{failuresByNode.push({error});}).finally(()=>active.delete(node));
    active.set(node,job);
  }
  try {
    while (nodes.some(n=>n.status!=='done') || active.size) {
      await opts.checkpoint();
      signal.throwIfAborted();
      if (failuresByNode.length) throw failuresByNode[0].error;
      for (const node of nodes) {
        if (active.size>=capacity) break;
        if (node.status!=='pending' || active.has(node) ||
            node.dependencies.some(id=>index.get(id)?.status!=='done')) continue;
        if ([...active.keys()].filter(other=>other.owner===node.owner).length>=width(node.owner)) continue;
        start(node);
      }
      if (!active.size) {
        if (nodes.every(n=>n.status==='done')) break;
        invalid('没有可执行的节点');
      }
      // A ready consumer never waits at a barrier for an unrelated writer.
      await Promise.race(active.values());
    }
  } finally {
    // Observe all admitted work before releasing the shared snapshot pool.
    await Promise.all(active.values());
  }
  signal.throwIfAborted();
  if (failuresByNode.length) throw failuresByNode[0].error;
  const tree=inputs(nodes.map(n=>n.id));
  for (const node of nodes) {
    const next=outputs.get(node.id)?.candidate;
    if (!next) continue;
    next.authors.forEach(a => authors.add(a));
    next.authorIds?.forEach(id=>authorIds.add(id));
    toolRecords.push(...(next.toolRecords ?? []));
    operations.push(...(next.operations ?? []));
    cost = cost === null || next.costCny == null ? null : cost + next.costCny;
    tokens += next.tokens ?? 0;
  }
  return { dir: tree, authors: [...authors], authorIds:[...authorIds], operations, toolRecords, costCny: cost, tokens,
    durationMs: Math.round(performance.now() - started) };
}
