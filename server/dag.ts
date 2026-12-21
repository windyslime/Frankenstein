import { priorities, readFocus } from './criticalPath';
import type { Handoff } from '../src/types/team';
import type { TeamBoard, Lease } from './teamBoard';
import type { TeamSeat } from './teamTools';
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
  let total = 0, hasFocus=false;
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
    const focus=readFocus(spec.focus,acceptance,hasFocus);
    if(focus)hasFocus=true;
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
    return { id, owner, input, output, dependencies: [...dependencies], files: normalizedFiles, contract,...(focus?{focus}:{}),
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

export interface NodeContext { node: WorkNode; signal: AbortSignal; attempt: number; mergeFeedback?: string; seat?:TeamSeat; handoff?:Handoff }
interface GraphExecution {
  workers?: number;
  reopen?:string[];
  team?:TeamBoard;
  syncTeam?():void;
  consult?(node:string,key:string):Promise<void>;
  disabled?:readonly import('../src/types/runtime').Capability[];
  reuse?(pool:Snapshots,node:WorkNode,base:string,revision:string):Candidate|undefined;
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
  takeover?(dir:string,context:NodeContext):Promise<Candidate>;
  /** A disposable copy of exactly the sources the next consumer will see. */
  inspectMerge?(dir: string, members: WorkNode[]): Promise<string>;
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
  const retry = new Set(nodes.filter(n=>opts.reopen?.includes(n.id)||!opts.reopen?.length&&!failedChecks.length&&!localized ||
    n.acceptance.some(id=>failedChecks.includes(id))||failures.some(e=>e.target&&n.files.includes(e.target))).map(n=>n.id));
  for (let i=0; i<nodes.length; i++) {
    const size=retry.size;
    for (const node of nodes) if (node.dependencies.some(id=>retry.has(id))) retry.add(node.id);
    if (retry.size===size) break;
  }
  for (const node of nodes) Object.assign(node, { status:retry.has(node.id)?'pending':'done',attempts:0,error:undefined,
    reusedFromWave:retry.has(node.id)?undefined:opts.original?.report.wave });
  const ranks=priorities(nodes);
  const capacity = opts.workers ?? 2;
  const width = (owner: WorkNode['owner']) => opts.parallelism?.[owner] ?? 1;
  if (![capacity,width('right_arm'),width('left_arm')].every(n=>Number.isSafeInteger(n)&&n>0))
    invalid('并发额度非法');
  const outputs = new Map<string,{dir:string;files:string[];candidate:Candidate}>();
  const index = new Map(nodes.map(n=>[n.id,n]));
  // The input of a node is a pure function of its declared ancestors. This
  // keeps resume hashes stable even if a different sibling finishes first.
  const ancestors = (ids: string[]) => {
    const required = new Set<string>();
    const include = (id:string) => {
      if (required.has(id)) return;
      required.add(id);
      index.get(id)!.dependencies.forEach(include);
    };
    ids.forEach(include);
    return nodes.filter(n => required.has(n.id));
  };
  const inputs = (ids: string[]) => {
    const deltas = ancestors(ids).flatMap(n=>outputs.has(n.id)?[outputs.get(n.id)!]:[]);
    if (!deltas.length) return opts.base;
    if (ids.length===1 && outputs.has(ids[0])) return outputs.get(ids[0])!.dir;
    return pool.compose(opts.base,deltas);
  };
  // Share an in-flight experiment across siblings that consume the same tree.
  // Neither a test nor its failure may mutate a producer's accepted patch.
  const inspections = new Map<string,Promise<string>>();
  function inspect(base:string, ids:string[]) {
    if (!opts.inspectMerge || !ids.length) return;
    const members = ancestors(ids);
    if (members.length < 2 && !members[0]?.focus) return;
    const key = digest(members.map(n=>n.id));
    if (!inspections.has(key)) inspections.set(key,opts.inspectMerge(pool.fork(base),structuredClone(members)));
    return inspections.get(key);
  }
  async function runNode(node: WorkNode,base:string,laneOwner:WorkNode['owner']) {
    const team=opts.team;
    const sync=()=>opts.syncTeam?.();
    const revision=recovery||team ? workspaceRevision(base) : undefined;
    const patch=(dir:string)=>pool.archive(dir).filter(f=>node.files.includes(f.path));
    const lane = 'node/' + node.id;
    // A completed sibling survives another branch's failure. Contract,
    // input tree, parent and dependency changes all force a fresh run.
    const nodeInput=digest([revision,opts.original?.report.id,node.id,node.owner,node.files,node.input,
      node.output,node.contract,node.dependencies,node.acceptance,nodes.map(n=>[n.id,n.contract]),...(node.focus?[node.focus]:[])]);
    const saved=recovery?.nodeOutput(pool,wave,lane,nodeInput);
    const imported=!saved&&revision&&opts.reuse?.(pool,node,base,revision);
    const prior=saved??(imported?{candidate:imported,wave}:undefined);
    if (prior) {
      if (pool.changedPaths(prior.candidate.dir,base).some(f=>!node.files.includes(f)))
        throw new RunFailure('conflict','节点检查点超出文件范围');
      const task=team?.snapshot().tasks.find(n=>n.id===node.id);
      if(team&&task?.state!=='submitted'){
        const lease=team.claim(node.id,'checkpoint',revision!,node.timeoutMs);
        if(!lease||!team.submit(lease,workspaceRevision(prior.candidate.dir),patch(prior.candidate.dir)).accepted)
          throw new RunFailure('conflict','检查点任务已有负责人');
        sync();
      }
      if(imported)recovery?.save(pool,wave,lane,'executed','node-'+wave+'-'+node.id,imported,
        pool.diff(imported.dir),undefined,undefined,nodeInput);
      if (prior.wave!==wave) node.reusedFromWave=prior.wave;
      return prior.candidate;
    }
    // The lease transaction can precede the ordinary execution checkpoint
    // by one disk write. Restore its result instead of authorizing another call.
    const committed=team?.accepted(node.id,revision!);
    if(committed){
      const dir=pool.restore(committed.files,committed.revision,[],base);
      const result={...committed.result,dir};
      recovery?.save(pool,wave,lane,'executed','node-'+wave+'-'+node.id,result,pool.diff(dir),undefined,undefined,nodeInput);
      return result;
    }
    const mergeFeedback = await inspect(base,node.dependencies);
    const deadline = AbortSignal.timeout(node.timeoutMs);
    const local = AbortSignal.any([signal, deadline]);
    const previous=team?.snapshot().tasks.find(t=>t.id===node.id);
    let transfer=previous?.handoff?.revision ? previous.handoff : undefined;
    if(transfer&&(previous?.base!==revision||transfer.lead&&!opts.takeover))
      throw new RunFailure('conflict','交接基线或接管能力已变化');
    let nextLease:Lease|undefined;
    for (let attempt = transfer?.attempt??1; attempt <= node.retries + 2; attempt++) {
      const lead=transfer?.lead===true;
      node.status = 'running';
      node.attempts = attempt;
      const dir = transfer?.revision&&team ? pool.restore(team.patch(transfer.patch),transfer.revision,[],base) : pool.fork(base);
      const lease=nextLease??team?.claim(node.id,(lead?'@lead':laneOwner)+'/'+node.id+'/'+attempt,revision!,node.timeoutMs);
      if(team&&!lease)throw new RunFailure('conflict','任务已认领或依赖尚未满足，禁止重复派工 '+node.id);
      const seat=team&&lease?{board:team,lease,sync,disabled:opts.disabled,
        consult:opts.consult?(key:string)=>opts.consult!(node.id,key):undefined}:undefined;
      sync();
      opts.progress(node);
      try {
        local.throwIfAborted();
        const execute=lead?opts.takeover!:opts.execute;
        const result = await execute(dir, { node, signal: local, attempt, mergeFeedback, seat, handoff:transfer });
        local.throwIfAborted();
        const changed = pool.changedPaths(result.dir, base);
        if (dir !== result.dir || result.document || changed.some(file => !node.files.includes(file)))
          throw new RunFailure('permission','节点超出冻结文件范围');
        if (!changed.length) throw new RunFailure('implementation','节点缺少实际变更',true);
        if(seat){
          const {dir:_,...metadata}=result;
          const received=seat.board.submit(seat.lease,workspaceRevision(dir),patch(dir),metadata);
          sync();
          if(!received.accepted)throw new RunFailure('conflict','迟到补丁仅供检查，未合入共享版本');
        }
        recovery?.save(pool, wave, lane, 'executed', 'node-' + wave + '-' + node.id, result, pool.diff(dir),undefined,undefined,nodeInput);
        return result;
      } catch (error) {
        node.error = deadline.aborted ? '节点超时 · ' + opts.redact(error) : opts.redact(error);
        const issue = deadline.aborted ? new RunFailure('environment', node.error) : failure(error);
        node.failureCause = issue.cause;
        const retry=!lead&&!local.aborted&&attempt<=node.retries&&issue.retryable&&
          ['implementation','context','tool'].includes(issue.cause);
        const takeover=!lead&&!retry&&!local.aborted&&seat&&opts.takeover&&
          ['implementation','context','tool'].includes(issue.cause);
        if(seat) {
          const waiting=seat.board.snapshot().messages.filter(m=>m.from===node.id&&m.to==='@lead'&&m.status==='pending');
          const details={hypothesis:node.error,remaining:node.output,next:'先核对已保留的修改与原失败，再定向修正和回归',
            evidence:[lane,...waiting.map(m=>m.id)]};
          if(retry||takeover){
            // A transfer and its recovery cursor are one transaction. Never
            // issue another request on an unresolved operation or new scope.
            await opts.checkpoint();
            local.throwIfAborted();
            if(pool.changedPaths(dir,base).some(file=>!node.files.includes(file)))
              throw new RunFailure('permission','交接副本含越界变更');
            const worker=(takeover?'@lead':laneOwner)+'/'+node.id+'/'+(attempt+1);
            nextLease=seat.board.handoff(seat.lease,worker,{...details,revision:workspaceRevision(dir),
              attempt:attempt+1,lead:!!takeover},patch(dir),node.timeoutMs);
            transfer=seat.board.snapshot().tasks.find(t=>t.id===node.id)!.handoff;
          } else if (!signal.aborted && !(error instanceof ProviderUnavailable))
            seat.board.release(seat.lease,details,patch(dir));
          sync();
        }
        if (error instanceof ProviderUnavailable || signal.aborted) {
          node.status='pending';
          opts.progress(node);
          throw error;
        }
        if (!retry && !takeover) {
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
  const lanes=new Map<WorkNode, WorkNode['owner']>();
  function start(node:WorkNode,owner:WorkNode['owner']) {
    opts.team?.dispatch(node.id,owner);
    lanes.set(node,owner);
    const base = inputs(node.dependencies);
    const job = runNode(node,base,owner).then(async next=>{
      const files=pool.changedPaths(next.dir,base);
      if (!files.length || files.some(file=>!node.files.includes(file)))
        throw new RunFailure('conflict','节点结果与登记的文件范围不一致');
      outputs.set(node.id,{dir:next.dir,files,candidate:next});
      // Run the first end-to-end slice even when no other node consumes it.
      // A full-tree acceptance follows immediately for the final slice.
      if (node.focus && ancestors([node.id]).length<nodes.length)
        await inspect(next.dir,[node.id]);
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
      const reservations=opts.team?.schedule();
      const ready=[...nodes].sort((a,b)=>
        Number(!!reservations?.get(b.id)?.priority)-Number(!!reservations?.get(a.id)?.priority)||
        ranks.get(b.id)!-ranks.get(a.id)!);
      for (const node of ready) {
        if (active.size>=capacity) break;
        const entry=reservations?.get(node.id);
        if(entry?.waiting)continue;
        const owner=entry?.role??node.owner;
        if (node.status!=='pending' || active.has(node) ||
            node.dependencies.some(id=>index.get(id)?.status!=='done')) continue;
        if ([...active.keys()].filter(other=>lanes.get(other)===owner).length>=width(owner)) continue;
        start(node,owner);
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
