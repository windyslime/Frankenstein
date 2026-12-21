import { isDeepStrictEqual } from 'node:util';
import {validSeries} from './performanceSeries';
import type { AcceptanceCheck, Evidence } from '../src/types/domain';
import type { Bounds3D, VerificationCheck } from '../src/types/verification';

export function bounds(box:unknown): Bounds3D {
  const c=box as Bounds3D;
  if (!(c && [c.min,c.max].every(v=>Array.isArray(v) && v.length===3 && v.every(Number.isFinite)) &&
    c.min.every((x,i)=>x<c.max[i]))) throw new Error('包围盒必须包含三维世界坐标 min、max，且体积大于零');
  return { min:c.min, max:c.max };
}

export function boxRelation(left:unknown,right:unknown,relation:'above'|'contains'|'separated') {
  const a=bounds(left), b=bounds(right);
  if (relation==='above') return a.min[1]>=b.max[1];
  if (relation==='contains') return a.min.every((x,i)=>x<=b.min[i] && a.max[i]>=b.max[i]);
  return a.min.some((x,i)=>x>=b.max[i] || b.min[i]>=a.max[i]);
}

type Page = Extract<VerificationCheck, { entry: string }>;
export function samePageTarget(a: Page, b: Page) {
  return a.kind === b.kind && a.entry === b.entry && a.width === b.width && a.height === b.height &&
    a.fps === b.fps && a.selector === b.selector && a.assert === b.assert && !!a.visualReview === !!b.visualReview;
}

// Only structured observations enter these predicates. Labels, user prose,
// reviewer rationales and redacted or translated logs are display data.
export function matchesTarget(check: VerificationCheck, criterion: string, e: Evidence): boolean {
  return !!e.checkIds?.includes(check.id) && observesTarget(check,criterion,e);
}

/** A locator, not a verdict. Include failures and missing observations.
 * The blind reviewer must still cite and interpret the actual evidence. */
export function citationIndex(criteria:AcceptanceCheck[],evidence:Evidence[]) {
  return criteria.map(c=>({
    criterion:c.id,
    targets:(c.checks??[]).map(check=>[check.id,evidence.filter(e=>matchesTarget(check,c.id,e)).map(e=>e.id)])
  }));
}

export function observesTarget(check: VerificationCheck, criterion: string, e: Omit<Evidence,'id'>): boolean {
  switch (check.kind) {
    case 'command': return e.kind === 'command' && e.command === check.command;
    case 'diff': return e.kind === 'diff' && e.jsonAttempted === undefined && e.target === check.target;
    case 'document': return e.kind === 'document';
    case 'workflow': return e.kind === 'workflow' && e.rule === check.rule;
    case 'history': return e.kind === 'history';
    case 'browser': case 'replay':
      return e.kind === 'browser' && e.entry === check.entry && !!e.page && samePageTarget(e.page, check);
    case 'assertion':
      return e.kind === 'assertion' && e.criterion === criterion && e.validator === check.probe.kind &&
        isDeepStrictEqual(e.probe, check.probe);
    default: return false;
  }
}

export function successful(e: Evidence) {
  return e.ok && !e.blocked && (e.kind !== 'command' || e.exitCode === (e.expectedExitCode ?? 0));
}

export function meetsLimit(actual: unknown, maxMs: number, comparison: 'lt' | 'lte' = 'lte') {
  return typeof actual === 'number' && Number.isFinite(actual) && actual >= 0 &&
    (comparison === 'lt' ? actual < maxMs : actual <= maxMs);
}

// false means an observed counterexample. Missing data remains unknown,
// even when a producer happened to set its overall success flag.
function measurement(check: VerificationCheck, e: Evidence): boolean | undefined {
  const value = e.observation;
  const compare = (actual: unknown, expected: unknown) =>
    actual === undefined ? undefined : actual === expected;
  const all = (...results: (boolean | undefined)[]) =>
    results.includes(false) ? false : results.includes(undefined) ? undefined : true;
  const viewport = (target: { width?: number; height?: number }) => target.width === undefined || all(
    compare(value?.viewport?.width, target.width), compare(value?.viewport?.height, target.height));
  const timing = (target: { maxMs?: number; comparison?: 'lt' | 'lte' }) => target.maxMs === undefined ||
    (value?.actualMs === undefined ? undefined : meetsLimit(value.actualMs, target.maxMs, target.comparison));
  switch (check.kind) {
    case 'command': return compare(e.exitCode, check.exitCode ?? 0);
    case 'diff': return !check.operation || check.operation === 'change' || compare(e.operation, check.operation);
    case 'browser': case 'replay': {
      let validFrame: boolean | undefined = true;
      if (e.replay) {
        validFrame = value?.frame === undefined || value.frames === undefined || e.frameRatio === undefined
          ? undefined : Number.isSafeInteger(value.frames) && value.frames > 0 &&
            value.frame === Math.floor(value.frames * e.frameRatio);
      }
      const rate = !e.replay || check.fps === undefined || compare(value?.requestedFps,check.fps);
      return all(viewport(check), !check.selector || value?.visible, validFrame, rate);
    }
    case 'assertion': {
      const p = check.probe;
      switch (p.kind) {
        case 'json': return value?.jsonValid;
        case 'spatial':
          if (!value?.left || !value.right) return undefined;
          try { return boxRelation(value.left, value.right, p.relation); } catch { return false; }
        case 'api': {
          const first=all(compare(value?.status,p.status),timing(p),p.pointer===undefined||compare(value?.actual,p.expected));
          if(!p.next)return first;
          const rows=value?.responses;
          if(!rows)return undefined;
          if(rows.length!==p.next.length+1||rows[0].actualMs!==value.actualMs||
            rows[0].actual!==value.actual||rows[0].status!==value.status)return false;
          let stage=0;
          return all(first,...[p,...p.next].map((q,i)=>{
            if('restart' in q&&q.restart)stage++;
            const row=rows[i];
            return all(row.stage===stage,row.status===q.status,Number.isFinite(row.actualMs)&&row.actualMs>=0,
              q.pointer===undefined||compare(row.actual,q.expected),q.maxMs===undefined||meetsLimit(row.actualMs,q.maxMs,q.comparison));
          }));
        }
        case 'fullstack': {
          const round=value?.roundTrip,control=value?.negativeControl,checks=value?.assertions;
          if(!round||!control||!checks)return undefined;
          return all(viewport(p),value?.flowComplete,round.post===p.status,round.reload===200,
            round.sent,round.readBack,round.changedRead,control.kind==='wrongResult',control.detected,
            control.failedAt===7,checks.length===3,...[p.beforeText,p.text,p.text].map((expected,i)=>
              checks[i]?.step===[1,5,7][i]&&checks[i].expected===expected&&checks[i].actual===expected&&checks[i].passed));
        }
        case 'performance': return all(timing(p),p.samples!==undefined&&!value?.series?undefined:
          validSeries(p,value?.series,value?.actualMs));
        case 'data': return compare(value?.actual, p.expected);
        case 'viewport': case 'interaction': case 'desktop':
          return all(viewport(p), value?.visible, value?.match, !p.separateFrom || value?.separate,
            !(p.input || p.click) || value?.changed);
      }
    }
    default: return true;
  }
}

function demonstrates(check: VerificationCheck, e: Evidence, all: Evidence[], visual: boolean) {
  if (!successful(e) || measurement(check,e) !== true ||
      ('visualReview' in check && check.visualReview && !visual)) return false;
  switch (check.kind) {
    case 'command': return true;
    case 'diff': case 'document': return !e.truncated;
    case 'workflow': return !all.some(other => other.kind === 'command');
    case 'history':
      return !check.repair || !!(e.historyOf?.candidate && e.historyOf.revision &&
        e.historyOf.failedCommands.some(command => all.some(f => f.kind === 'command' && successful(f) && f.exitCode === 0 &&
          f.command === command && f.workspaceRevision !== e.historyOf!.revision && f.candidateId !== e.historyOf!.candidate)));
    case 'browser': return !!e.screenshot && !e.replay;
    case 'replay': return !!e.screenshot && [undefined, 0, 0.5, 0.95].every(ratio =>
      all.some(frame => matchesTarget(check, '', frame) && successful(frame) && frame.screenshot &&
        (frame.observation?.segmentIndex??0)===0 &&
        frame.frameRatio === ratio && Boolean(frame.replay) === (ratio !== undefined) && measurement(check,frame)));
    case 'assertion': return !e.truncated && (!('width' in check.probe) || !!e.screenshot);
  }
}

export function decideChecks(ac: AcceptanceCheck, evidence: Evidence[], refs: string[], visual = false) {
  const rows: NonNullable<AcceptanceCheck['checkResults']> = (ac.checks ?? []).map(check => {
    const observations = evidence.filter(e => matchesTarget(check, ac.id, e));
    const cited = observations.filter(e => refs.includes(e.id));
    const needsImage = 'visualReview' in check && !!check.visualReview && !visual;
    const blocked = observations.some(e => e.blocked) || (needsImage && observations.some(e=>e.screenshot));
    const failed = observations.some(e => !e.blocked && (!e.ok || measurement(check,e) === false));
    const passed = cited.some(e => demonstrates(check, e, evidence, visual));
    const status: NonNullable<AcceptanceCheck['status']> =
      failed ? 'failed' : blocked ? 'blocked' : passed ? 'passed' : 'unverified';
    const reason = status === 'passed' ? undefined : status === 'failed' ? '实测结果不符合要求'
      : status === 'blocked' ? needsImage ? '需要可看图的独立审查模型' : '权限或运行环境受限'
      : !observations.length ? '缺少对应目标的证据'
      : !cited.length ? '审查未引用对应证据'
      : observations.some(e=>e.truncated) ? '证据不完整' : '观测值不足';
    return { id: check.id, anyOf: check.anyOf, status, reason, evidence: observations.map(e => e.id) };
  });
  const satisfied = new Set(rows.filter(r => r.anyOf && r.status === 'passed').map(r => r.anyOf));
  for (const row of rows) {
    if (row.anyOf && satisfied.has(row.anyOf) && row.status !== 'passed') {
      row.status = 'notApplicable';
      row.reason = '同组替代检查已通过';
    }
  }
  return rows;
}

// Keep every observation in the audit trail. A proved alternative waives
// only records that have no other obligations. Extra tests remain binding.
export function applicableEvidence(evidence: Evidence[], criteria: AcceptanceCheck[], visual = false) {
  if (!criteria.some(c => c.checks?.some(k => k.anyOf))) return evidence;
  const refs = evidence.map(e => e.id);
  const waived = new Set(criteria.flatMap(c => decideChecks(c, evidence, refs, visual)
    .filter(row => row.status === 'notApplicable').map(row => row.id)));
  return evidence.filter(e => !e.checkIds?.length || !e.checkIds.every(id => waived.has(id)));
}

export function blockingFailures(evidence: Evidence[], criteria: AcceptanceCheck[], visual = false) {
  return applicableEvidence(evidence, criteria, visual).filter(e => !successful(e));
}

export function supportsCheck(ac: AcceptanceCheck, evidence: Evidence[], refs: string[], visual = false) {
  if (ac.checks) {
    const rows = decideChecks(ac, evidence, refs, visual);
    return !!rows.length && rows.every(r => r.status === 'passed' || r.status === 'notApplicable');
  }
  // Read-only compatibility for historical reports and pre-registered
  // evaluations. Live confirmations must have a versioned list of checks.
  return evidence.some(e => {
    if (!refs.includes(e.id) || !e.ok || e.blocked || e.truncated) return false;
    if (ac.requires === 'replay') return e.kind === 'browser' && !!e.screenshot && e.replay;
    if (ac.requires === 'browser') return e.kind === 'browser' && !!e.screenshot && visual;
    if (ac.requires === 'command') return e.kind === 'command' && e.exitCode === 0;
    if (e.kind === 'assertion') return (!ac.requires || ac.requires === e.kind) && e.criterion === ac.id && !!e.validator;
    if (ac.requires) return ac.requires === e.kind;
    return e.kind === 'diff' || e.kind === 'document' || (e.kind === 'command' && !e.digest && e.exitCode === undefined);
  });
}
