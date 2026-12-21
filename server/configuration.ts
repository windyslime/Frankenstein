import type { TaskRecord } from '../src/types/domain';
import { isChatModel } from '../src/data/availableModels';
import type { FrankensteinDatabase } from './db';
import { digest } from './runStore';

type Rig = ReturnType<FrankensteinDatabase['getRigSlots']>;

export function roleBindings(slots: Rig) {
  return Object.entries(slots).map(([key,s])=>[key,s.modelId,s.locked,s.backupModelId]).sort();
}

function catalog(db: FrankensteinDatabase) {
  return [
    db.getProviders().map(p=>[p.id,p.protocol,p.baseUrl,...(p.gateway ? [p.gateway] : [])]).sort(),
    db.getModels().filter(isChatModel).map(m=>[m.id,m.modelId,m.providerId,m.version,m.capabilities,
      m.maxContextTokens,m.effectiveContextTokens,m.maxConcurrency,m.inputPricePer1M,m.outputPricePer1M,m.cachedInputPricePer1M,
      ...(m.maxOutputTokens === undefined ? [] : [m.maxOutputTokens]),
      ...(m.defaultContextTokens===undefined?[]:[{defaultContextTokens:m.defaultContextTokens}])]).sort(),
  ];
}

// The workbench echoes this receipt at send time. No telemetry or secret
// value is part of the comparison, and a stale receipt cannot start a run.
export function admissionVersion(db: FrankensteinDatabase) {
  const settings = db.getSettings();
  return digest([settings.mode, settings.activePermissionTier, db.getPolicyRules(),
    roleBindings(db.getRigSlots()), ...catalog(db)]);
}

export function configuration(db: FrankensteinDatabase, task: TaskRecord, slots: Rig | undefined,
  profile: import('../src/types/runtime').ProjectStrategy | undefined) {
  return digest([task.runtime?.policyOverride ?? db.getSettings().activePermissionTier, db.getPolicyRules(),...catalog(db),
    Object.values(slots ?? db.getRigSlots()).map(s=>[s.modelId,s.locked,s.backupModelId]),task.preferences,...(profile?[profile]:[]),...(task.runtime?.profile?[task.runtime.profile]:[])]);
}
