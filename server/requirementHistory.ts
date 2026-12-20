import { isDeepStrictEqual } from 'node:util';
import { describeConstraints, describeRouting, describeTarget } from '../src/services/verificationLabels';
import type { FrozenRequirement, RequirementChange, RequirementHistory } from '../src/types/runtime';
import { digest } from './runStore';

const normalized = (value: string) => value.trim().replace(/\s+/g, ' ');

function listDelta(from: string[], to: string[]) {
  const before = new Map(from.map(value => [normalized(value), value.trim()]));
  const after = new Map(to.map(value => [normalized(value), value.trim()]));
  return {
    added: [...after].filter(([key]) => !before.has(key)).map(([, value]) => value),
    removed: [...before].filter(([key]) => !after.has(key)).map(([, value]) => value),
  };
}

/**
 * A requirement is frozen with a digest of the exact user-confirmed snapshot.
 * Recompute it when reading history so an edited SQLite payload is reported
 * instead of silently becoming the new source of truth.
 */
export function requirementIntegrityOk(requirement: FrozenRequirement): boolean {
  try {
    const { digest: recorded, ...snapshot } = requirement;
    return typeof recorded === 'string' && recorded === digest(snapshot);
  } catch {
    return false;
  }
}

/**
 * Compare two irreversible requirement snapshots. Acceptance criteria are
 * matched by their normalized text (ids are regenerated per proposal); a
 * changed proof requirement is kept as a modification of that criterion.
 */
export function diffRequirements(from: FrozenRequirement, to: FrozenRequirement): RequirementChange {
  const fromCriteria = new Map(from.acceptance.map(c => [normalized(c.text), c]));
  const toCriteria = new Map(to.acceptance.map(c => [normalized(c.text), c]));
  const addedCriteria = [...toCriteria].filter(([key]) => !fromCriteria.has(key)).map(([, c]) => c.text.trim());
  const removedCriteria = [...fromCriteria].filter(([key]) => !toCriteria.has(key)).map(([, c]) => c.text.trim());
  const changedCriteria = [...toCriteria].flatMap(([key, current]) => {
    const previous = fromCriteria.get(key);
    if (!previous) return [];
    const before = (previous.checks ?? []).map(({id:_,...check}) => check);
    const after = (current.checks ?? []).map(({id:_,...check}) => check);
    if (previous.requires === current.requires && before.length === after.length &&
        before.every(a => after.some(b => isDeepStrictEqual(a,b)))) return [];
    const target = (row: typeof current) => row.checks?.map(describeTarget).join(' + ') || row.requires;
    return [{
      text: current.text.trim(),
      before:target(previous), after:target(current),
    }];
  });

  const limits = (r: FrozenRequirement) => [...r.intent.constraints, ...(r.constraints ? [describeConstraints(r.constraints)] : [])];
  const choices = (r: FrozenRequirement) => [...r.intent.preferences, ...describeRouting(r.routing ?? {}),
    ...(r.remember ?? []).map(text=>'保存项目偏好　'+text)];
  const constraints = listDelta(limits(from), limits(to));
  const methods = listDelta(from.intent.how, to.intent.how);
  const preferences = listDelta(choices(from), choices(to));
  const requestChanged = normalized(from.request) !== normalized(to.request);
  const goalChanged = normalized(from.intent.what) !== normalized(to.intent.what);
  const whyChanged = normalized(from.intent.why) !== normalized(to.intent.why);
  const workspaceRevisionChanged = from.workspaceRevision !== to.workspaceRevision;
  const material = requestChanged || goalChanged || whyChanged ||
    addedCriteria.length > 0 || removedCriteria.length > 0 || changedCriteria.length > 0 ||
    constraints.added.length > 0 || constraints.removed.length > 0 ||
    methods.added.length > 0 || methods.removed.length > 0 ||
    preferences.added.length > 0 || preferences.removed.length > 0;

  return {
    fromVersion: from.version,
    toVersion: to.version,
    material,
    requestChanged,
    goalChanged,
    whyChanged,
    workspaceRevisionChanged,
    addedCriteria,
    removedCriteria,
    changedCriteria,
    addedConstraints: constraints.added,
    removedConstraints: constraints.removed,
    addedMethods: methods.added,
    removedMethods: methods.removed,
    addedPreferences: preferences.added,
    removedPreferences: preferences.removed,
  };
}

export function buildRequirementHistory(
  requirements: readonly FrozenRequirement[],
  currentVersion: number | null,
): RequirementHistory {
  const sorted = [...requirements].sort((a, b) => a.version - b.version);
  return {
    currentVersion: currentVersion ?? sorted.at(-1)?.version ?? null,
    versions: sorted.map((requirement, index) => ({
      requirement,
      integrityOk: requirementIntegrityOk(requirement),
      changeFromPrevious: index > 0 ? diffRequirements(sorted[index - 1], requirement) : null,
    })),
  };
}
