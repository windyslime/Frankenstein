import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clearPlaceholderPrices } from '../../src/data/legacyData';
import { freeModel } from './workBuddyFree';
import { isWorkBuddy, modelAllowed } from '../../src/services/workbuddy';
import { loadWorkBuddyModelIds } from '../../server/localWorkBuddy';
import type { FrankensteinDatabase } from '../../server/db';

export const flashId = 'deepseek:deepseek-flash';
export const teamIds = [flashId, 'workbuddy-gateway:minimax-m4', 'workbuddy-gateway:glm-5.4'];

// Opening the normal application database also migrates tasks and marks
// abandoned runs. A benchmark must never do this to a running workbench.
export function readBenchmarkConfig(
  dataDir = process.env.FRANKENSTEIN_DATA_DIR || path.join(os.homedir(), '.frankenstein'),
  profile: 'default' | 'workbuddy-free-only' = 'default',
) {
  const db = new DatabaseSync(path.join(dataDir, 'frankenstein.db'), { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT key,value_json FROM kv_store WHERE key IN ('models','providers','rig_slots','policy_rules')",
      )
      .all();
    const get = <T>(key: string): T => {
      const value = rows.find((row) => row.key === key)?.value_json;
      if (typeof value !== 'string') throw Error('Missing configuration ' + key);
      return JSON.parse(value);
    };
    const allowed = loadWorkBuddyModelIds();
    const catalog = get<ReturnType<FrankensteinDatabase['getProviders']>>('providers').map<
      ReturnType<FrankensteinDatabase['getProviders']>[number]
    >(
      ({ allowedModelIds: _, ...p }) => (allowed && isWorkBuddy(p) ? { ...p, allowedModelIds: allowed } : p),
    );
    const selected = profile === 'workbuddy-free-only' ? [freeModel] : teamIds;
    const models = get<ReturnType<FrankensteinDatabase['getModels']>>('models')
      .filter(
        (m) =>
          selected.includes(m.id) &&
          m.id === m.providerId + ':' + m.modelId &&
          modelAllowed(
            catalog.find((p) => p.id === m.providerId),
            m.modelId,
          ),
      )
      .map(clearPlaceholderPrices);
    return {
      dataDir,
      models,
      providers: catalog.filter((p) => models.some((m) => m.providerId === p.id)),
      slots: get<ReturnType<FrankensteinDatabase['getRigSlots']>>('rig_slots'),
      rules: get<ReturnType<FrankensteinDatabase['getPolicyRules']>>('policy_rules'),
    };
  } finally {
    db.close();
  }
}
