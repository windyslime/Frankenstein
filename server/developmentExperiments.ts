import type { Evidence } from '../src/types/domain';

interface Excerpt {
  path: string;
  before: string[];
  after: string[];
  omitted: boolean;
}
interface Observation {
  revision: string;
  value: number;
  edits?: Excerpt[];
  omittedFiles?: number;
}

// Inspect only the same complete, authorized receipts used in review. These
// short text samples help locate a change. They aren't patches or evidence
// of causality, and never enter the blind verdict.
function excerpt(path: string, previous: string, current: string): Excerpt {
  const left = previous.split('\n'),
    right = current.split('\n');
  let start = 0,
    end = 0;
  const n = Math.min(left.length, right.length);
  while (start < n && left[start] === right[start]) start++;
  while (end < n - start && left[left.length - end - 1] === right[right.length - end - 1]) end++;
  let omitted = false;
  const sample = (lines: string[]) => {
    if (lines.length - end - start > 4) omitted = true;
    return lines.slice(start, Math.min(lines.length - end, start + 4)).map((line) => {
      if (line.length > 144) omitted = true;
      return line.slice(0, 144).replace(/[\uD800-\uDBFF]$/, '');
    });
  };
  const before = sample(left),
    after = sample(right);
  return { path, before, after, omitted };
}

/** Reconstruct on every resume from the ordered verification receipts. A
 * missing check breaks adjacency. A different objective starts a new series.
 * No model report, benchmark judge or prior run can contribute observations. */
export function measuredDevelopment(files: string[]) {
  let prior = new Map<string, string>();
  const observations: Observation[] = [];
  let identity = '';
  return (revision: string, evidence: Evidence[], changed: string[], failed = false) => {
    const readings = evidence.filter(
      (e) => e.kind === 'command' && e.ok && !e.blocked && e.exitCode === 0 && e.measurement,
    );
    const sample = readings.length === 1 ? readings[0] : undefined;
    const metric = sample?.measurement;
    if (failed || !metric || !Number.isFinite(metric.value) || !sample?.command) {
      prior.clear();
      return;
    }
    const { id, label, samples, direction, value } = metric;
    const objective = { command: sample.command, id, label, samples, direction };
    const key = JSON.stringify(objective);
    if (identity !== key) {
      prior.clear();
      observations.length = 0;
      identity = key;
    }
    const present = new Map<string, string>();
    for (const e of evidence) {
      if (
        e.kind === 'diff' &&
        e.ok &&
        !e.inputSnapshot &&
        !e.blocked &&
        !e.truncated &&
        e.target &&
        files.includes(e.target)
      )
        present.set(e.target, e.log);
    }
    if (!observations.some((o) => o.revision === revision)) {
      const edited = changed.filter((f) => prior.has(f) && present.has(f) && prior.get(f) !== present.get(f));
      const edits = edited.slice(0, 2).map((f) => excerpt(f, prior.get(f)!, present.get(f)!));
      observations.push({
        revision,
        value,
        ...(edits.length ? { edits } : {}),
        ...(changed.length > edits.length ? { omittedFiles: changed.length - edits.length } : {}),
      });
    }
    prior = present;
    return { objective, observations: observations.slice() };
  };
}
