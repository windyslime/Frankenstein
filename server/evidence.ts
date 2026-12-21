import { checkPackage } from './deliveryPackage';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { AcceptanceCheck, CandidateReport, Evidence } from '../src/types/domain';
import type { EvidenceBinding } from '../src/types/runtime';
import { blockingFailures, decideChecks, supportsCheck } from './proof';

/** Keep every frame and its citation order. Allow for base64 expansion and
 * the source tree in the same request. Old PNG-only receipts still replay. */
export function reviewImages(evidence:Evidence[], binaryBudget=24*1024*1024) {
  type Frame = { screenshot:string; reviewPreview?:true; image?:{width:number;height:number} };
  const frames=evidence.flatMap((e):Frame[]=>[
    ...(e.moments??[]),
    ...(e.screenshot?[{screenshot:e.screenshot,reviewPreview:e.reviewPreview,image:e.observation?.image}]:[]),
  ]);
  const total=frames.reduce((size,e)=>size+fs.statSync(e.screenshot).size,0);
  return frames.map(e=>{
    const image=e.image;
    const large=image&&Math.max(image.width,image.height)>4096;
    const compact=e.reviewPreview&&(total>binaryBudget||large);
    const bytes=fs.readFileSync(e.screenshot+(compact?'.review.jpg':''));
    return (compact?'data:image/jpeg;base64,':'data:image/png;base64,')+bytes.toString('base64');
  });
}

function fingerprint(e: Evidence) {
  const { digest: _digest, ...fields } = e;
  const hash = createHash('sha256').update(JSON.stringify(fields));
  if (e.screenshot) hash.update(fs.readFileSync(e.screenshot));
  if (e.screenshot&&e.reviewPreview) hash.update(fs.readFileSync(e.screenshot+'.review.jpg'));
  for(const frame of e.moments??[]){
    const include=(file:string)=>hash.update(createHash('sha256').update(fs.readFileSync(file)).digest());
    include(frame.screenshot);
    if(frame.reviewPreview)include(frame.screenshot+'.review.jpg');
  }
  return hash.digest('hex');
}

export function checkEvidence(evidence: Evidence[], binding: EvidenceBinding) {
  return evidence.every(e => e.candidateId === binding.candidateId && e.verifiedAt === binding.verifiedAt &&
    e.requirementVersion === binding.requirementVersion && e.workspaceRevision === binding.workspaceRevision &&
    e.digest === fingerprint(e));
}

export function bindEvidence(evidence: Evidence[], binding: EvidenceBinding) {
  const seen = new Set<string>();
  return evidence.map(e => {
    if (!e.id || seen.has(e.id)) throw new Error('证据编号重复或为空');
    seen.add(e.id);
    if (e.candidateId && (e.candidateId !== binding.candidateId ||
        e.requirementVersion !== binding.requirementVersion ||
        e.workspaceRevision !== binding.workspaceRevision)) throw new Error('不能继承其他版本的证据');
    const record = { ...e, ...binding };
    return { ...record, digest: fingerprint(record) };
  });
}

// Recheck the persisted per-target decisions even for a rejected submission.
// A reviewer may disagree with measurements but cannot replace their values.
export function recordedChecksMatch(report: CandidateReport, criteria: AcceptanceCheck[], requirePass = false) {
  if (!criteria.length || criteria.length !== report.checks.length) return false;
  return criteria.every(ac => {
    const check = report.checks.find(c => c.id === ac.id);
    if (!check || check.candidateId !== report.id || check.workspaceRevision !== report.workspaceRevision ||
        check.requirementVersion !== report.requirementVersion || check.verifiedAt !== report.verifiedAt) return false;
    const refs = check.evidence ?? [];
    if (!refs.every(id => report.evidence.some(e => e.id === id))) return false;
    if (requirePass && (!check.met || check.status !== 'passed' || !refs.length)) return false;
    if (!ac.checks) return requirePass && check.text === ac.text &&
      supportsCheck(ac,report.evidence,refs,report.visualReview);
    const actual = decideChecks(ac, report.evidence, refs, report.visualReview);
    const saved = check.checkResults;
    return !!actual.length && saved?.length === actual.length && actual.every((row, index) => {
      const prior = saved[index];
      return (!requirePass || row.status === 'passed' || row.status === 'notApplicable') &&
        row.id === prior?.id && row.status === prior.status && row.anyOf === prior.anyOf &&
        row.evidence.length === prior.evidence?.length && row.evidence.every((id, i) => id === prior.evidence[i]);
    });
  });
}

export function qualifies(report: CandidateReport, criteria: AcceptanceCheck[], version: number) {
  if (!report.passed || !report.workspaceRevision || !report.verifiedAt || report.blockers.length ||
      report.requirementVersion !== version ||
      !report.evidence.length || new Set(report.evidence.map(e => e.id)).size !== report.evidence.length) return false;
  const bound = (r: Partial<EvidenceBinding>) => r.candidateId === report.id && r.requirementVersion === version &&
    r.workspaceRevision === report.workspaceRevision && r.verifiedAt === report.verifiedAt;
  try {
    const packageRows=report.evidence.filter(e=>e.package);
    if(packageRows.length&&(packageRows.length!==1||!checkPackage(packageRows[0],report.workspaceRevision)||
        !packageRows[0].package?.observations.every(id=>report.evidence.some(e=>e.id===id&&
          ['command','browser','assertion'].includes(e.kind)))))return false;
    return !report.evidence.some(e => !bound(e) || e.digest !== fingerprint(e)) &&
      !blockingFailures(report.evidence, criteria, report.visualReview).length &&
      recordedChecksMatch(report, criteria, true);
  } catch { return false; }
}
