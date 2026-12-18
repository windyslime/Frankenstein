import { createEmptyRig } from '../../src/data/anatomicalSlots';

const approved = ['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'minimax-m4', 'glm-5.4'] as const;

type Candidate = { modelId: string; id: string; providerId: string };
export function benchmarkModels<T extends Candidate>(catalog: T[], providerId: string, allowed: readonly string[]) {
  return approved.map(name => {
    const entries = catalog.filter(m => m.providerId === providerId && m.modelId === name);
    if (!allowed.includes(name) || entries.length !== 1) throw new Error('缺少唯一授权模型 ' + name);
    return entries[0];
  });
}

export function benchmarkRig(models: Candidate[], head = 'minimax-m4') {
  if (head !== 'minimax-m4' && head !== 'deepseek-v4.1-flash') throw new Error('不支持的评测主控');
  const [kimi, flash, mini, glm] = approved.map(name => models.find(m => m.modelId === name)!.id);
  const map = { head: head === 'minimax-m4' ? mini : flash, eyes: glm, throat: mini, chest: glm, right_arm: kimi,
    left_arm: mini, torso: glm, legs: flash };
  const slots = createEmptyRig();
  for (const slot of Object.values(slots)) {
    slot.modelId = map[slot.slotId];
    slot.locked = true;
  }
  return slots;
}

export function confirmResponse(stream: string, requested: unknown, fingerprint?: string) {
  if (!approved.some(name => name === requested)) return false;
  if (fingerprint && (requested !== 'deepseek-v4.1-flash' || !/^[a-f0-9]{32}$/.test(fingerprint))) return false;
  const expected = fingerprint ? 'deepseek-flash' : requested;
  let confirmed = false;
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue;
    try {
      const { model, choices, system_fingerprint } = JSON.parse(line.slice(5));
      if ((model || choices?.length) && model !== expected) return false;
      if (fingerprint && model && system_fingerprint !== fingerprint) return false;
      if (model === expected && choices?.length) confirmed = true;
    } catch { return false; }
  }
  return confirmed;
}
