import { checkEvidence } from '../../server/evidence';
import type { TestPlan } from '../../server/verification';
import type { CandidateReport } from '../../src/types/domain';
import { publicPrompt, type SuiteCase } from './cases';

// Only syntax and rendering visible from the task itself. No oracle
// arguments, expected values, hidden test files or selectors enter a run.
export function publicTests(c: SuiteCase): TestPlan {
  const targets = [...new Set(c.criteria.filter(q => !['read','unchanged'].includes(q.kind)).map(q => q.file))];
  const prompt = publicPrompt(c);
  const mentioned = targets.filter(name => prompt.includes(name));
  return {
    commands: mentioned.filter(n => /^[\w][\w./-]*\.mjs$/.test(n)).map(n => 'node --check ' + n),
    parseJson: mentioned.filter(n => n.endsWith('.json')),
    browser: mentioned.includes('index.html'), replay: false, noCommands: false,
  };
}

export function hasPublicTests(plan: TestPlan) {
  return !!(plan.commands.length && !plan.noCommands || plan.parseJson?.length || plan.browser && !plan.noBrowser);
}

// A negative test (e.g. syntax error) is an observation. An unavailable
// runner, missing JSON input or a refused tool never counts as a measurement.
export function performedChecks(report: Pick<CandidateReport,
  'id' | 'workspaceRevision' | 'requirementVersion' | 'verifiedAt' | 'evidence'>, plan: TestPlan) {
  const { id, workspaceRevision, requirementVersion, verifiedAt, evidence } = report;
  if (!workspaceRevision || !requirementVersion || !verifiedAt || !hasPublicTests(plan) ||
      !checkEvidence(evidence, { candidateId:id, workspaceRevision, requirementVersion, verifiedAt })) return false;
  const available = evidence.filter(e => !e.blocked);
  return plan.commands.every(command => available.some(e => e.kind === 'command' && e.label === command &&
    Number.isSafeInteger(e.exitCode) && e.exitCode! >= 0 && e.exitCode! < 124)) &&
    (plan.parseJson ?? []).every(file => available.some(e =>
      e.kind === 'diff' && e.label === file + ' JSON' && e.jsonAttempted)) &&
    (!plan.browser || available.some(e => e.kind === 'browser' && !e.replay && !!e.screenshot));
}
