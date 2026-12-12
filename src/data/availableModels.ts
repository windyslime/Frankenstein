import type { ModelConfig, ProviderConfig } from '../types/domain';

export function providerReady(p: ProviderConfig) {
  return p.protocol === 'local-cli' ? p.status === 'connected' : Boolean(p.hasSecret && p.status !== 'error');
}

export function isChatModel(model: ModelConfig) {
  // Gateways also list dedicated media and completion endpoints.
  const nonChat = /(?:^|[-_/:.])(image|video|embedding[s]?|rerank|tts|asr|whisper|codewise|completions?)(?:$|[-_/:.])/i;
  return !nonChat.test(model.modelId);
}

export function availableModels({ models, providers }: { models: ModelConfig[]; providers: ProviderConfig[] }) {
  const ready = new Set(providers.filter(providerReady).map(p => p.id));
  return models.filter(m => ready.has(m.providerId) && isChatModel(m));
}
