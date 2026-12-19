import { randomUUID } from 'node:crypto';
import type {
  AcceptanceCheck,
  CandidateReport,
  Delivery,
  DiffFileEvidence,
  Evidence,
  ModelConfig,
  TaskRecord,
} from '../src/types/domain';
import { rankReports } from './delivery';
import { Snapshots, workspaceRevision } from './snapshots';
import { bindEvidence, checkEvidence, qualifies } from './evidence';
import type { Recovery } from './recovery';
import type { EvidenceBinding } from '../src/types/runtime';

export interface Candidate {
  dir: string;
  document?: string;
  authors: string[];
  authorIds?: string[];
  operations?: string[];
  toolRecords?: import('./scoring').ExecutedToolTelemetry[];
  costCny?: number | null;
  tokens?: number;
  durationMs?: number;
  confidence?: number;
}
export type Evaluated = Candidate & { report: CandidateReport; files: DiffFileEvidence[] };
interface Options {
  workspace: string;
  expectedRevision?: string;
  requirementVersion?: number;
  evaluated?(value: Evaluated, best: Evaluated | undefined): void;
  selecting?(value:Evaluated):void;
  recovery?: Recovery;
  verifying?(files: DiffFileEvidence[], id: string): void;
  reviewing?(evidence: Evidence[], id: string): void;
  restorePhase?(phase: 'Executing' | 'Verifying' | 'Reviewing'): void;
  resumeExecution?(wave: number, lane: Side): void;
  concurrent?(sides: number): void;
  mustStop?(error: unknown): boolean;
  usage?(id: string): CandidateUsage;
  integrate?(pool: Snapshots, base: string, wave: number, feedback: string, original: Evaluated | undefined, candidateId: string): Promise<Candidate>;
  delivery: Delivery;
  criteria: AcceptanceCheck[];
  signal: AbortSignal;
  exhausted(): boolean;
  work(dir: string, side: 'main' | 'secondary', feedback: string, document: string | undefined, wave: number, candidateId: string): Promise<Candidate>;
  verify(pool: Snapshots, candidate: Candidate, files: DiffFileEvidence[], binding: EvidenceBinding): Promise<Evidence[]>;
  review(
    candidate: Candidate,
    evidence: Evidence[],
    old: string[],
    priorEvidence: Evidence[],
    candidateId: string,
  ): Promise<Pick<CandidateReport, 'checks' | 'passed' | 'blockers' | 'score' | 'reviewer' | 'reviewAccepted' | 'reviewDurationMs' | 'quality' | 'visualReview'>>;
  stalled?(feedback: string): Promise<void>;
  replan(feedback: string, wave: number, incumbent?: CandidateReport): Promise<string>;
  checkpoint(): Promise<void>;
  progress(): void;
  redact(error: unknown): string;
}
type CandidateUsage = Pick<CandidateReport, 'costCny' | 'tokens' | 'reviewCostCny' | 'reviewTokens' |
  'authors' | 'authorIds' | 'durationMs'>;

// Charge each dispatch exactly once, including rejected answers, retries and
// restored tool loops. A fusion itself only incurs a fresh verification/review.
export function candidateUsage(task: TaskRecord, models: ModelConfig[], id: string): CandidateUsage {
  const rows = task.ledger.filter(e => e.runId === task.runtime?.runId && e.candidateId === id && e.type === 'usage');
  const work = rows.filter(e => e.operation?.startsWith('execute/'));
  const review = rows.filter(e => /^(blind|history|regression)\//.test(e.operation ?? ''));
  const sum = (calls: typeof rows) => calls.some(e => e.costCny == null || e.excluded?.length || e.outcomeUnknown)
    ? null : calls.reduce((n, e) => n + e.costCny!, 0);
  const tokens = (calls: typeof rows) => calls.reduce((n,e) => n + e.tokens, 0);
  const authorIds = [...new Set(work.flatMap(e => e.modelId ? [e.modelId] : []))];
  return {
    ...(work.length && {
      costCny: sum(work), tokens: tokens(work), durationMs: work.reduce((n,e) => n + (e.latencyMs ?? 0), 0),
      authorIds, authors: [...new Set(models.filter(m => authorIds.includes(m.id)).map(m => m.modelId))],
    }),
    ...(review.length && { reviewCostCny: sum(review), reviewTokens: tokens(review) }),
  };
}

export function unresolved(report: CandidateReport) {
  return [
    ...report.blockers,
    ...report.checks
      .filter((c) => !c.met)
      .map((c) => c.id + ' ' + (c.status ?? 'unverified') + ' ' + c.text + ' ' + (c.reason || '')),
  ];
}

type Side = 'main' | 'secondary';
type Lane = Side | 'fusion';
type Entry = { candidate: Candidate; files: DiffFileEvidence[]; id: string; evidence?: Evidence[]; report?: CandidateReport;
  restored?: boolean };

function integrate(pool: Snapshots, a: Candidate, b: Candidate, base?: string): Candidate {
  if (a.document && b.document) throw new Error('产出文档冲突，改由主执行整合');
  return {
    dir: pool.merge(a.dir, b.dir, base),
    authors: [...new Set([...a.authors, ...b.authors])],
    authorIds: [...new Set([...(a.authorIds ?? []), ...(b.authorIds ?? [])])],
    toolRecords: [...(a.toolRecords ?? []), ...(b.toolRecords ?? [])],
    operations: [...(a.operations ?? []), ...(b.operations ?? [])],
    document: a.document || b.document, tokens: (a.tokens ?? 0) + (b.tokens ?? 0),
    costCny: a.costCny == null || b.costCny == null ? null : a.costCny + b.costCny,
    durationMs: Math.max(a.durationMs ?? 0, b.durationMs ?? 0),
  };
}

async function evaluate(opts: Options, pool: Snapshots, entry: Entry, wave: number,
  lane: Lane, parents: Evaluated[]): Promise<Evaluated> {
  const { candidate, files, id } = entry;
  const binding: EvidenceBinding = { candidateId: id, requirementVersion: opts.requirementVersion ?? 1,
    workspaceRevision: workspaceRevision(candidate.dir), verifiedAt: new Date().toISOString() };
  await opts.checkpoint();
  // A restored checkpoint already recorded its phase transitions. Re-establish
  // the phase without appending duplicate events, and only run the callbacks
  // for stages this evaluation still has to perform.
  if (entry.restored && entry.report) opts.restorePhase?.('Reviewing');
  else if (entry.restored && entry.evidence) opts.restorePhase?.('Verifying');
  if (!entry.evidence) opts.verifying?.(files, id);
  let evidence: Evidence[];
  if (entry.evidence) {
    binding.verifiedAt = entry.evidence[0]?.verifiedAt ?? binding.verifiedAt;
    if (!checkEvidence(entry.evidence, binding)) throw new Error('检查点证据与当前版本不一致');
    evidence = entry.evidence;
  } else {
    const raw = await opts.verify(pool, candidate, files, binding);
    binding.verifiedAt = new Date().toISOString();
    evidence = bindEvidence(raw, binding);
    opts.recovery?.save(pool, wave, lane, 'verified', id, candidate, files, evidence);
  }
  await opts.checkpoint();
  if (!entry.report) opts.reviewing?.(evidence, id);
  if (entry.report) {
    const report = entry.report;
    if (report.workspaceRevision !== binding.workspaceRevision ||
        (report.passed && !qualifies(report, opts.criteria, binding.requirementVersion)))
      throw new Error('恢复的验收证据与当前产物不一致');
    return { ...candidate, report, files };
  }
  let result;
  try {
    // A fusion starts a new evidence chain. A repair can reference earlier
    // objective logs in its separate, second-stage process review only.
    result = await opts.review(candidate, evidence, parents.flatMap(p => unresolved(p.report)),
      parents.length === 1 ? parents[0].report.evidence : [], id);
  } catch (err) {
    opts.signal.throwIfAborted();
    if (opts.mustStop?.(err)) throw err;
    result = {
      passed: false, score: 0, blockers: [opts.redact(err)], deferred: true,
      checks: opts.criteria.map(c => ({ ...c, met: false, status: 'unverified' as const })),
    };
  }
  await opts.checkpoint();
  if (!checkEvidence(evidence.filter(e => e.kind !== 'history'), binding)) throw new Error('检查点评审期间证据已变更');
  const usage = opts.usage?.(id);
  const report: CandidateReport = {
    ...result, ...binding, id, wave, lane, files,
    kind: lane === 'fusion' ? 'fusion' : parents.length ? 'repair' :
      opts.delivery.mode === 'cooperate' ? 'integrated' : 'original',
    parents: parents.map(p => p.report.id), authors: candidate.authors, authorIds: candidate.authorIds, tokens: candidate.tokens,
    costCny: candidate.costCny, durationMs: candidate.durationMs, confidence: candidate.confidence,
    reviewTokens: usage?.reviewTokens, reviewCostCny: usage?.reviewCostCny,
    evidence: bindEvidence(evidence, binding),
    checks: result.checks.map(check => ({ ...check, ...binding })),
  };
  if (report.passed && !qualifies(report, opts.criteria, binding.requirementVersion)) {
    report.passed = false;
    report.blockers.push('缺少本版逐项验证依据');
  }
  opts.recovery?.save(pool, wave, lane, 'reviewed', id, candidate, files, report.evidence, report);
  return { ...candidate, report, files };
}

export async function tournament(opts: Options) {
  const { delivery, signal, recovery } = opts;
  const pool = new Snapshots(opts.workspace, opts.expectedRevision);
  let best: Evaluated | undefined;
  let feedback = '';
  let stale = 0;
  const ids = new Map<string, string>();
  function candidateId(wave: number, lane: Lane) {
    const key = wave + '/' + lane;
    const id = ids.get(key) ?? recovery?.candidateId(wave, lane) ?? randomUUID();
    ids.set(key, id);
    return id;
  }
  const recordFailure = (wave: number, lane: Lane, error: unknown, entry?: Entry) => {
    signal.throwIfAborted();
    if (opts.mustStop?.(error)) throw error;
    const message = opts.redact(error);
    const id = entry?.id ?? candidateId(wave, lane);
    const usage = opts.usage?.(id);
    const report: CandidateReport = {
      ...usage, id, wave, lane, passed: false, score: 0, evidence: [], requirementVersion: opts.requirementVersion,
      ...(entry && { files: entry.files, authors: entry.candidate.authors, authorIds: entry.candidate.authorIds,
        costCny: entry.candidate.costCny, tokens: entry.candidate.tokens, durationMs: entry.candidate.durationMs }),
      checks: opts.criteria.map(c => ({ ...c, met: false, status: 'unverified' })), blockers: [message],
    };
    const index = delivery.candidates.findIndex(r => r.id === id);
    if (index < 0) delivery.candidates.push(report);
    else delivery.candidates[index] = report;
    feedback = message;
    opts.progress();
  };
  const prepared = (wave: number, lane: Lane, candidate: Candidate): Entry => {
    const files = pool.diff(candidate.dir);
    const id = candidateId(wave, lane);
    const usage = opts.usage?.(id);
    if (usage?.tokens !== undefined) {
      candidate.costCny = usage.costCny;
      candidate.tokens = usage.tokens;
    }
    recovery?.save(pool, wave, lane, 'executed', id, candidate, files);
    return { id, files, candidate };
  };
  const restore = (wave: number, lane: Lane) => {
    const saved = recovery?.load(pool, wave, lane);
    return saved && { ...saved, id: saved.cp.candidateId, restored: true };
  };
  const judge = async (wave: number, lane: Lane, entry: Entry, parents: Evaluated[]) => {
    const assessed = await evaluate(opts, pool, entry, wave, lane, parents);
    const { report } = assessed;
    const existing = delivery.candidates.findIndex(r => r.id === report.id);
    if (existing < 0) delivery.candidates.push(report);
    else delivery.candidates[existing] = report;
    if (report.evidence.length && (!best || rankReports(report, best.report) < 0)) best = assessed;
    opts.evaluated?.(assessed, best);
    opts.progress();
    return assessed;
  };
  try {
    const published = recovery?.published();
    if (published) {
      const lane = published.lane as Lane;
      const entry = restore(published.wave, lane);
      if (!entry) throw new Error('已发布的检查点缺失');
      await judge(published.wave, lane, entry, entry.parents);
    }
    const lastWave = published?.through ?? 0;
    for (let wave = lastWave + 1; wave <= delivery.maxWaves; wave++) {
      await opts.checkpoint();
      if (delivery.stop || opts.exhausted() || best?.report.passed) break;
      const prior = best ? unresolved(best.report) : [];
      if (wave > 1) {
        const errors = best?.report.evidence.filter(e => !e.ok) ?? [];
        const logs = errors.map(e => e.id + ' ' + e.label + ' ' + (e.exitCode ?? '') + '\n' +
          (e.log.length > 1500 ? e.log.slice(0,750)+'\n…\n'+e.log.slice(-750) : e.log));
        // All unresolved criteria and reasons are mandatory. Only previous
        // advice and verbose output may be shortened.
        const last = delivery.mode === 'compete' && best ? [] : [feedback.slice(-2000)];
        feedback = [...prior, ...logs, ...last].join('\n');
        try {
          if (recovery) feedback=recovery.replanInput(wave,best?.report.id,feedback,stale);
          feedback += '\n主控重排建议 ' + await opts.replan(feedback, wave, best?.report);
        } catch (err) {
          signal.throwIfAborted();
          if (opts.mustStop?.(err)) throw err;
          delivery.stop ??= '重排失败 ' + opts.redact(err);
          opts.progress();
          break;
        }
      }
      const round = delivery.rounds?.find(r=>r.wave===wave);
      const closed = recovery?.closedWave(wave);
      if (closed) {
        for (const {id,lane,failure,eliminatedBy} of closed.outcomes) {
          if (failure) {
            if (!delivery.candidates.some(c=>c.id===id)) delivery.candidates.push(failure);
            continue;
          }
          const entry = restore(wave,lane);
          if (!entry?.report || entry.id !== id) throw new Error('缺少已封存的候选检查点');
          const historical = await judge(wave,lane,entry,entry.parents);
          if (eliminatedBy) historical.report.eliminatedBy=eliminatedBy;
        }
        if (round?.incumbent && round.incumbent!==best?.report.id) {
          const prior = delivery.candidates.find(c=>c.id===round.incumbent);
          if (prior) prior.eliminatedBy=best?.report.id;
        }
        if (best?.report.id!==closed.parent) throw new Error('封存的最佳版本与重排检查点不一致');
        stale=closed.stale;
        continue;
      }
      const previousBest: Evaluated | undefined = best;
      // New entrants never inherit a rival's tree, review, document or feedback.
      const base: Evaluated | undefined = round ? undefined : best;
      const parents = base ? [base] : [];
      const instructions = round ? '' : feedback;
      const run = async (side: Side) => {
        const id = candidateId(wave, together ? 'main' : side);
        const next = await opts.work(pool.fork(base?.dir), side, instructions, base?.document, wave, id);
        if (base?.toolRecords) next.toolRecords = [...base.toolRecords, ...(next.toolRecords ?? [])];
        next.authors = [...new Set([...(base?.authors ?? []), ...next.authors])];
        next.authorIds = [...new Set([...(base?.authorIds ?? []), ...(next.authorIds ?? [])])];
        return next;
      };
      const together = (wave === 1 || !!opts.integrate) && delivery.mode === 'cooperate';
      const compete = delivery.mode === 'compete' && (wave === 1 || !!round);
      // Both entrants start on the original tree. Promote only the better
      // branch to targeted repair. Legacy callers without a strategy handed
      // the selected result to the main integrator after judging.
      const promoted: Side = delivery.mode === 'compete' && delivery.strategy && base?.report.lane === 'secondary'
        ? 'secondary' : 'main';
      const lanes: Side[] = round?.kind==='challenger' ? [round.models.main?'main':'secondary'] :
        compete ? ['main', 'secondary'] : [promoted];
      const execute = async (side: Side) => {
        const cached = restore(wave, side);
        if (cached) {
          // Re-apply the lane's recorded execution start (if the original work
          // actually emitted one) so a restored lane resumes in Executing.
          opts.resumeExecution?.(wave, side);
          return cached;
        }
        if (!together) return prepared(wave, side, await run(side));
        if (opts.integrate) return prepared(wave, side, await opts.integrate(pool, pool.fork(base?.dir), wave, instructions, base, candidateId(wave, side)));
        const [a, b] = await Promise.allSettled([run('main'), run('secondary')]);
        if (a.status === 'rejected') throw a.reason;
        if (b.status === 'rejected') throw b.reason;
        return prepared(wave, side, integrate(pool, a.value, b.value));
      };
      const parallel = compete && lanes.length===2 && ['parallel', 'elimination'].includes(delivery.strategy ?? '');
      let entries: PromiseSettledResult<Entry>[] | undefined;
      if (parallel || together) opts.concurrent?.(2);
      if (parallel) {
        try { entries = await Promise.allSettled(lanes.map(execute)); }
        finally { opts.concurrent?.(0); }
      }
      const finalists: Evaluated[] = [];
      for (const [i, side] of lanes.entries()) {
        await opts.checkpoint();
        if (!entries && i && (delivery.stop || opts.exhausted())) break;
        let entry: Entry | undefined;
        try {
          const cached = entries?.[i];
          if (cached?.status === 'rejected') throw cached.reason;
          entry = cached ? cached.value : await execute(side);
          if (together) opts.concurrent?.(0);
          finalists.push(await judge(wave, side, entry, parents));
        } catch (err) {
          if (together) opts.concurrent?.(0);
          recordFailure(wave, side, err, entry);
        }
      }
      if (delivery.fusion && finalists.length === 2 && !delivery.stop && !opts.exhausted() &&
          finalists.every(f => f.files.length && f.report.evidence.every(e => e.ok))) {
        try {
          const entry = restore(wave, 'fusion') ??
            prepared(wave, 'fusion', integrate(pool, finalists[0], finalists[1], base?.dir));
          await judge(wave, 'fusion', entry, finalists);
        } catch (err) { recordFailure(wave, 'fusion', err); }
      }
      if (compete && best && delivery.strategy === 'elimination') {
        for (const row of delivery.candidates) {
          if ((row.wave === wave || row.id===round?.incumbent) && row.id !== best.report.id)
            row.eliminatedBy = best.report.id;
        }
        opts.progress();
      }
      const coverage = (value?: Evaluated) => value?.report.checks.filter(c => c.met).length ?? 0;
      const errors = (value?: Evaluated) => value?.report.evidence.filter(e => !e.ok).length ?? Infinity;
      stale = !best?.report.passed && coverage(best) <= coverage(previousBest) && errors(best) >= errors(previousBest) ? stale + 1 : 0;
      if ((stale >= 2 || (wave === delivery.maxWaves && wave >= 2)) &&
          !best?.report.passed && !delivery.stop && !opts.exhausted() && opts.stalled) {
        const latest = delivery.candidates.filter(c => c.wave >= wave - 1).flatMap(unresolved);
        try { await opts.stalled(latest.join('\n').slice(0, 3000) || '未能完成连续两轮执行'); }
        catch (err) {
          signal.throwIfAborted();
          if (opts.mustStop?.(err)) throw err;
          delivery.stop = '连续失败后的复核未通过 ' + opts.redact(err);
        }
      }
      if (stale >= 2) { delivery.stop ??= '连续两轮没有实质进展'; break; }
    }
    await opts.checkpoint();
    if (!best?.report.passed) delivery.stop ??= opts.exhausted() ? '费用预算耗尽' : '已达到本轮尝试上限';
    if (best) {
      if (best.report.passed && !qualifies(best.report,opts.criteria,opts.requirementVersion ?? 1))
        throw new Error('发布前证据失效，原文件保持不变');
      opts.selecting?.(best);
      if (recovery) recovery.publish(pool, best);
      else pool.publish(best.dir);
      delivery.selected = best.report.id;
    }
    return best;
  } finally {
    pool.close();
  }
}
