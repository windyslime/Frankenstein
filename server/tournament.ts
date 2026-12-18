import { randomUUID } from 'node:crypto';
import type {
  AcceptanceCheck,
  CandidateReport,
  Delivery,
  DiffFileEvidence,
  Evidence,
} from '../src/types/domain';
import { rankReports } from './delivery';
import { Snapshots } from './snapshots';

interface Candidate {
  dir: string;
  document?: string;
  authors: string[];
}
type Evaluated = Candidate & { report: CandidateReport; files: DiffFileEvidence[] };
interface Options {
  workspace: string;
  delivery: Delivery;
  criteria: AcceptanceCheck[];
  signal: AbortSignal;
  exhausted(): boolean;
  work(dir: string, side: 'main' | 'secondary', feedback: string, document?: string): Promise<Candidate>;
  verify(pool: Snapshots, candidate: Candidate, files: DiffFileEvidence[]): Promise<Evidence[]>;
  review(
    candidate: Candidate,
    evidence: Evidence[],
    old: string[],
  ): Promise<Pick<CandidateReport, 'checks' | 'passed' | 'blockers' | 'score'>>;
  replan(feedback: string): Promise<string>;
  checkpoint(): Promise<void>;
  progress(): void;
  redact(error: unknown): string;
}
export function unresolved(report: CandidateReport) {
  return [
    ...report.blockers,
    ...report.checks
      .filter((c) => !c.met)
      .map((c) => (c.status === 'failed' ? '失败' : '未验证') + ' ' + c.text + ' ' + (c.reason || '')),
  ];
}

export async function tournament(opts: Options) {
  const { delivery, signal } = opts;
  const pool = new Snapshots(opts.workspace);
  let best: Evaluated | undefined;
  let feedback = '';
  const recordFailure = (wave: number, error: unknown) => {
    signal.throwIfAborted();
    const message = opts.redact(error);
    delivery.candidates.push({
      id: randomUUID().slice(0, 8),
      wave,
      passed: false,
      score: 0,
      evidence: [],
      checks: opts.criteria.map((c) => ({ ...c, met: false, status: 'unverified' })),
      blockers: [message],
    });
    feedback = message;
    opts.progress();
  };
  try {
    for (let wave = 1; wave <= delivery.maxWaves; wave++) {
      await opts.checkpoint();
      if (delivery.stop || opts.exhausted() || best?.report.passed) break;
      const prior = best ? unresolved(best.report) : [];
      if (wave > 1) {
        const errors = best?.report.evidence.filter((e) => !e.ok).map((e) => e.log) ?? [];
        feedback = [...prior, feedback, ...errors].join('\n').slice(0, 6000);
        try {
          feedback += '\n主控重排建议 ' + (await opts.replan(feedback));
        } catch (err) {
          recordFailure(wave, err);
          break;
        }
      }
      // Both branches must see the same input even when evaluated sequentially.
      const base: Evaluated | undefined = best;
      const instructions = feedback;
      const run = async (side: 'main' | 'secondary') => {
        const next = await opts.work(pool.fork(base?.dir), side, instructions, base?.document);
        next.authors = [...new Set([...(base?.authors ?? []), ...next.authors])];
        return next;
      };
      const candidates: Candidate[] = [];
      if (wave === 1 && delivery.mode === 'cooperate') {
        try {
          const [a, b] = await Promise.allSettled([run('main'), run('secondary')]);
          if (a.status === 'rejected') throw a.reason;
          if (b.status === 'rejected') throw b.reason;
          if (a.value.document && b.value.document) throw new Error('产出文档冲突，改由主执行整合');
          candidates.push({
            dir: pool.merge(a.value.dir, b.value.dir),
            authors: [...a.value.authors, ...b.value.authors],
            document: a.value.document || b.value.document,
          });
        } catch (err) {
          recordFailure(wave, err);
          continue;
        }
      } else {
        try {
          candidates.push(await run('main'));
        } catch (err) {
          recordFailure(wave, err);
        }
      }

      // Evaluate both competitors before deciding. Starting the second only
      // after the first verdict preserves a usable result on budget exhaustion.
      const count = delivery.mode === 'compete' && wave === 1 ? 2 : 1;
      for (let i = 0; i < count; i++) {
        await opts.checkpoint();
        if (i === 1 && !delivery.stop && !opts.exhausted()) {
          try {
            candidates[i] = await run('secondary');
          } catch (err) {
            recordFailure(wave, err);
          }
        }
        const candidate = candidates[i];
        if (!candidate) continue;
        try {
          const files = pool.diff(candidate.dir);
          const evidence = await opts.verify(pool, candidate, files);
          let result;
          try {
            result = await opts.review(candidate, evidence, prior);
          } catch (err) {
            signal.throwIfAborted();
            result = {
              passed: false,
              score: 0,
              blockers: [opts.redact(err)],
              checks: opts.criteria.map((c) => ({ ...c, met: false, status: 'unverified' as const })),
            };
          }
          const report = { ...result, evidence, wave, id: randomUUID().slice(0, 8) };
          delivery.candidates.push(report);
          if (evidence.length && (!best || rankReports(report, best.report) < 0)) {
            best = { ...candidate, report, files };
          }
          opts.progress();
        } catch (err) {
          recordFailure(wave, err);
        }
      }
    }
    await opts.checkpoint();
    if (!best?.report.passed) delivery.stop ??= opts.exhausted() ? '费用预算耗尽' : '已达到本轮尝试上限';
    if (best) {
      pool.publish(best.dir);
      delivery.selected = best.report.id;
    }
    return best;
  } finally {
    pool.close();
  }
}
