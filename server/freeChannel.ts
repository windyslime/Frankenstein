import fs from 'node:fs';
import os from 'node:os';
import type {BillingStatus} from '../src/services/freeBilling';
import {noNewerGap} from './gatewayHealth';
import path from 'node:path';
import { buildAssignmentsFromPreset, FREE_RIG } from '../src/data/anatomicalSlots';
import { modelAllowed,freeEndpoint,freeGatewayId as providerId,freeUpstream as id } from '../src/services/workbuddy';
import type { ModelConfig, ProviderConfig } from '../src/types/domain';

export const freeModel = providerId + ':' + id;
const unavailable = '未能核实 WorkBuddy 免费通道，已停止。';

export function freeRig() {
  return buildAssignmentsFromPreset(FREE_RIG);
}

function gateway(provider: ProviderConfig) {
  if (
    provider.id !== providerId ||
    !freeEndpoint(provider) ||
    !modelAllowed(provider, id)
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
    defaultContextTokens: live.default_context_length,
    effectiveContextTokens: limit(model.effectiveContextTokens)
      ? Math.min(model.effectiveContextTokens,live.default_context_length) : live.default_context_length,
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
      promoUntil?: string;
      promoFrom?: string;
      promoExpired?: boolean;
      rateCheckedAt?: number;
      rateChangedAt?: number;
    }[]
  >;
  probes: Record<string, { verdict?: string; tokens?: number; verdictAt?: number }>;
  rateUsage: Record<string, { traceId?:string; request?:number; class?: string; credit?: number; tokens?: number; at?: number; freeUntil?: string }>;
};

// Keep correlated wire identifiers out of task history and diagnostics.
const observedBills=new WeakMap<object,{trace:string;request:number;tokens:number}>();

// Read only the gateway's billing metadata. A stale promo badge, an absent
// price or a name containing "free" is never enough to enable a request.
export function freeRate(cache: RateCache, now = Date.now()) {
  const key = 'cn|' + id;
  const rows = cache.catalogs.cn?.filter((m) => m.id === id);
  const row = rows?.[0],
    use = cache.rateUsage[key],
    probe = cache.probes[key];
  // Some CN account refreshes replace rateUsage (including its expiry) while
  // keeping November's campaign row. Match only that precise interval. The
  // December extension was recorded by the CN live catalog on 2026-12-19
  // and announced at https://m.ithome.com/html/1034565.htm . Require a fresh
  // zero bill as well as the independent per-account checks in activeFreeRate.
  const extensionStart = Date.parse('2026-12-01T00:00:00+08:00');
  const extensionEnd = Date.parse('2027-01-01T00:00:00+08:00');
  const extended = use?.freeUntil === undefined && row?.promoExpired === true &&
    row.promoFrom === '2026-11-16T00:00:00+08:00' && Date.parse(row.promoUntil ?? '') === extensionStart &&
    use?.at !== undefined && use.at >= extensionStart && use.at > now - 2 * 3600_000;
  const until = extended ? extensionEnd : Date.parse(use?.freeUntil ?? '');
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
    !recent(use.at) ||
    use.at > now ||
    row.rateChangedAt > use.at ||
    !Number.isFinite(until) ||
    until <= now ||
    (probe && (probe.verdict !== 'free' || !limit(probe.tokens) || probe.tokens < 100))
  )
    throw Error(unavailable);
  const rate = {
    model: id,
    checkedAt: now,
    rateCheckedAt: row.rateCheckedAt,
    rateChangedAt: row.rateChangedAt,
    zeroSampleAt: use.at,
    credit: use.credit,
    freeUntil: until,
  };
  if(use.traceId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(use.traceId) && limit(use.request))
    observedBills.set(rate,{trace:use.traceId,request:use.request,tokens:use.tokens});
  return rate;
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
  check: () => Rate = localFreeRate,
  send: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ModelConfig> {
  const before = check();
  const res = await send(gateway(provider) + '/models', {
    headers: { authorization: 'Bearer ' + secret },
    signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
    redirect: 'error',
  });
  if (!res.ok) throw Error(unavailable);
  const verified = freeChannel(provider, model, await res.json());
  if (!samePeriod(before, check())) throw Error(unavailable);
  // Only the live session receives this verified catalog price.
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
export type Receipt = Rate & {
  verified?: boolean; responseCredit: 0 | null; observed: string; quotaModel?: string; originalCredit?: number; gatewayRequest?: number;
};
const responseWireId = 'hy4-flash-free';
const verifiedResponses = new WeakMap<Response, Receipt>();
/** A response spelling is never a routable model. Identity is attested on the
 * actual consumed HTTP response only after the accounting frame and EOF. */
export function verifiedFreeModel(response?:Response) {
  return response && verifiedResponses.get(response)?.model;
}
export function matchesFreeReceipt(observed:string, receipt:Receipt) {
  return receipt.responseCredit===0 && receipt.observed===observed && receipt.model===id &&
    (observed===id || (observed===responseWireId && (receipt.quotaModel===id || limit(receipt.gatewayRequest))));
}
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
      const trace=response.headers.get('x-trace-id');
      let quotaModel:string|undefined, originalCredit:number|undefined, total:number|undefined;
      let pending = '',
        observed = '',
        finished = false, ended = false,
        responseCredit: 0 | null = null;
      const decoder = new TextDecoder('utf-8', { fatal: true });
      function line(raw: string) {
        if (!raw.startsWith('data:')) return;
        const data = raw.slice(5).trim();
        if (!data) return;
        if (ended) return deny();
        if (data === '[DONE]') {
          ended = true;
          return;
        }
        let value;
        try {
          value = JSON.parse(data);
        } catch {
          return deny();
        }
        if (!value || value.error) return deny();
        if (value.model !== undefined) {
          if (![id,responseWireId].includes(value.model) || (observed && observed !== value.model)) return deny();
          observed = value.model;
        }
        for (const quota of [value.quota,value.usage?.quota]) {
          if (quota?.model !== undefined) {
            if (quota.model !== id) return deny();
            quotaModel=quota.model;
          }
        }
        if (value.usage?.total_tokens !== undefined) {
          const count=value.usage.total_tokens;
          if(!limit(count)||(total!==undefined && count!==total))return deny();
          total=count;
        }
        if (typeof value.usage?.original_credit==='number') originalCredit=value.usage.original_credit;
        for (const choice of value.choices ?? []) {
          if (choice.finish_reason != null) {
            if (!['stop', 'tool_calls', 'function_call'].includes(choice.finish_reason)) return deny();
            finished = true;
          }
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
            let after=check();
            if (!observed || !finished || !samePeriod(rate, after)) return deny();
            // A gateway may omit quota.model. Only join a *new* per-model
            // zero bill by its exact HTTP trace AND token count. Concurrent
            // responses can supersede the cache, so ambiguity fails closed.
            let gatewayRequest:number|undefined;
            if(trace&&total&&responseCredit===0){
              for(const delay of [0,30,90,180]){
                if(delay){
                  if(quotaModel||observed===id||stopped)break;
                  await new Promise(done=>setTimeout(done,delay));
                  after=check();
                  if(!samePeriod(rate,after))return deny();
                }
                const bill=observedBills.get(after);
                if(bill?.trace!==trace)continue;
                if(bill.tokens!==total||after.zeroSampleAt<rate.checkedAt||after.zeroSampleAt<=rate.zeroSampleAt)
                  return deny();
                gatewayRequest=bill.request;
                break;
              }
            }
            const receipt={ ...rate, observed, responseCredit,quotaModel,originalCredit,gatewayRequest };
            const verified=ended&&!!total&&matchesFreeReceipt(observed,receipt);
            audit({...receipt,verified});
            if(!verified)return deny();
            verifiedResponses.set(guarded,receipt);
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
      const guarded=new Response(stream, { status: response.status, headers: response.headers });
      return guarded;
    } catch {
      return deny();
    }
  };
}

// Verify live admission in addition to tariff history. Never enumerate users
// or persist account information from the gateway's status file.
function inspectBilling(lastUnconfirmed:()=>number):{reason:BillingStatus['reason'];rate?:Rate} {
  let reason:BillingStatus['reason']='rate';
  try {
    const now=Date.now();
    const rate=localFreeRate();
    reason='status';
    const file=path.join(os.homedir(),'workbuddy-gateway','workbuddy-status.json');
    const status=JSON.parse(fs.readFileSync(file,'utf8'));
    const matches=status.models?.filter((m:{id:string})=>m.id===id);
    const entry=matches?.[0];
    const age=now-1000*status.updatedAt;
    // A catalog sample can belong to a different (now disabled) account.
    // Do not let the gateway learn the price by probing with a user's task.
    type Account = {state:string;schedulingEnabled:boolean;quotaKnown:boolean;quotaRemaining:number;
      modelStates?:Record<string,{costClass:string;observedAt:number}>};
    const eligible:Account[]=status.accounts?.filter((a:Account)=>a.state!=='disabled'&&a.schedulingEnabled!==false)??[];
    if (!Number.isFinite(age)||age < -5000||age > 120000||matches?.length!==1||
        entry?.enabled!==true || entry.cnFree!=='是'||entry.cnMultiplier!=='0.00x'||
        !limit(entry.availableAccounts))return {reason};
    reason='account';
    if (!eligible.length || eligible.length!==entry.availableAccounts || eligible.some(a=>{
      const evidence=a.modelStates?.[id];
      return a.state!=='paid_exhausted'||!a.schedulingEnabled||!a.quotaKnown||a.quotaRemaining!==0||
        evidence?.costClass!=='free'||!limit(evidence.observedAt)||
        evidence.observedAt*1000 < Math.max(rate.rateChangedAt,now-7200000)||evidence.observedAt*1000 > now+5000;
    }))return {reason};
    reason='gap';
    if(!noNewerGap(path.dirname(file),id,rate.zeroSampleAt,now))return {reason};
    reason='unresolved';
    if(!(rate.zeroSampleAt>lastUnconfirmed()))return {reason};
    return {reason:'verified',rate};
  } catch { return {reason}; }
}

export function activeFreeRate(lastUnconfirmed:()=>number=()=>0) {
  const {rate}=inspectBilling(lastUnconfirmed);
  if(!rate)throw Error(unavailable);
  return rate;
}

// Read-only, provider-free diagnostic. No credentials, raw metadata or
// account identifiers are returned. This snapshot can never grant access.
export function billingStatus(lastUnconfirmed:()=>number=()=>0):BillingStatus{
  const {reason,rate}=inspectBilling(lastUnconfirmed);
  return {scope:'local-billing',requests:0,reason,eligible:!!rate,checkedAt:Date.now(),
    ...(rate?{zeroSampleAt:rate.zeroSampleAt,freeUntil:rate.freeUntil}:{})};
}

type Binding=NonNullable<import('../src/types/runtime').RunBoard['channel']>;

/** One instance per live task. All roles share the same latch and admission.
 * Neither a model nor a workspace can register a new transport or endpoint. */
export class FreeSession {
  private catalog?:Promise<ModelConfig>;
  private stopped=false;
  private readonly send:typeof fetch;
  private readonly config:ProviderConfig;
  readonly transport:typeof fetch;
  constructor(provider: ProviderConfig, private binding: Binding,
    private readSecret:()=>string|undefined|null, send:typeof fetch=fetch,
    private readonly lastUnconfirmed:()=>number=()=>0) {
    this.send=send;
    this.config=structuredClone(provider);
    if(binding.model!==freeModel||gateway(provider)!==binding.endpoint) throw Error(unavailable);
    const guarded=freeTransport(provider,send,()=>this.check(),receipt=>binding.receipts.push(receipt));
    this.transport=async(input,init)=>{
      if(this.stopped||!this.catalog) throw Error(unavailable);
      try {
        const res=await guarded(input,init);
        if(!res.ok)this.stopped=true;
        return res;
      } catch (error) {
        this.stopped=true;
        throw error;
      }
    };
  }
  private check() {
    // Fresh evidence never settles a previous interrupted request.
    const rate=activeFreeRate(this.lastUnconfirmed);
    if(this.binding.freeUntil!==undefined && (this.binding.freeUntil!==rate.freeUntil ||
        this.binding.rateChangedAt!==rate.rateChangedAt)) throw Error(unavailable);
    this.binding.freeUntil=rate.freeUntil;
    this.binding.rateChangedAt=rate.rateChangedAt;
    return rate;
  }
  async authorize(provider: ProviderConfig, model:ModelConfig,signal:AbortSignal) {
    try {
      if(this.stopped||model.id!==freeModel||model.providerId!==providerId||model.modelId!==id||
        provider.apiKeyRef!==this.config.apiKeyRef||gateway(provider)!==this.binding.endpoint) throw Error(unavailable);
      if(!this.catalog) {
        const secret=this.readSecret();
        if(!secret)throw Error(unavailable);
        this.catalog=checkFreeChannel(this.config,model,secret,()=>this.check(),this.send,signal);
      }
      const profile=await this.catalog;
      this.check();
      return profile;
    } catch {
      this.stopped=true;
      throw Error(unavailable);
    }
  }
}
