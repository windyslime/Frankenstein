import { fingerprint, sha256 } from '../evaluation/integrity';
export { sha256 };
import fs from 'node:fs';
import path from 'node:path';
import { DATASET_PATH, type SweVerifiedInstance } from './docker';

export const SAMPLER_SEED = 'swe-verified-2026-v1';
export const CALIBRATION_INDEX = 499;
export const MANIFEST_DIR = path.resolve('.swe-verified/manifests');

export interface ShardManifestEntry {
  instance_id: string;
  repo: string;
  version: string;
  base_commit: string;
  difficulty?: string;
}

export interface ShardManifest {
  shard: 'shard-a' | 'holdout-shard-b';
  seed: string;
  createdAt: string;
  datasetSha256: string;
  excludedControlId: string;
  count: number;
  repoQuotas: Record<string, number>;
  entries: ShardManifestEntry[];
  manifestSha256: string;
}

export function validateManifest(stored: ShardManifest, expected: ShardManifest) {
  const { createdAt, manifestSha256, ...body } = stored;
  const { createdAt: _date, manifestSha256: _hash, ...baseline } = expected;
  // Earlier manifests only hashed ordered IDs. Accept one strictly when
  // every field also matches a fresh stratification of the registered dataset.
  const legacy = sha256(JSON.stringify(expected.entries.map(e => e.instance_id)));
  if (!Number.isFinite(Date.parse(createdAt)) || fingerprint(baseline) !== fingerprint(body) ||
      (manifestSha256 !== legacy && manifestSha256 !== fingerprint({ ...body, createdAt })))
    throw new Error('预登记清单或数据集已变更，拒绝重抽样');
  return stored;
}

const REPO_QUOTAS: [string, string[], number][] = [
  ['django/django', ['django/django'], 10],
  ['sympy/sympy', ['sympy/sympy'], 3],
  ['sphinx-doc/sphinx', ['sphinx-doc/sphinx'], 2],
  ['matplotlib/matplotlib', ['matplotlib/matplotlib'], 2],
  ['scikit-learn/scikit-learn', ['scikit-learn/scikit-learn'], 2],
  ['astropy/astropy', ['astropy/astropy'], 1],
  ['pydata/xarray', ['pydata/xarray'], 1],
  ['pytest-dev/pytest', ['pytest-dev/pytest'], 1],
  ['pylint-dev/pylint', ['pylint-dev/pylint'], 1],
  ['psf/requests', ['psf/requests'], 1],
  ['mwaskom/seaborn+pallets/flask', ['mwaskom/seaborn', 'pallets/flask'], 1],
];

export function loadDataset(): { rows: SweVerifiedInstance[]; datasetSha256: string } {
  const raw = fs.readFileSync(DATASET_PATH, 'utf8');
  return {
    rows: JSON.parse(raw) as SweVerifiedInstance[],
    datasetSha256: sha256(raw),
  };
}

export function buildStratifiedManifests(): {
  shardA: ShardManifest;
  holdoutB: ShardManifest;
} {
  const { rows, datasetSha256 } = loadDataset();
  if (rows.length !== 500) {
    throw new Error(`Expected 500 SWE-bench Verified instances, found ${rows.length}`);
  }
  if (new Set(rows.map(row => row.instance_id)).size !== rows.length ||
      rows.some(r => !/^[\w.-]+__[\w.-]+$/.test(r.instance_id) || !/^[a-f0-9]{40}$/.test(r.base_commit)))
    throw new Error('数据集包含重复或无效的实例');
  const control = rows[CALIBRATION_INDEX];
  const eligible = rows.filter((_, idx) => idx !== CALIBRATION_INDEX);

  const shardAEntries: ShardManifestEntry[] = [];
  const holdoutBEntries: ShardManifestEntry[] = [];
  const repoQuotas: Record<string, number> = {};

  for (const [label, repos, quota] of REPO_QUOTAS) {
    repoQuotas[label] = quota;
    const pool = eligible
      .filter((r) => repos.includes(r.repo))
      .sort((a, b) =>
        sha256(`${SAMPLER_SEED}:${a.instance_id}`).localeCompare(
          sha256(`${SAMPLER_SEED}:${b.instance_id}`),
        ),
      );
    if (pool.length < quota * 2) {
      throw new Error(`Repo group ${label} has only ${pool.length} rows, need ${quota * 2}`);
    }
    const toEntry = (r: SweVerifiedInstance): ShardManifestEntry => ({
      instance_id: r.instance_id,
      repo: r.repo,
      version: r.version,
      base_commit: r.base_commit,
      difficulty: r.difficulty,
    });
    shardAEntries.push(...pool.slice(0, quota).map(toEntry));
    holdoutBEntries.push(...pool.slice(quota, quota * 2).map(toEntry));
  }

  // Assert strict disjointness
  const setA = new Set(shardAEntries.map((e) => e.instance_id));
  const setB = new Set(holdoutBEntries.map((e) => e.instance_id));
  if (setA.size !== 25 || setB.size !== 25) {
    throw new Error(`Invalid shard sizes: A=${setA.size}, B=${setB.size}`);
  }
  for (const id of setA) {
    if (setB.has(id) || id === control.instance_id) {
      throw new Error(`Overlap detected on ${id}`);
    }
  }
  if (setB.has(control.instance_id)) {
    throw new Error(`Control overlap detected on ${control.instance_id}`);
  }

  const now = new Date().toISOString();
  const makeManifest = (
    shard: 'shard-a' | 'holdout-shard-b',
    entries: ShardManifestEntry[],
  ): ShardManifest => {
    const core = {
      shard,
      seed: SAMPLER_SEED,
      createdAt: now,
      datasetSha256,
      excludedControlId: control.instance_id,
      count: entries.length,
      repoQuotas,
      entries,
    };
    return {
      ...core,
      manifestSha256: fingerprint(core),
    };
  };

  return {
    shardA: makeManifest('shard-a', shardAEntries),
    holdoutB: makeManifest('holdout-shard-b', holdoutBEntries),
  };
}

export function ensurePreRegisteredManifests(): {
  shardA: ShardManifest;
  holdoutB: ShardManifest;
  created: boolean;
} {
  fs.mkdirSync(MANIFEST_DIR, { recursive: true });
  const pathA = path.join(MANIFEST_DIR, 'shard-a.json');
  const pathB = path.join(MANIFEST_DIR, 'holdout-shard-b.json');
  const { shardA, holdoutB } = buildStratifiedManifests();
  if (fs.existsSync(pathA) !== fs.existsSync(pathB)) throw new Error('预登记清单缺失，请从原始备份恢复');
  if (fs.existsSync(pathA) && fs.existsSync(pathB)) {
    return {
      shardA: validateManifest(JSON.parse(fs.readFileSync(pathA, 'utf8')), shardA),
      holdoutB: validateManifest(JSON.parse(fs.readFileSync(pathB, 'utf8')), holdoutB),
      created: false,
    };
  }
  fs.writeFileSync(pathA, JSON.stringify(shardA, null, 2) + '\n', { flag: 'wx' });
  fs.writeFileSync(pathB, JSON.stringify(holdoutB, null, 2) + '\n', { flag: 'wx' });
  return { shardA, holdoutB, created: true };
}

/**
 * Orders a fixed shard's entries by (repo, version, instance_id) purely for execution
 * efficiency (maximizing Docker base/conda layer hits). Never alters shard membership.
 */
export function orderEntriesForLayerLocality(
  entries: ShardManifestEntry[],
): ShardManifestEntry[] {
  return [...entries].sort(
    (a, b) =>
      a.repo.localeCompare(b.repo) ||
      a.version.localeCompare(b.version) ||
      a.instance_id.localeCompare(b.instance_id),
  );
}
