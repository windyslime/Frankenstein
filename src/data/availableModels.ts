import type { ModelConfig, ProviderConfig } from '../types/domain';

// Compare the upstream identifier, never the editable display name.
export function permittedModelId(id: string) {
  if (typeof id !== 'string' || !id.trim()) return false;
  // A namespace, deployment suffix or gateway qualifier must not re-enable a retired model.
  const key = id.normalize('NFKC').toLowerCase().replace(/[-_./:\s]/g, '');
  return !key.includes('kimik31pro') && !key.includes('kimi31pro');
}

export function isDirectDeepSeek(provider?: ProviderConfig) {
  return provider?.id === 'deepseek' && provider.gateway !== 'workbuddy' &&
    provider.protocol === 'openai-compatible' &&
    /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(provider.baseUrl);
}

export function providerReady(p: ProviderConfig) {
  return p.protocol === 'local-cli' ? p.status === 'connected' : Boolean(p.hasSecret && p.status !== 'error');
}

export function isChatModel(model: ModelConfig) {
  // Gateways also list dedicated media and completion endpoints.
  const nonChat = /(?:^|[-_/:.])(image|video|embedding[s]?|rerank|tts|asr|whisper|codewise|completions?)(?:$|[-_/:.])/i;
  return permittedModelId(model.modelId) && !nonChat.test(model.modelId);
}

export function availableModels({ models, providers }: { models: ModelConfig[]; providers: ProviderConfig[] }) {
  const ready = new Set(providers.filter(providerReady).map(p => p.id));
  return models.filter(m => ready.has(m.providerId) && isChatModel(m));
}
