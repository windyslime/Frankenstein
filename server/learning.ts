import type { CandidateReport, ModelConfig, TaskRecord } from '../src/types/domain';
import type { ModelProfile, Observation, PairProfile, Reliability } from '../src/types/learning';
import { requiredSkillsFor } from './scoring';
import { applicableEvidence, decideChecks, matchesTarget } from './proof';
import { checkEvidence, qualifies, recordedChecksMatch } from './evidence';
import type { FrozenRequirement } from '../src/types/runtime';
import { commandBlocker } from './failures';

export const minimumSamples = 10;
export const modelVersion = (m: ModelConfig) => [m.providerId, m.modelId, m.version || 'unspecified'].join('/');
export function categoryOf(task: TaskRecord) {
  const board = task.runtime!;
  const checks = board.requirement?.acceptance.reduce((sum,row) => sum + (row.checks?.length ?? 1), 0) ?? 0;
  return {
    category: requiredSkillsFor(task, 'right_arm')[0] ?? 'unknown',
    difficulty: board.nodes.length >= 3 || checks >= 8 || board.requirement?.routing?.highRisk ? 'complex' :
      checks > 2 ? 'standard' : 'simple',
  };
}

export function calibration(rows: Pick<Observation, 'confidence' | 'objective'>[]): Reliability {
  const valid = rows.filter((r): r is {confidence:number; objective:boolean} =>
    typeof r.objective === 'boolean' && typeof r.confidence === 'number' &&
    Number.isFinite(r.confidence) && r.confidence >= 0 && r.confidence <= 1);
  const count = valid.length;
  const bins: Reliability['bins'] = [];
  for (let i=0; i<10; i++) {
    const sample = valid.filter(r => Math.min(9, Math.floor(r.confidence * 10)) === i);
    if (!sample.length) continue;
    const mean = sample.reduce((sum,r) => sum + r.confidence, 0) / sample.length;
    const actual = sample.filter(r => r.objective).length / sample.length;
    bins.push({ count: sample.length, mean, actual });
  }
  return { count, bins, uncertain: count < minimumSamples,
    brier: count ? valid.reduce((sum,r) => sum + (r.confidence - Number(r.objective)) ** 2, 0) / count : null,
    ece: count ? bins.reduce((sum,b) => sum + b.count * Math.abs(b.mean - b.actual), 0) / count : null };
}

const mean = (values: (number|null)[]) => {
  const known = values.filter((v): v is number => v !== null && Number.isFinite(v));
  return known.length ? known.reduce((a,b) => a+b,0) / known.length : null;
};

export function profiles(rows: Observation[]): ModelProfile[] {
  const groups = new Map<string,Observation[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.model,row.version,row.category,row.difficulty,row.role]);
    const bucket = groups.get(key) ?? [];
    // Multiple verdicts on a single task do not create independent calibration samples.
    if (!bucket.some(v => v.run === row.run)) bucket.push(row);
    groups.set(key, bucket);
  }
  return [...groups.values()].map(group => {
    const { model, version, category, difficulty, role, window } = group[0];
    return {
      model, version, category, difficulty, role, window, samples:group.length,
      successes:group.filter(v => v.delivered).length,
      avgCost: mean(group.map(v=>v.cost)), avgLatency:mean(group.map(v=>v.elapsed)),
      avgTokens: mean(group.map(v=>v.tokens))!, avgReworks:mean(group.map(v=>v.reworks))!,
      reliability: calibration(group), defects:[...new Set(group.flatMap(v=>v.defects))].slice(0,8),
    };
  });
}

// One matched initial attempt per version and run. Ignore joint authorship,
// missing measurements, later repairs and unverifiable reviewer opinions.
export function pairs(rows: Observation[]): PairProfile[] {
  const runs = new Map<string,Map<string, boolean>>();
  for (const row of rows) {
    if (row.role !== 'execution' || row.objective === null) continue;
    const trial = runs.get(row.run) ?? new Map<string,boolean>();
    if (!trial.has(row.version)) trial.set(row.version, row.objective);
    runs.set(row.run, trial);
  }
  const groups = new Map<string,{ a:string; b:string; outcomes:number[] }>();
  for (const trial of runs.values()) {
    const versions = [...trial.keys()].sort();
    for (const [i,a] of versions.entries()) for (const b of versions.slice(i+1)) {
      const key = JSON.stringify([a,b]);
      const group = groups.get(key) ?? {a,b,outcomes:[0,0,0,0]};
      group.outcomes[Number(trial.get(a))*2 + Number(trial.get(b))]++;
      groups.set(key,group);
    }
  }
  return [...groups.values()].map(({a,b,outcomes:[ff,fp,pf,pp]}) => {
    const count=ff+fp+pf+pp;
    const divisor = Math.sqrt((ff+fp)*(pf+pp)*(ff+pf)*(fp+pp));
    return {a,b,count, failedTogether:ff, complement:(fp+pf)/count,
      correlation: divisor ? (ff*pp-fp*pf)/divisor : null, uncertain:count<minimumSamples};
  });
}

// A catalogue entry is not evidence of the serving model. Legacy local
// reports can predate the call ledger. Never learn from a known mismatch.
export function attributable(task:TaskRecord, model:ModelConfig, operation?:(name:string)=>boolean) {
  const rows=task.ledger.filter(e=>e.type==='usage' && e.runId===task.runtime?.runId &&
    e.modelId===model.id && (!operation || !e.operation || operation(e.operation)));
  if (task.runtime?.requirement && !rows.length) return false;
  return rows.every(e=>!e.identityUnconfirmed && !e.outcomeUnknown &&
    (!e.modelVersion || e.modelVersion===model.version) && (!e.providerId || e.providerId===model.providerId) &&
    (!e.responseModels || (e.responseModels.length===1 && e.responseModels[0]===model.modelId)));
}

// Measure only obligations a matching runtime check can decide. A command
// that merely exits successfully is not ground truth for an entire artifact.
export function objective(report: CandidateReport, task:TaskRecord) {
  const criteria=task.runtime?.requirement?.acceptance ?? report.checks;
  if (!criteria.length) return null;
  if (report.verifiedAt && report.workspaceRevision) {
    try {
      if (!checkEvidence(report.evidence,{candidateId:report.id,requirementVersion:task.runtime!.requirementVersion,
          workspaceRevision:report.workspaceRevision,verifiedAt:report.verifiedAt})) return null;
    } catch {return null;}
  }
  let complete = true;
  for (const ac of criteria) {
    const measured = ac.checks;
    if (!measured?.length) return null;
    const records = report.evidence.filter(e => e.digest && e.candidateId === report.id && !e.blocked &&
      e.requirementVersion === task.runtime?.requirementVersion);
    const rows = decideChecks(ac, records, records.map(e => e.id), report.visualReview);
    for (const check of measured) {
      const row = rows.find(r => r.id === check.id);
      if (!row || row.status === 'notApplicable') continue;
      // A verdict is meaningful for a command or a machine measurement only.
      if ((check.kind !== 'command' && check.kind !== 'assertion') ||
          ('visualReview' in check && check.visualReview) ||
          !records.some(e => matchesTarget(check, ac.id, e))) { complete = false; continue; }
      if (row.status === 'failed') return false;
      if (row.status !== 'passed') complete = false;
    }
  }
  return complete ? true : null;
}

// A missing verdict, expired process or permission refusal describes the
// environment. Never train the router or downgrade a recipe on that basis.
export function measurableOutcome(report: CandidateReport, requirement?: FrozenRequirement) {
  if (report.deferred || !report.evidence.length) return false;
  if (requirement?.schemaVersion === 2 && report.passed)
    return qualifies(report, requirement.acceptance, requirement.version);
  const applicable = applicableEvidence(report.evidence, requirement?.acceptance ?? report.checks, report.visualReview);
  if (applicable.some(e => e.blocked || (e.kind === 'command' && commandBlocker(e.exitCode)))) return false;
  const first = report.evidence[0];
  if (!first.verifiedAt || !first.workspaceRevision || !first.requirementVersion) return false;
  try {
    if (requirement?.schemaVersion === 2 && (!report.verifiedAt || !report.workspaceRevision ||
        report.requirementVersion !== requirement.version ||
        new Set(report.evidence.map(e => e.id)).size !== report.evidence.length ||
        !recordedChecksMatch(report, requirement.acceptance))) return false;
    return checkEvidence(report.evidence, {
      candidateId:report.id, workspaceRevision:report.workspaceRevision ?? first.workspaceRevision,
      verifiedAt:report.verifiedAt ?? first.verifiedAt, requirementVersion:report.requirementVersion ?? first.requirementVersion,
    });
  } catch { return false; }
}

export function observe(task: TaskRecord, models: ModelConfig[]): Observation[] {
  const board = task.runtime!;
  const date = board.updatedAt;
  const rows: Observation[] = [];
  for (const report of task.delivery?.candidates ?? []) {
    if (!measurableOutcome(report, board.requirement)) continue;
    const matches = models.filter(m => report.authorIds?.length
      ? report.authorIds.includes(m.id) : report.authors?.includes(m.modelId));
    const execution = matches.length===1 && report.authors?.length === 1 && report.kind !== 'fusion' &&
      report.kind !== 'integrated' && (report.authorIds?.length ?? 1)===1 ? matches[0] : undefined;
    const review = models.find(m=>m.id===report.reviewer);
    const measured = objective(report,task);
    for (const model of [execution, review]) {
      if (!model) continue;
      const reviewer = model === review;
      const reviewOperation = (op: string) => op === 'blind/' + report.id || op === 'blind/' + report.id + '/supplement';
      if (!attributable(task,model,op=>reviewer ? reviewOperation(op) :
          op.startsWith('execute/'+report.wave+'/'))) continue;
      const usage = task.ledger.filter(e => e.runId === board.runId && e.modelId === model.id &&
        e.operation && reviewOperation(e.operation));
      const accepted = reviewer ? report.reviewAccepted : report.passed;
      if (reviewer && accepted === undefined) continue;
      rows.push({
        run: board.runId, candidate: report.id, model:model.id, version:modelVersion(model),
        ...categoryOf(task), role: reviewer ? 'review' : report.kind === 'repair' ? 'repair' : 'execution',
        objective: reviewer ? null : measured, delivered: reviewer ? accepted === measured : report.passed,
        confidence: reviewer ? null : report.confidence ?? null,
        tokens: reviewer ? usage.reduce((s,v)=>s+v.tokens,0) : report.tokens ?? 0,
        cost: reviewer ? (!usage.length || usage.some(e=>e.costCny == null || e.excluded?.length)
          ? null : usage.reduce((s,e)=>s+e.costCny!,0)) : report.costCny ?? null,
        elapsed: reviewer ? report.reviewDurationMs ?? null : report.durationMs ?? null,
        checks: Object.fromEntries(report.checks.map(c=>[c.id,c.met])), reworks:report.wave-1,
        defects: report.passed ? [] : [report.failureCause ?? 'unknown'], window:model.effectiveContextTokens, date,
      });
      if (reviewer && measured === null) rows.pop();
    }
  }
  return rows;
}

export function historyAdjustment(model: ModelConfig, task: TaskRecord, rows: Observation[], partner?: ModelConfig) {
  const kind = categoryOf(task);
  const family = rows.filter(r=>r.category===kind.category && r.difficulty===kind.difficulty);
  const version = modelVersion(model);
  const score = profiles(family).find(p=>p.version===version && p.role==='execution');
  if (!score || score.samples < minimumSamples) return 0;
  const pair = partner && modelVersion(partner)!==version && pairs(family).find(p=>!p.uncertain &&
    [p.a,p.b].includes(version) && [p.a,p.b].includes(modelVersion(partner)));
  const penalty = score.reliability.uncertain ? 0 : (score.reliability.brier ?? 0) * 5;
  return (score.successes / score.samples - 0.5) * 12 - penalty +
    (pair ? 5 * (pair.complement - pair.failedTogether / pair.count) : 0);
}
