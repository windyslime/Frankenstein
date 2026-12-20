import { blockingFailures, decideChecks, successful, supportsCheck } from './proof';
import { commandBlocker } from './failures';
export { supportsCheck } from './proof';
import type { AcceptanceCheck, CandidateReport, DeliveryMode, Evidence } from '../src/types/domain';

export function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      ]
    : [];
}

export function objectFrom(text: string): Record<string, unknown> {
  try {
    const block = text.trim();
    const fenced = /^\x60{3}(?:json)?\s*([\s\S]+?)\s*\x60{3}$/i.exec(block);
    const value = JSON.parse(fenced ? fenced[1] : block);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    /* Unstructured responses cannot qualify a candidate. */
  }
  return {};
}

// Keep only objective records along the chosen branch. The ok flag describes
// collection of the log, never success of the historical command.
export function processEvidence(previous: Evidence[], current: Evidence[], checkIds?: string[]): Evidence[] {
  const prior = previous.filter(e => e.kind === 'history').map(({ id, kind, label, log, ok, historyOf }) =>
    ({ id, kind, label, log, ok, historyOf, checkIds }));
  const records = current.filter(e => e.kind === 'command' || e.kind === 'diff' || e.kind === 'workflow');
  if (!records.length) return prior;
  const limit = Math.floor(6000 / records.length);
  return [...prior, {
    id: 'H' + (prior.length + 1), kind: 'history', checkIds, ok: true, label: '第 ' + (prior.length + 1) + ' 次验证记录',
    historyOf: { revision: records[0].workspaceRevision ?? '', candidate: records[0].candidateId ?? '',
      failedCommands: records.filter(e => e.kind==='command' && !e.ok && !e.blocked &&
        e.exitCode !== undefined && e.exitCode > 0 && !commandBlocker(e.exitCode)).flatMap(e => e.command ? [e.command] : []) },
    log: JSON.stringify(records.map(({ kind, label, exitCode, log }) =>
      ({ kind, label, exitCode, log: log.slice(0, limit) }))),
  }];
}

const dimensions = ['correctness','stability','performance','maintenance','usability'] as const;
function qualityOf(value:unknown): CandidateReport['quality'] {
  if (!value || typeof value!=='object' || Array.isArray(value)) return;
  const quality:NonNullable<CandidateReport['quality']>={};
  for (const key of dimensions) {
    const score=(value as Record<string,unknown>)[key];
    if (typeof score==='number' && Number.isFinite(score) && score>=0 && score<=100) quality[key]=score;
  }
  return Object.keys(quality).length ? quality : undefined;
}

// Record the reviewer's own verdict only when it accounts for every visible
// criterion. Its correctness is assessed separately against the actual evidence.
function reviewDecision(result: Record<string,unknown>, criteria: AcceptanceCheck[], evidence: Evidence[]) {
  if (typeof result.passed !== 'boolean' || !Array.isArray(result.blockers) ||
      result.blockers.some(v => typeof v !== 'string' || !v.trim()) ||
      !Array.isArray(result.checks) || result.checks.length !== criteria.length || !criteria.length ||
      (result.score !== undefined && (typeof result.score !== 'number' || !Number.isFinite(result.score) ||
        result.score < 0 || result.score > 100))) return;
  const pending = new Set(criteria.map(c => c.id));
  const visible = new Set(evidence.map(e => e.id));
  for (const row of result.checks) {
    if (!pending.delete(row?.id) || !['passed','failed','unverified','blocked','notApplicable'].includes(row.status) ||
        !Array.isArray(row.evidence) || row.evidence.some((id: unknown) => typeof id !== 'string' || !visible.has(id)) ||
        new Set(row.evidence).size !== row.evidence.length ||
        (row.status === 'passed' && !row.evidence.length) ||
        (row.reason !== undefined && typeof row.reason !== 'string') ||
        (row.status === 'notApplicable' && !row.reason?.trim()) ||
        (result.passed && row.status !== 'passed')) return;
  }
  if (!pending.size && (!result.passed || !result.blockers.length)) return result.passed;
}

export function assess(criteria: AcceptanceCheck[], raw: string, evidence: Evidence[], visualReview?:boolean) {
  const result = objectFrom(raw);
  const reviewAccepted = reviewDecision(result, criteria, evidence);
  const failures = blockingFailures(evidence, criteria, visualReview);
  const rows = Array.isArray(result.checks) ? result.checks : [];
  const checks = criteria.map((ac): AcceptanceCheck => {
    const matches = rows.filter((row) => row?.id === ac.id);
    const row = matches.length === 1 ? matches[0] : undefined;
    const refs = Array.isArray(row?.evidence) && row.evidence.every((v: unknown) => typeof v === 'string')
      ? strings(row.evidence) : [];
    const onlyStatic = refs.every((id) => evidence.some((e) => e.id === id && e.kind === 'diff'));
    const checkResults = ac.checks ? decideChecks(ac, evidence, refs, visualReview) : undefined;
    const matching = supportsCheck(ac, evidence, refs, visualReview);
    const valid = matching && refs.length > 0 && refs.every(id => {
      const records = evidence.filter(e => e.id === id);
      if (records.length !== 1) return false;
      const [e] = records;
      if (successful(e)) return true;
      // A review may cite both alternatives for transparency. Only waive a
      // failure if this row proves its alternative and no other check needs it.
      if (ac.checks) return !failures.includes(e) &&
        checkResults?.some(k => k.status === 'notApplicable' && k.evidence.includes(id));
      return !e.digest && e.ok && !e.blocked && e.exitCode === undefined;
    }) && !(onlyStatic && failures.length);
    const blocked = checkResults?.some(k => k.status === 'blocked') ??
      evidence.some(e => e.blocked && (refs.includes(e.id) || (ac.requires && ac.requires === e.kind)));
    const status = checkResults?.some(k => k.status === 'failed') ? 'failed' :
      blocked || row?.status === 'blocked' ? 'blocked' :
      !ac.checks && row?.status === 'notApplicable' && typeof row.reason === 'string' && row.reason.trim() ? 'notApplicable' :
      row?.status === 'failed' ? 'failed' : row?.status === 'passed' && valid ? 'passed' : 'unverified';
    return {
      ...ac, checkResults,
      met: status === 'passed',
      status,
      evidence: refs.filter((id) => evidence.some((e) => e.id === id)),
      reason: typeof row?.reason === 'string' ? row.reason.slice(0, 500) : '',
    };
  });
  const blockers = strings(result.blockers);
  if (!evidence.length) blockers.push('缺少本轮客观证据');
  if (reviewAccepted !== true) {
    if (!blockers.length) blockers.push('盲审未明确通过');
  }
  for (const e of failures) blockers.push(e.label + ' 未通过');
  const passed = checks.length > 0 && checks.every((c) => c.met) && !blockers.length;
  const score = typeof result.score === 'number' ? Math.min(100, Math.max(0, result.score)) : 0;
  return { checks, blockers, passed, reviewAccepted, score, quality: qualityOf(result.quality), visualReview };
}

// The judge sees neither model identity nor cost. Cost only breaks a tie after quality.
export function rankReports(a: CandidateReport, b: CandidateReport) {
  const count = (r: CandidateReport) => r.checks.filter((c) => c.met).length;
  const errors = (r: CandidateReport) => blockingFailures(r.evidence, r.checks, r.visualReview).length;
  const quality = (r:CandidateReport) => dimensions.reduce((sum,key)=>sum+(r.quality?.[key] ?? r.score),0)/dimensions.length;
  const cost = (r:CandidateReport) => r.costCny ?? Infinity;
  return (
    Number(b.passed) - Number(a.passed) ||
    errors(a) - errors(b) ||
    count(b) - count(a) ||
    a.blockers.length - b.blockers.length ||
    quality(b) - quality(a) ||
    b.score - a.score ||
    cost(a) - cost(b) ||
    a.id.localeCompare(b.id)
  );
}

export const modeNames = {
  fast: '快速单路',
  standard: '标准复核',
  cooperate: '协作分工',
  compete: '同题竞争',
};

export function route(count: number, suggested: unknown, subtask?: string): DeliveryMode {
  // Two independent readings can describe the same requirement in different
  // words. Only use checklist size as a fallback when the head gave no mode.
  if (suggested === 'fast' || suggested === 'standard' || suggested === 'cooperate' || suggested === 'compete')
    return suggested;
  if (subtask || count >= 6) return subtask ? 'cooperate' : 'compete';
  return count <= 2 ? 'fast' : 'standard';
}
