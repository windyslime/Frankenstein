import { buildAssignmentsFromPreset, DEFAULT_RIG } from '../../src/data/anatomicalSlots';

const approved = ['deepseek-flash', 'minimax-m4', 'glm-5.4'] as const;
export const flashUrl = 'https://api.deepseek.com/v1/chat/completions';

type Candidate = { modelId: string; id: string; providerId: string };
export function benchmarkModels<T extends Candidate>(catalog: T[], allowed: readonly string[]) {
  return approved.map(name => {
    const providerId = name === 'deepseek-flash' ? 'deepseek' : 'workbuddy-gateway';
    const entries = catalog.filter(m => m.providerId === providerId && m.modelId === name);
    if ((providerId !== 'deepseek' && !allowed.includes(name)) || entries.length !== 1 ||
        entries[0].id !== providerId + ':' + name) throw new Error('缺少唯一授权模型 ' + providerId + ':' + name);
    return entries[0];
  });
}

export function benchmarkRig(models: Candidate[], head = 'deepseek-flash') {
  if (head !== 'minimax-m4' && head !== 'deepseek-flash' && head !== 'deepseek-v4.1-flash') {
    throw new Error('不支持的评测主控');
  }
  const [flash, mini] = benchmarkModels(models, approved);
  const slots = buildAssignmentsFromPreset(DEFAULT_RIG);
  slots.head.modelId = head === 'minimax-m4' ? mini.id : flash.id;
  for (const slot of Object.values(slots)) {
    if (!models.some(m => m.id === slot.modelId)) throw new Error('分工与评测目录不一致');
    slot.locked = true;
  }
  return slots;
}

export function confirmResponse(stream: string, requested: unknown, fingerprint?: string) {
  if (!approved.some(name => name === requested)) return false;
  if (fingerprint && (requested !== 'deepseek-flash' || !/^[a-f0-9]{32}$/.test(fingerprint))) return false;
  let confirmed = false;
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data:') || line.slice(5).trim() === '[DONE]') continue;
    try {
      const { model, choices, system_fingerprint } = JSON.parse(line.slice(5));
      if ((model || choices?.length) && model !== requested) return false;
      if (fingerprint && model && system_fingerprint !== fingerprint) return false;
      if (model === requested && choices?.length) confirmed = true;
    } catch { return false; }
  }
  return confirmed;
}
