import type { ProviderConfig } from '../types/domain';
import { permittedModelId } from '../data/availableModels';

type Endpoint = Pick<ProviderConfig, 'gateway' | 'protocol' | 'baseUrl'> & { id?: string };

export function isWorkBuddy(provider: Pick<Endpoint, 'gateway' | 'id'>): boolean {
  return provider.id === 'workbuddy-gateway' || provider.gateway === 'workbuddy';
}

export function modelAllowed(provider: ProviderConfig | undefined, modelId: string): boolean {
  return permittedModelId(modelId) && (provider?.allowedModelIds?.includes(modelId) ?? true);
}

export const workBuddyModelError = '模型 ID 已停用或不在本机白名单内。';

export function workBuddyConfigError(provider: Endpoint): string | null {
  if (!isWorkBuddy(provider)) return null;
  if (provider.protocol !== 'openai-compatible') {
    return 'WorkBuddy 对话请使用 openai-compatible 协议。';
  }
  try {
    const url = new URL(provider.baseUrl);
    if (/^\/ui(?:\/|$)/i.test(url.pathname)) {
      return '这是 WorkBuddy 管理页。请在控制台确认 API 端口，填写模型接口地址（以 /v1 结尾）。';
    }
    if (
      ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password &&
      !url.search && !url.hash && /\/v1\/*$/.test(url.pathname)
    ) return null;
  } catch {
    // Display a single actionable error for malformed and incomplete addresses.
  }
  return '请填写 WorkBuddy 的 HTTP(S) API 地址，以 /v1 结尾，不含密钥、查询参数或具体接口名。';
}
