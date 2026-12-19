import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { AcceptanceCheck, CandidateReport, Evidence } from '../src/types/domain';
import type { EvidenceBinding } from '../src/types/runtime';
import { supportsCheck } from './delivery';

function fingerprint(e: Evidence) {
  const { digest: _digest, ...fields } = e;
  const hash = createHash('sha256').update(JSON.stringify(fields));
  if (e.screenshot) hash.update(fs.readFileSync(e.screenshot));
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

export function qualifies(report: CandidateReport, criteria: AcceptanceCheck[], version: number) {
  if (!report.passed || !report.workspaceRevision || !report.verifiedAt || report.blockers.length ||
      report.requirementVersion !== version || !criteria.length || report.checks.length !== criteria.length ||
      !report.evidence.length || new Set(report.evidence.map(e => e.id)).size !== report.evidence.length) return false;
  const bound = (r: Partial<EvidenceBinding>) => r.candidateId === report.id && r.requirementVersion === version &&
    r.workspaceRevision === report.workspaceRevision && r.verifiedAt === report.verifiedAt;
  try {
    if (report.evidence.some(e => !e.ok || e.blocked || !bound(e) || e.digest !== fingerprint(e) ||
        (e.kind === 'command' && e.exitCode !== 0))) return false;
  } catch { return false; }
  return criteria.every(ac => {
    const check = report.checks.find(c => c.id === ac.id);
    const refs = check?.evidence;
    if (!check || check.text !== ac.text || !check.met || check.status !== 'passed' || !bound(check) ||
        !refs?.length || !refs.every(id => report.evidence.some(e => e.id === id))) return false;
    return supportsCheck(ac,report.evidence,refs,report.visualReview);
  });
}
