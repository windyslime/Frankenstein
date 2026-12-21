import type { CommandExecutionResult } from '../../server/policy';
import type { ProjectObjective } from '../../server/projectVerifier';

/** Protocol for pinned, host-supplied supervisors only. The supervisor must
 * capture all child output itself. On success it sends exactly one report.
 * No parsing of project logs, build stdout or agent text as measurements. */
export function verifiedReport(result: CommandExecutionResult, goal: ProjectObjective): CommandExecutionResult {
  const { measurement: _ignored, ...raw } = result;
  if (raw.exitCode !== 0) return raw;
  let report: unknown;
  if (raw.lines.length === 1) {
    try {
      report = JSON.parse(raw.lines[0]);
    } catch {
      /* no valid report */
    }
  }
  if (report && typeof report === 'object' && !Array.isArray(report)) {
    const row = report as Record<string, unknown>;
    if (
      Object.keys(row).length === 5 &&
      row.version === 1 &&
      row.id === goal.id &&
      row.samples === goal.samples &&
      typeof row.value === 'number' &&
      Number.isFinite(row.value) &&
      typeof row.feedback === 'string'
    ) {
      return {
        ...raw,
        lines: row.feedback.split('\n'),
        measurement: { ...goal, value: row.value, feedback: row.feedback },
      };
    }
  }
  return { ...raw, exitCode: 126, lines: ['固定检查没有返回唯一且完整的度量报告'] };
}

/** New projects keep every input byte. A maintenance trial may instead
 * pre-register existing, editable files. For a mixed trial both lists are
 * exhaustive and mandatory. The registration is never shown to the agent. */
export function submissionDelta(
  base: Record<string, string>,
  submission: Record<string, string>,
  editOnly?: string[],
  requiredCreations?: string[],
) {
  if (
    editOnly !== undefined &&
    (!Array.isArray(editOnly) ||
      !editOnly.length ||
      new Set(editOnly).size !== editOnly.length ||
      editOnly.some((f) => typeof f !== 'string' || !Object.hasOwn(base, f)))
  )
    throw Error('Invalid editable inputs');
  const changed = Object.keys(submission).filter((f) => base[f] !== submission[f]);
  const altered = Object.keys(base).filter((f) => base[f] !== submission[f]);
  if (requiredCreations !== undefined) {
    const seen = new Set(Object.keys(base).map((f) => f.normalize('NFC').toLowerCase()));
    if (!editOnly || !Array.isArray(requiredCreations) || !requiredCreations.length)
      throw Error('Invalid required creations');
    for (const f of requiredCreations) {
      if (typeof f !== 'string' || f.includes('\\') || f.split('/').some((x) => !x || x === '.' || x === '..'))
        throw Error('Invalid required path');
      const key = f.normalize('NFC').toLowerCase();
      if (seen.has(key)) throw Error('Duplicate registered path');
      seen.add(key);
    }
    const expected = [...editOnly, ...requiredCreations];
    const valid = changed.length === expected.length &&
      expected.every((f) => Object.hasOwn(submission, f) && changed.includes(f)) &&
      altered.every((f) => Object.hasOwn(submission, f));
    return { valid, changed, altered };
  }
  const valid =
    changed.length > 0 &&
    (editOnly
      ? changed.every((f) => editOnly.includes(f)) && altered.every((f) => Object.hasOwn(submission, f))
      : altered.length === 0);
  return { valid, changed, altered };
}
