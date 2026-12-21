import { checkPackage,patchDigest } from './deliveryPackage';
import { RunFailure, failure } from './failures';
import { hasVerificationTargets } from '../src/types/verification';
import { requirementIntegrityOk } from './requirementHistory';
import { randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { CandidateReport, DiffFileEvidence, Evidence, TaskRecord } from '../src/types/domain';
import type { Checkpoint, RunBoard } from '../src/types/runtime';
import { checkEvidence, qualifies } from './evidence';
import { parsePreferences } from './budget';
import { closePending } from './lifecycle';
import { digest, type RunStore } from './runStore';
import { workspaceRevision, type ArchivedFile, type PublicationPlan, Snapshots } from './snapshots';
import type { Candidate, Evaluated } from './tournament';

interface ReplanInput {
  parent?: string;
  feedback: string;
  closed?: {
    requirement:string;
    revision:string;
    stale:number;
    outcomes: {id:string; lane:NonNullable<CandidateReport['lane']>; failure?:CandidateReport; eliminatedBy?:string}[];
  };
}

interface Payload {
  candidate: Omit<Candidate, 'dir'>;
  files: DiffFileEvidence[];
  requirement: string;
  base: string;
  changes?: ArchivedFile[];
  evidence?: Evidence[];
  report?: CandidateReport;
  source?: string;
  nodeInput?: string;
}

export interface ResumeRequest {
  runId: string;
  turnCount: number;
  seq: number;
  additionalCny?: number;
  additionalTokens?: number;
  additionalMs?: number;
}

export function interrupt(task: TaskRecord, runs: RunStore, reason: string,
  cause: import('../src/types/runtime').FailureCause = 'unknown') {
  const board = task.runtime!;
  closePending(task, '执行中断，等待核对');
  const paused = board.state === 'Paused';
  board.recovery = { reason, unresolved: runs.unknown(board.runId), previousState: paused ? board.resumeState ?? 'Paused' : board.state };
  if (paused) {
    task.running = false;
    task.paused = true;
    board.ownerPid = undefined;
  }
  board.recovering = false;
  if (board.errors.at(-1)?.message !== reason) board.errors.push(failure(new RunFailure(cause,reason)));
  runs.record(task, 'TaskInterrupted', reason, paused ? {} : { next: 'Paused' });
}

export function checkResume(task: TaskRecord, runs: RunStore, input: ResumeRequest) {
  const board = task.runtime;
  if (!board?.recovery || task.running || board.state !== 'Paused' || board.runId !== input.runId ||
      input.turnCount !== task.turnCount || input.seq !== board.seq) throw new RunFailure('conflict', '没有对应的中断任务或运行版本已变更');
  if (!board.workspaceRevision || task.workspacePath !== board.workspace) throw new RunFailure('conflict', '旧任务无可靠基线，请重新确认');
  if (board.requirement) {
    if (!hasVerificationTargets(board.requirement))
      throw new RunFailure('conflict', '旧任务缺少可恢复的检查目标和执行限制，请核对未决操作后停止旧任务并重新确认需求');
    const saved = runs.requirement(task.id, board.requirementVersion);
    if (!saved || !requirementIntegrityOk(saved) || !task.alignment?.confirmed || digest(saved) !== digest(board.requirement) ||
        board.originalRequest !== saved.request || task.alignment.version !== saved.version)
      throw new RunFailure('conflict', '需求版本不一致，请重新核对');
  } else if (board.recovery.previousState !== 'Understanding') throw new RunFailure('conflict', '待确认的需求已失效');
  const unresolved = runs.unknown(board.runId);
  if (unresolved.length > 1 || unresolved.some(op => !op.startsWith('publish/')))
    throw new RunFailure('conflict', '先核对结果不明的外部操作，不能直接重试');
  if (!unresolved.length && workspaceRevision(board.workspace) !== (board.publishedRevision ?? board.workspaceRevision))
    throw new RunFailure('conflict', '工作区已变更，禁止恢复旧版证据');
  const { additionalTokens = 0, additionalMs = 0, additionalCny: additional = 0 } = input;
  const { tokenLimit, timeoutMs } = task.preferences ?? {};
  if (!Number.isSafeInteger(additionalTokens) || additionalTokens < 0 || (additionalTokens && !tokenLimit) ||
      !Number.isSafeInteger(additionalMs) || additionalMs < 0 || (additionalMs && !timeoutMs))
    throw new RunFailure('conflict', '追加资源只允许增加已有的 Token 或时间上限');
  const used = task.ledger.reduce((n, e) => n + (e.type === 'usage' ? e.tokens : 0), 0);
  if (tokenLimit && (tokenLimit + additionalTokens <= used || additionalTokens < (board.tokenShortfall ?? 0)))
    throw new RunFailure('conflict', '请明确授权足够的追加 Token 预算');
  const preferences = (additionalTokens || additionalMs) ? parsePreferences({
    ...task.preferences,
    ...(tokenLimit ? { tokenLimit: tokenLimit + additionalTokens } : {}),
    ...(timeoutMs ? { timeoutMs: timeoutMs + additionalMs } : {}),
  }) : task.preferences;
  if (!Number.isFinite(additional) || additional < 0 || additional > 1_000_000 ||
      additional + 1e-9 < (board.costShortfall ?? 0) || task.spentCny >= task.budgetCny + additional) throw new RunFailure('conflict', '请明确授权足够的追加费用预算');
  if (unresolved.length) new Recovery(task,runs).finishPublication(unresolved[0].slice('publish/'.length));
  return { additional, preferences };
}

type CheckpointReader=Pick<RunStore,'readCheckpoint'>;
function readPayload(board:RunBoard,runs:CheckpointReader,cp:Checkpoint) {
  const value=runs.readCheckpoint(board.runId,cp.id);
  if(!value)throw new RunFailure('conflict','检查点缺失，禁止盲目重放');
  const payload:Payload=JSON.parse(gunzipSync(value,{maxOutputLength:128*1024*1024}).toString());
  if(digest(payload)!==cp.digest||payload.base!==board.workspaceRevision||
    board.requirementVersion!==cp.requirementVersion||payload.requirement!==board.requirement?.digest)
    throw new RunFailure('conflict','检查点与当前需求不一致');
  return payload;
}

export function archivedCandidate(board:RunBoard,runs:CheckpointReader,pool:Snapshots,id:string) {
  const cp=board.checkpoints.find(c=>c.candidateId===id&&c.stage==='executed');
  if(!cp)throw new RunFailure('conflict','缺少指定候选的原始执行检查点');
  const record=readPayload(board,runs,cp);
  if(!record.changes||pool.revision!==record.base)throw new RunFailure('conflict','候选基线与登记版本不符');
  return {dir:pool.restore(record.changes,cp.workspaceRevision),tools:record.candidate.toolRecords??[]};
}

export class Recovery {
  private readonly board: RunBoard;
  constructor(private readonly task: TaskRecord, private readonly runs: RunStore) {
    this.board = task.runtime!;
  }

  candidateId(wave:number,lane:string) {
    const {board,runs}=this;
    const key='candidate/'+wave+'/'+lane;
    const saved=runs.get<string>(board.runId,key) ??
      board.checkpoints.find(c=>c.wave===wave && c.lane===lane)?.candidateId;
    if (saved) return saved;
    const id=randomUUID();
    runs.put(board.runId,key,id);
    return id;
  }

  startedWave(wave:number) {
    const {board,task} = this;
    return board.recovering && (board.checkpoints.some(c=>c.wave===wave) ||
      task.ledger.some(e=>e.runId===board.runId && e.type==='usage' && e.operation?.startsWith('execute/'+wave+'/')));
  }

  closedWave(wave:number) {
    const {board,runs}=this;
    if (!board.recovering) return;
    const saved=runs.get<ReplanInput>(board.runId,'feedback/'+(wave+1));
    if (!saved?.closed) return;
    const {closed}=saved;
    if (closed.requirement!==board.requirement?.digest || closed.revision!==board.workspaceRevision ||
        new Set(closed.outcomes.map(c=>c.id)).size!==closed.outcomes.length ||
        closed.outcomes.some(c=>!c.lane || this.candidateId(wave,c.lane)!==c.id ||
          c.failure && (c.failure.id!==c.id || c.failure.wave!==wave || c.failure.passed ||
          c.failure.evidence.length || c.failure.lane!==c.lane)))
      throw new RunFailure('conflict', '上一轮结果与冻结检查点不一致');
    return {...closed,parent:saved.parent};
  }

  replanInput(wave:number,parent:string|undefined,feedback:string,stale=0) {
    const {board,runs}=this;
    const key='feedback/'+wave;
    const saved=runs.get<ReplanInput>(board.runId,key);
    if (!saved) {
      // Freeze failed lanes as well as successful checkpoints before making
      // the next model request. Never charge again to reconstruct this input.
      const outcomes=(this.task.delivery?.candidates ?? []).filter(c=>c.wave===wave-1).map(c=>({
        id:c.id,lane:c.lane!,eliminatedBy:c.eliminatedBy,
        failure:board.checkpoints.some(cp=>cp.candidateId===c.id && cp.stage==='reviewed') ? undefined : c,
      }));
      runs.put(board.runId,key,{parent,feedback,closed:{
        requirement:board.requirement!.digest,revision:board.workspaceRevision,stale,outcomes,
      }} satisfies ReplanInput);
      return feedback;
    }
    if (saved.parent!==parent) throw new RunFailure('conflict', '重排检查点与上轮候选不一致');
    return saved.feedback;
  }

  save(pool: Snapshots, wave: number, lane: string, stage: Checkpoint['stage'], candidateId: string,
    candidate: Candidate, files: DiffFileEvidence[], evidence?: Evidence[], report?: CandidateReport, nodeInput?:string) {
    const board = this.board;
    const revision = workspaceRevision(candidate.dir);
    const origin = board.checkpoints.find(c => c.stage === 'executed' && c.candidateId === candidateId);
    if (origin && origin.workspaceRevision !== revision) throw new RunFailure('conflict', '验证期间产物已变更');
    const { dir, document, authors, authorIds, operations, toolRecords, costCny, tokens, durationMs, confidence } = candidate;
    const metadata = { document, authors, authorIds, operations, toolRecords, costCny, tokens, durationMs, confidence };
    let inherited:ArchivedFile[] | undefined;
    if (!origin && pool.revision!==board.workspaceRevision) {
      const previous=board.checkpoints.filter(cp=>cp.stage==='executed' &&
        cp.workspaceRevision===pool.revision && board.checkpoints.some(p=>
          p.stage==='published' && p.candidateId===cp.candidateId && p.workspaceRevision===pool.revision)).at(-1);
      if (!previous || !(inherited=this.read(previous).changes)) throw new RunFailure('conflict', '缺少已发布基线的原始检查点');
    }
    const payload: Payload = {
      candidate: metadata, files, evidence, report, nodeInput,
      base: board.workspaceRevision, requirement: board.requirement!.digest,
      source: origin?.id, changes: origin ? undefined : pool.archive(dir,inherited),
    };
    const cp: Checkpoint = {
      id: randomUUID(), wave, lane, stage, candidateId, workspaceRevision: revision,
      requirementVersion: board.requirementVersion, createdAt: new Date().toISOString(), digest: digest(payload),
    };
    this.runs.checkpoint(board.runId, cp.id, gzipSync(JSON.stringify(payload)));
    board.checkpoints.push(cp);
    this.runs.record(this.task, 'CheckpointCreated', stage + ' · ' + wave + ' · ' + lane, { candidateId });
    return cp;
  }

  private read(cp: Checkpoint) {
    return readPayload(this.board,this.runs,cp);
  }

  // Read-only materialization for independent scoring. Never toggle recovery
  // or publish a checkpoint to the user's workspace to inspect an attempt.
  artifact(pool: Snapshots, id: string) {
    return archivedCandidate(this.board,this.runs,pool,id);
  }

  nodeOutput(pool:Snapshots,wave:number,lane:string,nodeInput:string) {
    const cp=this.board.checkpoints.filter(c=>c.lane===lane && c.stage==='executed' && c.wave<=wave).at(-1);
    if (!cp) return;
    if (cp.wave!==wave && this.board.checkpoints.some(c=>c.wave>=cp.wave && c.wave<wave && c.stage==='reviewed')) return;
    const data=this.read(cp);
    if (data.nodeInput!==nodeInput) {
      if (cp.wave===wave) throw new RunFailure('conflict', '节点检查点输入已变化，拒绝重放');
      return;
    }
    if (!data.changes) throw new RunFailure('conflict', '节点检查点缺少变更');
    return {wave:cp.wave,candidate:{...data.candidate,dir:pool.restore(data.changes,cp.workspaceRevision)}};
  }

  load(pool: Snapshots, wave: number, lane: string) {
    const board = this.board;
    if (!board.recovering) return;
    const cp = board.checkpoints.filter(c => c.wave === wave && c.lane === lane).at(-1);
    if (!cp) return;
    const payload = this.read(cp);
    const origin = payload.source && board.checkpoints.find(c => c.id === payload.source && c.candidateId === cp.candidateId);
    if (payload.source && !origin) throw new RunFailure('conflict', '检查点缺少产物');
    const files = origin ? this.read(origin).changes : payload.changes;
    if (!files) throw new RunFailure('conflict', '检查点缺少文件变更');
    const dir = pool.restore(files, cp.workspaceRevision);
    const parents = this.previous(payload.report);
    if (payload.report?.deferred && !this.closedWave(wave)) {
      const verified = board.checkpoints.filter(c => c.candidateId === cp.candidateId && c.stage === 'verified').at(-1);
      if (verified) payload.evidence = this.read(verified).evidence;
      payload.report = undefined;
    }
    return { ...payload, candidate: { ...payload.candidate, dir }, cp, parents };
  }

  previous(report: CandidateReport | undefined): Evaluated[] {
    return (report?.parents ?? []).map(id => {
      const cp = this.board.checkpoints.filter(c => c.candidateId === id && c.stage === 'reviewed').at(-1);
      if (!cp) throw new RunFailure('conflict', '检查点缺少上轮记录');
      const payload = this.read(cp);
      if (!payload.report) throw new RunFailure('conflict', '检查点缺少历史缺陷');
      return { ...payload.candidate, dir: '', files: payload.files, report: payload.report };
    });
  }

  published() {
    if (!this.board.recovering || !this.board.publishedRevision) return;
    const {board,runs}=this;
    const cp=board.checkpoints.filter(c=>c.stage==='reviewed' && c.workspaceRevision===board.publishedRevision &&
      runs.operation(board.runId,'publish/'+c.candidateId)?.state==='done').at(-1);
    if (!cp) throw new RunFailure('conflict', '缺少实际发布版本的检查点');
    const through=runs.get<number>(board.runId,'published-through/'+cp.candidateId) ?? cp.wave;
    return {...cp,through};
  }

  finishPublication(id:string) {
    const {board,runs,task}=this;
    const reviewed=board.checkpoints.filter(c=>c.candidateId===id && c.stage==='reviewed').at(-1);
    if (!reviewed || !board.requirement) throw new RunFailure('conflict', '缺少发布前的审查记录');
    const {report,source}=this.read(reviewed);
    const origin=board.checkpoints.find(c=>c.id===source && c.stage==='executed' && c.candidateId===id);
    const plan=runs.get<PublicationPlan>(board.runId,'publication/'+id);
    if (!report || !report.verifiedAt || !origin || origin.workspaceRevision!==reviewed.workspaceRevision ||
        report.workspaceRevision!==reviewed.workspaceRevision || report.id!==id ||
        report.requirementVersion!==board.requirementVersion ||
        !checkEvidence(report.evidence, { candidateId:id, requirementVersion:board.requirementVersion,
          workspaceRevision:reviewed.workspaceRevision, verifiedAt:report.verifiedAt }) ||
        !qualifies(report,board.requirement.acceptance,board.requirementVersion))
      throw new RunFailure('conflict', '待恢复发布的候选摘要不一致');
    const archive=this.read(origin).changes;
    if(board.packageProtocol&&archive?.length&&!report.evidence.some(e=>checkPackage(e,reviewed.workspaceRevision)&&
        e.package?.patch===patchDigest(archive)))throw new RunFailure('conflict','待发布文件与干净目录复验补丁不符');
    runs.reconcilePublication(task, id, reviewed.workspaceRevision, () => {
      if (workspaceRevision(board.workspace)===reviewed.workspaceRevision) return;
      if (!plan || plan.revision!==reviewed.workspaceRevision || !archive ||
          plan.base!==(board.publishedRevision ?? board.workspaceRevision))
        throw new RunFailure('conflict', '缺少可核对的逐文件记录，请保留现场');
      Snapshots.finishPublication(board.workspace,plan,archive);
    });
  }

  publish(pool: Snapshots, best: Evaluated) {
    const { report, dir } = best;
    const { board, task, runs } = this;
    if (!board.requirement || !qualifies(report, board.requirement.acceptance, board.requirementVersion))
      throw new RunFailure('conflict', '候选未通过全部必验项，不能写入工作区');
    if (workspaceRevision(dir) !== report.workspaceRevision) throw new RunFailure('conflict', '候选版本不一致');
    if(board.packageProtocol&&best.files.length){
      const origin=board.checkpoints.find(cp=>cp.stage==='executed'&&cp.candidateId===report.id);
      const changes=origin&&this.read(origin).changes;
      if(!changes||!report.evidence.some(e=>checkPackage(e,report.workspaceRevision!)&&e.package?.patch===patchDigest(changes)))
        throw new RunFailure('conflict','缺少当前发布补丁的干净目录复验');
    }
    const key = 'publish/' + report.id;
    const plan=pool.publicationPlan(dir);
    if (!runs.operation(board.runId,key)) {
      runs.put(board.runId,'publication/'+report.id,plan);
      runs.put(board.runId,'published-through/'+report.id,
        Math.max(report.wave,...(task.delivery?.candidates ?? []).filter(c=>!c.deferred).map(c=>c.wave)));
    }
    const operation = runs.begin<string>(board.runId, key, [report.workspaceRevision, board.requirement!.digest]);
    if (workspaceRevision(board.workspace) !== pool.revision) {
      if (!operation.replay) runs.settle(board.runId, key, 'failed');
      throw new RunFailure('conflict', '工作区已变更，保留用户修改');
    }
    if (!operation.replay) {
      try {
        if (workspaceRevision(board.workspace) !== report.workspaceRevision) pool.publish(dir,runs.get<PublicationPlan>(board.runId,'publication/'+report.id) ?? plan);
      } catch (err) {
        runs.settle(board.runId, key, workspaceRevision(board.workspace) === pool.revision ? 'failed' : 'unknown');
        throw err;
      }
    }
    const current = workspaceRevision(board.workspace);
    if (current !== report.workspaceRevision) throw new RunFailure('conflict', '工作区已变更，请重新核对');
    board.publishedRevision = current;
    board.bestCandidateId = report.id;
    if (!operation.replay) runs.settle(board.runId, key, 'done', current, task);
    const existing = board.checkpoints.filter(c=>c.candidateId===report.id && c.stage==='published').at(-1);
    if (!existing || digest(this.read(existing).report) !== digest(report))
      this.save(pool, report.wave, 'published', 'published', report.id, best, best.files, report.evidence, report);
    runs.record(task, 'CandidateSelected', '已保留最佳版本', { candidateId: report.id, key: 'selected/'+report.id+'/'+digest(report) });
  }
}
