
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectStrategy, StrategyOptions } from '../src/types/runtime';
import type { ModelConfig } from '../src/types/domain';
import { projectKey } from './knowledge';
import { modelVersion } from './learning';
import { digest } from './runStore';

const hashPattern = /^[a-f0-9]{64}$/;
export function parseStrategy(value: StrategyOptions, versions: string[]): StrategyOptions {
  const invalid = () => { throw new Error('策略参数越界或模型版本未登记'); };
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).length ||
    Object.keys(value).some(k => !['strategy','workers','maxWaves','contextItems','recall','review','preferred'].includes(k)) ||
    (value.strategy !== undefined && !['sequential','parallel','elimination'].includes(value.strategy)) ||
    (value.workers !== undefined && ![1,2].includes(value.workers)) ||
    (value.maxWaves !== undefined && ![1,2,3,4].includes(value.maxWaves)) ||
    (value.contextItems !== undefined && (!Number.isInteger(value.contextItems) || value.contextItems < 4 || value.contextItems > 64)) ||
    (value.recall !== undefined && !['normal','preferences','off'].includes(value.recall)) ||
    (value.review !== undefined && !['adaptive','always'].includes(value.review))) invalid();
  if (value.preferred !== undefined) {
    const p = value.preferred;
    if (!p || typeof p !== 'object' || Array.isArray(p) || !Object.keys(p).length ||
      Object.entries(p).some(([slot,id]) => !['right_arm','left_arm','torso'].includes(slot) || !versions.includes(id)) ||
      new Set(Object.values(p)).size !== Object.keys(p).length) invalid();
  }
  return structuredClone(value);
}

// Only the offline promotion command can install a reviewed release. The
// runtime reads a typed snapshot once per requirement, never executable code.
export interface Release extends ProjectStrategy {
  discovery: string;
  holdout: string;
  regression: string;
  source: string;
}

export function releaseVersion(value: Omit<Release,'version'>) {
  return digest([value.settings,value.models,value.discovery,value.holdout,value.regression,value.source]);
}

export type StrategyChangeKind = 'install' | 'apply' | 'rollback' | 'disable';

export class StrategyStore {
  constructor(private sql: DatabaseSync) {
    sql.exec('CREATE TABLE IF NOT EXISTS strategy_history (seq INTEGER PRIMARY KEY, project TEXT NOT NULL, version TEXT, body TEXT, created TEXT NOT NULL)');
    // The history table is the rollback ledger; this separate append-only
    // table records which change was approved, from which prior version and
    // whether it was an install, upgrade, rollback or disable.
    sql.exec('CREATE TABLE IF NOT EXISTS strategy_audit (seq INTEGER PRIMARY KEY, project TEXT NOT NULL, action TEXT NOT NULL, prior TEXT, approved TEXT NOT NULL, version TEXT, created TEXT NOT NULL)');
  }

  current(project: string): Release | undefined {
    const row = this.sql.prepare('SELECT version,body FROM strategy_history WHERE project=? ORDER BY seq DESC LIMIT 1')
      .get(projectKey(project));
    if (!row?.version || !row.body) return;
    const value = JSON.parse(String(row.body)) as Release;
    if (value.version !== row.version || releaseVersion(value) !== value.version) throw new Error('本项目的发布记录不完整');
    return value;
  }

  select(project: string, models: ModelConfig[]): ProjectStrategy | undefined {
    const s = this.current(project);
    if (!s || !s.models.every(v => models.some(m => modelVersion(m) === v))) return;
    return { version: s.version, settings: parseStrategy(s.settings,s.models), models: s.models };
  }

  history(project: string) {
    return this.sql.prepare('SELECT seq,version,created FROM strategy_history WHERE project=? ORDER BY seq DESC').all(projectKey(project));
  }

  audit(project: string) {
    return this.sql.prepare('SELECT seq,action,prior,approved,version,created FROM strategy_audit WHERE project=? ORDER BY seq DESC').all(projectKey(project));
  }

  change(project: string, prior: string | null, approved: string, action: Release | string | null) {
    const key = projectKey(project);
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      if ((this.current(project)?.version ?? null) !== prior) throw new Error('项目策略已变化，请重新核对');
      let release: Release | null;
      let kind: StrategyChangeKind;
      const before = prior ?? 'disabled';
      if (typeof action === 'string') {
        const row = this.sql.prepare('SELECT body FROM strategy_history WHERE project=? AND version=? LIMIT 1').get(key,action);
        if (!row?.body) throw new Error('没有可回滚的历史版本');
        release = JSON.parse(String(row.body));
        kind = 'rollback';
      } else {
        release = action;
        kind = action === null ? 'disable' : prior === null ? 'install' : 'apply';
      }
      if (approved !== (release?.version ?? 'disabled') || approved === before) throw new Error('没有核准目标版本或重复发布');
      if (release) {
        const {models,settings,discovery,holdout,regression,source} = release;
        if (!release || typeof release !== 'object' || Array.isArray(release) ||
            Object.keys(release).some(k => !['version','settings','models','discovery','holdout','regression','source'].includes(k)) ||
            !Array.isArray(models) || !models.length || release.version !== releaseVersion(release) || discovery === holdout ||
            ![discovery,holdout,regression,source].every(v => hashPattern.test(v))) throw new Error('发布依据不完整');
        parseStrategy(settings,models);
      }
      const created = new Date().toISOString();
      this.sql.prepare('INSERT INTO strategy_history(project,version,body,created) VALUES(?,?,?,?)')
        .run(key,release?.version ?? null,release ? JSON.stringify(release) : null,created);
      this.sql.prepare('INSERT INTO strategy_audit(project,action,prior,approved,version,created) VALUES(?,?,?,?,?,?)')
        .run(key,kind,prior,approved,release?.version ?? null,created);
      this.sql.exec('COMMIT');
    } catch (e) { this.sql.exec('ROLLBACK'); throw e; }
  }
}
