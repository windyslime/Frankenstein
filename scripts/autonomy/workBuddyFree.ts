import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAssignmentsFromPreset, FLASH_RIG } from '../../src/data/anatomicalSlots';
import { modelAllowed, workBuddyConfigError } from '../../src/services/workbuddy';
import type { ModelConfig, ProviderConfig } from '../../src/types/domain';

const providerId = 'workbuddy-gateway';
const id = 'hy4flash-free';
export const freeModel = providerId + ':' + id;
const unavailable = '未能核实 WorkBuddy 免费通道，已停止。';

export function freeRig() {
  const slots = buildAssignmentsFromPreset(FLASH_RIG);
  for (const slot of Object.values(slots)) slot.modelId = freeModel;
  return slots;
}

function gateway(provider: ProviderConfig) {
  if (
    provider.id !== providerId ||
    workBuddyConfigError(provider) ||
    !modelAllowed(provider, id) ||
    !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\/v1\/?$/.test(provider.baseUrl)
  )
    throw Error(unavailable);
  return provider.baseUrl.replace(/\/$/, '');
}

type Catalog = {
  data?: Array<{
    id: string;
    owned_by?: string;
    max_output_tokens?: number;
    context_length?: number;
    default_context_length?: number;
  }>;
};

function limit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function freeChannel(provider: ProviderConfig, model: ModelConfig, catalog: Catalog): ModelConfig {
  gateway(provider);
  const rows = catalog.data?.filter((m) => m.id === id);
  const live = rows?.[0];
  if (
    rows?.length !== 1 ||
    !live ||
    live.owned_by !== 'workbuddy' ||
    model.id !== freeModel ||
    model.providerId !== providerId ||
    model.modelId !== id ||
    !model.capabilities.toolCalls ||
    !model.capabilities.streaming ||
    model.capabilities.localCli ||
    !limit(live.max_output_tokens) ||
    !limit(live.context_length) ||
    !limit(live.default_context_length) ||
    live.default_context_length > live.context_length ||
    [model.inputPricePer1M, model.outputPricePer1M, model.cachedInputPricePer1M].some((n) => n != null && n !== 0)
  )
    throw Error(unavailable);
  return {
    ...model,
    maxContextTokens: live.context_length,
    effectiveContextTokens: live.default_context_length,
    maxOutputTokens: live.max_output_tokens,
  };
}

type RateCache = {
  schema: number;
  fetchedAt: number;
  catalogs: Record<
    string,
    {
      id: string;
      credits?: string;
      fromLive?: boolean;
      hasMultiplier?: boolean;
      rateCheckedAt?: number;
      rateChangedAt?: number;
    }[]
  >;
  probes: Record<string, { verdict?: string; tokens?: number; verdictAt?: number }>;
  rateUsage: Record<string, { class?: string; credit?: number; tokens?: number; at?: number; freeUntil?: string }>;
};

// Read only the gateway's billing metadata. A stale promo badge, an absent
// price or a name containing "free" is never enough to enable a request.
export function freeRate(cache: RateCache, now = Date.now()) {
  const key = 'cn|' + id;
  const rows = cache.catalogs.cn?.filter((m) => m.id === id);
  const row = rows?.[0],
    use = cache.rateUsage[key],
    probe = cache.probes[key];
  const until = Date.parse(use?.freeUntil ?? '');
  const recent = (at: number) => Number.isFinite(at) && at <= now + 5000 && at > now - 2 * 3600_000;
  if (
    cache.schema !== 5 ||
    rows?.length !== 1 ||
    !row ||
    row.fromLive !== true ||
    row.hasMultiplier !== true ||
    row.credits !== 'x0.00' ||
    !limit(row.rateCheckedAt) ||
    !recent(row.rateCheckedAt) ||
    !limit(row.rateChangedAt) ||
    row.rateChangedAt > row.rateCheckedAt ||
    !recent(cache.fetchedAt * 1000) ||
    Object.entries(cache.catalogs).some(([site, items]) => site !== 'cn' && items.some((m) => m.id === id)) ||
    !use ||
    use.class !== 'free' ||
    use.credit !== 0 ||
    !limit(use.tokens) ||
    use.tokens < 100 ||
    !limit(use.at) ||
    use.at > now ||
    row.rateChangedAt > use.at ||
    !Number.isFinite(until) ||
    until <= now ||
    (probe && (probe.verdict !== 'free' || !limit(probe.tokens) || probe.tokens < 100))
  )
    throw Error(unavailable);
  return {
    model: id,
    checkedAt: now,
    rateCheckedAt: row.rateCheckedAt,
    rateChangedAt: row.rateChangedAt,
    zeroSampleAt: use.at,
    credit: use.credit,
    freeUntil: until,
  };
}

export function localFreeRate() {
  try {
    const file = path.join(os.homedir(), 'workbuddy-gateway', 'wb-models-cache.json');
    return freeRate(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    throw Error(unavailable);
  }
}

function samePeriod(a: Rate, b: Rate) {
  return a.model === b.model && a.rateChangedAt === b.rateChangedAt && a.freeUntil === b.freeUntil;
}

export async function checkFreeChannel(
  provider: ProviderConfig,
  model: ModelConfig,
  secret: string,
): Promise<ModelConfig> {
  const before = localFreeRate();
  const res = await fetch(gateway(provider) + '/models', {
    headers: { authorization: 'Bearer ' + secret },
    signal: AbortSignal.timeout(12000),
    redirect: 'error',
  });
  if (!res.ok) throw Error(unavailable);
  const verified = freeChannel(provider, model, await res.json());
  if (!samePeriod(before, localFreeRate())) throw Error(unavailable);
  // Only the disposable evaluation DB receives this verified catalog price.
  // The normal DB correctly treats placeholder zeroes as missing data.
  return {
    ...verified,
    inputPricePer1M: 0,
    cachedInputPricePer1M: 0,
    outputPricePer1M: 0,
    priceSource: 'catalog',
  };
}

export type Rate = ReturnType<typeof freeRate>;
export type Receipt = Rate & { responseCredit: 0 | null; observed: string };
const payloadKeys = new Set(['model', 'messages', 'stream', 'max_tokens', 'tools', 'tool_choice']);

// The only supported visual input is an inline screenshot of the local
// project. The endpoint supports text/tool output only. Never request media.
function localMessages(messages: unknown) {
  return (
    Array.isArray(messages) &&
    messages.every((m) => {
      if (!m || typeof m !== 'object') return false;
      if (
        typeof m.content === 'string' ||
        (m.content == null && m.role === 'assistant' && Array.isArray(m.tool_calls))
      )
        return true;
      return (
        m.role === 'user' &&
        Array.isArray(m.content) &&
        m.content.every((item: Record<string, any>) => {
          if (item?.type === 'text') return typeof item.text === 'string';
          if (item?.type !== 'image_url') return false;
          const url = item.image_url?.url;
          return (
            typeof url === 'string' &&
            (url.startsWith('data:image/png;base64,iVBORw0KGgo') || url.startsWith('data:image/jpeg;base64,/9j/'))
          );
        })
      );
    })
  );
}

// A failed check latches for the entire run, including subsequent tool,
// repair and reviewer requests. No secondary endpoint or model retries.
export function freeTransport(
  provider: ProviderConfig,
  send: typeof fetch,
  check: () => Rate,
  audit: (event: Receipt) => void,
): typeof fetch {
  const endpoint = gateway(provider) + '/chat/completions';
  let stopped = false;
  const deny = (): never => {
    stopped = true;
    throw Error(unavailable);
  };
  return async (input, init) => {
    try {
      if (stopped || input !== endpoint || init?.method !== 'POST' || typeof init.body !== 'string') return deny();
      const body = JSON.parse(init.body);
      if (
        body.model !== id ||
        body.stream !== true ||
        !localMessages(body.messages) ||
        Object.keys(body).some((k) => !payloadKeys.has(k)) ||
        body.tools?.some((t: { type: string }) => t.type !== 'function')
      )
        return deny();
      const rate = check();
      const response = await send(input, { ...init, redirect: 'error' });
      if (!response.ok || !response.body) {
        stopped = true;
        return response;
      }
      if (!response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) return deny();
      let pending = '',
        observed = '',
        finished = false,
        responseCredit: 0 | null = null;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      function line(raw: string) {
        if (!raw.startsWith('data:')) return;
        const data = raw.slice(5).trim();
        if (!data) return;
        if (data === '[DONE]') {
          finished = true;
          return;
        }
        let value;
        try {
          value = JSON.parse(data);
        } catch {
          return deny();
        }
        if (!value || value.error || (value.model !== undefined && value.model !== id)) return deny();
        if (value.model === id) observed = id;
        for (const choice of value.choices ?? []) {
          if (choice.finish_reason === 'error') return deny();
          if (['stop', 'tool_calls', 'function_call'].includes(choice.finish_reason)) finished = true;
        }
        if (value.usage && Object.hasOwn(value.usage, 'credit')) {
          const credit = value.usage.credit;
          if (credit !== 0 && !(typeof credit === 'string' && /^0(?:\.0+)?$/.test(credit))) return deny();
          responseCredit = 0;
        }
      }
      // A failed source or a cancelled consumer does not call transform
      // flush(). Latch before either can yield control to a retrying caller.
      const reader = response.body.getReader();
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (stopped) return deny();
            if (!done) {
              const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
              pending = lines.pop()!;
              lines.forEach(line);
              controller.enqueue(value);
              return;
            }
            line(pending + decoder.decode());
            if (observed !== id || !finished || !samePeriod(rate, check())) return deny();
            audit({ ...rate, observed, responseCredit });
            controller.close();
          } catch {
            stopped = true;
            void reader.cancel().catch(() => {});
            controller.error(Error(unavailable));
          }
        },
        cancel() {
          stopped = true;
          return reader.cancel();
        },
      });
      return new Response(stream, { status: response.status, headers: response.headers });
    } catch {
      return deny();
    }
  };
}
