import { verifiedFreeModel } from './freeChannel';
import { execFileSync, spawn } from 'node:child_process';
import { fitOutput, piProfile, positiveTokens, projectedInput } from './modelLimits';
import fs from 'node:fs';
import { bindChildLifetime, separateProcessGroup } from './childLifetime';
import os from 'node:os';
import path from 'node:path';
import type { ModelConfig, ModelPrices, ProviderConfig } from '../src/types/domain';
import { rate } from '../src/services/pricing';
import { isDirectDeepSeek } from '../src/data/availableModels';
import { freeGatewayId, freeUpstream, isWorkBuddy, modelAllowed, workBuddyConfigError, workBuddyModelError } from '../src/services/workbuddy';
import { inferModelCapabilities } from './db';
import type { SecretVault } from './keychain';
import type { ModelToolCall, ToolDefinition } from './tools';

export type { ModelToolCall, ToolDefinition };

// OpenAI-compatible finish reasons that mean the completion ended normally.
// Anything else (notably 'length' and 'content_filter') is an incomplete
// response, not a successful one.
const NORMAL_FINISH_REASONS = new Set(['stop', 'tool_calls', 'function_call']);
// Anthropic always sends message_stop, even after max_tokens; the stop_reason
// in message_delta decides whether the completion is complete.
const NORMAL_STOP_REASONS = new Set(['end_turn', 'tool_use', 'stop_sequence']);

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; imageDataUrls?: string[] }
  | {
      role: 'assistant';
      content: string;
      reasoning?: string;
      /** Provider-measured prefix length. Never serialized to the model. */
      contextTokens?: number;
      toolCalls?: ModelToolCall[];
    }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface ProviderTestResult {
  ok: boolean;
  status: 'connected' | 'untested' | 'error';
  latencyMs: number;
  detail: string;
}

export interface StreamCompletionOptions {
  transport?: typeof fetch;
  provider: ProviderConfig;
  model: ModelConfig;
  systemPrompt: string;
  userPrompt?: string;
  messages?: ChatMessage[];
  imageDataUrls?: string[];
  tools?: ToolDefinition[];
  cwd?: string;
  vault: SecretVault;
  signal: AbortSignal;
  maxOutputTokens?: number;
  flashReasoning?: 'disabled' | 'low';
  onDelta: (delta: { text?: string; reasoning?: string }) => void;
}

export interface StreamCompletionResult {
  httpStatus?: number;
  deferred?: boolean;
  accessDenied?: boolean;
  invalidResponse?: boolean;
  /** A closed, rejected advisory form. No raw arguments are retained. */
  rejectedReportDigest?: string;
  failureCause?: import('../src/types/runtime').FailureCause;
  outcomeUnknown?: boolean;
  responseModels?: string[];
  verifiedRequestModel?: string;
  incompleteStream?: boolean;
  finishReason?: string;
  usedRealApi: boolean;
  source: 'cloud-api' | 'local-cli' | 'local-engine';
  text: string;
  reasoning: string;
  toolCalls: ModelToolCall[];
  tokens: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  estimatedOutput?: boolean;
  outputTokens?: number;
  latencyMs: number;
  error?: string;
  truncatedInReasoning?: boolean;
  retryable?: boolean;
}

export function resolveLocalCliBinary(baseUrl: string): string | null {
  const raw = baseUrl.replace(/^stdio:\/\//i, '').trim();
  if (!raw) return null;
  const baseName = path.basename(raw);
  const candidates = [
    raw,
    path.join(os.homedir(), '.local', 'bin', baseName),
    path.join('/usr/local/bin', baseName),
    path.join('/opt/homebrew/bin', baseName),
  ];

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand)) return cand;
  }

  try {
    const resolved = execFileSync('which', [baseName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    return resolved || null;
  } catch {
    return null;
  }
}

function formatCredentialError(status: number): string {
  if (status === 401 || status === 403)
    return '服务商拒绝了此密钥。请检查 API Key 和账号权限后重试。';
  if (status === 402) return '服务商要求可用余额。请检查账号余额，或选择其他服务商。';
  if (status === 429) return '服务商限制了请求频率或额度。请稍后重试，或选择其他服务商。';
  return `连接测试失败（HTTP ${status}）。请检查服务商配置后重试。`;
}

interface RemoteModel extends Partial<ModelPrices> {
  id: string;
  currency?: string;
  context_length?: number;
  default_context_length?: number;
  max_context_tokens?: number;
  max_output_tokens?: number;
  max_completion_tokens?: number;
  max_tokens?: number;
  maxTokens?: number;
  maxOutputTokens?: number;
  contextWindow?: number;
  top_provider?: { max_completion_tokens?: number };
}

// The gateway can serve a web console or an error envelope with HTTP 200.
async function readModelCatalog(response: Response): Promise<RemoteModel[] | null> {
  const payload = await response.json().catch(() => null);
  if (payload?.error || !Array.isArray(payload?.data)) return null;
  const models = new Map<string, RemoteModel>();
  for (const entry of payload.data) {
    if (typeof entry?.id !== 'string' || !entry.id.trim()) continue;
    const id = entry.id.trim();
    if (!models.has(id)) models.set(id, { ...entry, id });
  }
  if (payload.data.length && !models.size) return null;
  return [...models.values()];
}

const invalidCatalog = '接口未返回有效的模型目录。请检查 Base URL、协议和模型 API Key，勿使用管理页地址。';

async function readRedactedError(res: Response, vault: SecretVault, maxChars: number): Promise<string> {
  const maxBytes = Math.max(8192, maxChars * 4);
  if (!res.body) {
    return vault.redact(await res.text().catch(() => '')).slice(0, maxChars);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    void reader.cancel().catch(() => {});
  }
  return vault.redact(text).slice(0, maxChars);
}

function providerBase(provider: ProviderConfig) {
  return provider.baseUrl.trim().replace(/\/+$/, '');
}

function fetchModelCatalog(provider: ProviderConfig, secret: string | null, signal: AbortSignal) {
  const base = providerBase(provider);
  const headers: Record<string, string> = {};
  if (provider.protocol === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    if (secret) headers['x-api-key'] = secret;
  } else if (secret) {
    headers.authorization = `Bearer ${secret}`;
  }
  return fetch(`${base}/models`, { method: 'GET', headers, redirect: 'error', signal });
}

export async function testProviderConnection(
  provider: ProviderConfig,
  vault: SecretVault,
  candidateSecret?: string,
): Promise<ProviderTestResult> {
  const t0 = Date.now();
  const configError = workBuddyConfigError(provider);
  if (configError) return { ok: false, status: 'error', latencyMs: 0, detail: configError };

  // Local executors expose no catalog. Check the file without running the user's command.
  if (provider.protocol === 'local-cli') {
    const bin = resolveLocalCliBinary(provider.baseUrl);
    try {
      if (!bin || !fs.statSync(bin).isFile()) throw new Error('Not a file');
      fs.accessSync(bin, fs.constants.X_OK);
      return {
        ok: true, status: 'connected', latencyMs: Math.max(1, Date.now() - t0),
        detail: `已找到本机可执行文件 ${path.basename(bin)}，未运行命令。`,
      };
    } catch {
      return {
        ok: false, status: 'error', latencyMs: Date.now() - t0,
        detail: `未在本机找到可执行文件（${provider.baseUrl}），请安装对应 CLI 或修改路径`,
      };
    }
  }

  const secret = candidateSecret ?? vault.getSecret(provider.apiKeyRef);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetchModelCatalog(provider, secret, controller.signal);
    if (!secret) {
      await res.body?.cancel();
      return {
        ok: false, status: 'untested', latencyMs: Math.max(1, Date.now() - t0),
        detail: `网络可达（HTTP ${res.status}），尚未配置 API Key，请点击「设置密钥」。`,
      };
    }
    const catalog = res.ok ? await readModelCatalog(res) : null;
    const latencyMs = Math.max(1, Date.now() - t0);
    if (catalog && (catalog.length || !isWorkBuddy(provider))) {
      const count = catalog.filter(entry => modelAllowed(provider, entry.id)).length;
      return {
        ok: true,
        status: 'connected',
        latencyMs,
        detail: provider.allowedModelIds
          ? `网关已连接（${latencyMs}ms），远端目录中有 ${count} 个模型符合本机白名单。`
          : `模型目录可用（${catalog.length} 个模型 · ${latencyMs}ms），对话权限需通过实际请求验证。`,
      };
    }
    return {
      ok: false,
      status: 'error',
      latencyMs,
      detail: catalog ? '远端模型目录为空，请检查模型权限。' : res.ok ? invalidCatalog : formatCredentialError(res.status),
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - t0);
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 'error',
      latencyMs,
      detail:
        candidateSecret === undefined
          ? `连接异常：${vault.redact(msg)}`
          : '无法连接服务商。请检查网络或接口地址后重试。',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildXmlToolSystemAddendum(tools: ToolDefinition[]): string {
  const specs = tools
    .map(
      (t) =>
        `- ${t.name}: ${t.description} 参数 JSON Schema: ${JSON.stringify(t.parameters)}`,
    )
    .join('\n');
  return [
    '\n\n## 工具调用协议',
    '如需工具，请另起一行输出以下标签，多个标签可连续放在回复末尾。参数使用严格 JSON，不要包裹在代码块里。等待 <tool_result> 后再继续。',
    '<tool_call>{"name":"工具名","arguments":{...}}</tool_call>',
    '可用工具：',
    specs,
    '当全部工作完成后，直接用简洁中文汇报结果，不再输出 <tool_call>。',
  ].join('\n');
}

function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(raw);
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch { return null; }
}

// Only the explicit text-tool protocol accepts a trailing batch of tags.
// Examples, bare JSON and incomplete batches remain ordinary response text.
export function extractTextToolCalls(
  rawText: string,
  allowedToolNames: ReadonlySet<string>,
): { cleanText: string; toolCalls: ModelToolCall[] } {
  const untouched = { cleanText: rawText, toolCalls: [] };
  const open = '<tool_call>', close = '</tool_call>';
  const text = rawText.trim();
  const start = text.indexOf(open);
  if (start < 0 || (start && text[start - 1] !== '\n')) return untouched;
  const toolCalls: ModelToolCall[] = [];
  let batch = text.slice(start);
  while (batch) {
    if (!batch.startsWith(open)) return untouched;
    const end = batch.indexOf(close, open.length);
    if (end < 0) return untouched;
    const call = safeParseJsonObject(batch.slice(open.length, end));
    if (!call || typeof call.name !== 'string' || !allowedToolNames.has(call.name) ||
        !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments) ||
        Object.keys(call).some(k => k !== 'name' && k !== 'arguments')) return untouched;
    toolCalls.push({
      id: 'tc-xml-' + Date.now() + '-' + (toolCalls.length + 1),
      name: call.name,
      arguments: call.arguments as Record<string, unknown>,
    });
    batch = batch.slice(end + close.length).trimStart();
  }
  return { cleanText: text.slice(0, start).trimEnd(), toolCalls };
}

function extractInlineThinkBlocks(rawText: string): {
  cleanedText: string;
  extractedThink: string;
} {
  const thinkParts: string[] = [];
  const cleanedText = rawText
    .replace(/<think>([\s\S]*?)<\/think>/gi, (_full, inner: string) => {
      const piece = inner.trim();
      if (piece) thinkParts.push(piece);
      return '';
    })
    .trim();
  return {
    cleanedText,
    extractedThink: thinkParts.join('\n\n'),
  };
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      void reader.cancel().catch(() => {});
      reject(new Error(`SSE stream idle timeout (${idleTimeoutMs}ms)`));
    }, idleTimeoutMs);
    onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new Error('aborted'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([reader.read(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

export async function syncModelsFromProviderEndpoint(
  provider: ProviderConfig,
  catalog: ModelConfig[] | (() => ModelConfig[]),
  vault: SecretVault,
): Promise<{ ok: boolean; models: ModelConfig[]; addedCount: number; detail: string }> {
  const getModels = typeof catalog === 'function' ? catalog : () => catalog;
  const configError = workBuddyConfigError(provider);
  if (configError) return { ok: false, models: getModels(), addedCount: 0, detail: configError };
  if (provider.protocol === 'local-cli') {
    return {
      ok: false,
      models: getModels(),
      addedCount: 0,
      detail: '本地 CLI 服务商不支持远程模型目录同步',
    };
  }
  const secret = vault.getSecret(provider.apiKeyRef);
  if (!secret) {
    return {
      ok: false,
      models: getModels(),
      addedCount: 0,
      detail: '尚未配置该服务商的 API Key，请先设置密钥',
    };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetchModelCatalog(provider, secret, ctrl.signal);
    if (!res.ok) {
      return {
        ok: false,
        models: getModels(),
        addedCount: 0,
        detail: `同步失败（HTTP ${res.status}）`,
      };
    }
    const remote = await readModelCatalog(res);
    const remoteItems = remote?.filter(entry => modelAllowed(provider, entry.id));
    if (!remoteItems || (!remoteItems.length && isWorkBuddy(provider))) {
      return {
        ok: false,
        models: getModels(),
        addedCount: 0,
        detail: !remote ? invalidCatalog : remote.length
          ? '远端目录没有符合本机 WorkBuddy 白名单的模型，请检查模型 ID 和权限。'
          : '远端模型目录为空，请检查模型权限。',
      };
    }
    const base = providerBase(provider);
    // Merge only after the upstream response, so concurrent edits survive.
    const existingModels = getModels();
    const byKey = new Map<string, ModelConfig>();
    for (const m of existingModels) {
      byKey.set(`${m.providerId}:${m.modelId}`, m);
    }
    const updated = [...existingModels];
    let addedCount = 0;

    for (const entry of remoteItems) {
      const modelId = entry.id;
      const key = `${provider.id}:${modelId}`;
      const inferred = inferModelCapabilities(modelId, provider.protocol);
      const officialDeepSeek = /^https:\/\/api\.deepseek\.com(?:\/v1)?$/.test(base) &&
        (modelId === 'deepseek-flash' || modelId === 'deepseek-v4-pro');
      if (officialDeepSeek) {
        inferred.reasoning = true;
        inferred.vision = modelId === 'deepseek-flash';
      }
      const existing = byKey.get(key);
      const output = positiveTokens(entry.max_output_tokens) ?? positiveTokens(entry.maxOutputTokens) ??
        positiveTokens(entry.max_completion_tokens) ??
        positiveTokens(entry.top_provider?.max_completion_tokens) ?? positiveTokens(entry.maxTokens) ??
        positiveTokens(entry.max_tokens);
      const window = positiveTokens(entry.context_length) ?? positiveTokens(entry.max_context_tokens) ??
        positiveTokens(entry.contextWindow);
      const routeWindow = provider.id===freeGatewayId&&modelId===freeUpstream?
        positiveTokens(entry.default_context_length):undefined;
      const activeWindow = routeWindow&&window&&routeWindow<=window ? routeWindow : undefined;
      const profile = piProfile({ providerId: provider.id, modelId });
      // A provider's unqualified pricing fields may be per token or in USD.
      const quote = entry.currency === 'CNY' ? entry : undefined;
      const prices = {
        priceSource: 'catalog' as const,
        inputPricePer1M: rate(quote?.inputPricePer1M),
        cachedInputPricePer1M: rate(quote?.cachedInputPricePer1M),
        outputPricePer1M: rate(quote?.outputPricePer1M),
      };
      if (existing) {
        const refreshPrices = existing.priceSource === 'catalog' || (!existing.priceSource &&
          existing.inputPricePer1M == null && existing.cachedInputPricePer1M == null && existing.outputPricePer1M == null);
        const idx = updated.findIndex((item) => item.id === existing.id);
        if (idx >= 0) {
          updated[idx] = {
            ...existing,
            ...(output && { maxOutputTokens: output }),
            ...(window && { maxContextTokens: window,
              effectiveContextTokens: Math.min(activeWindow??existing.defaultContextTokens??window,window,existing.effectiveContextTokens) }),
            ...(activeWindow&&{defaultContextTokens:activeWindow}),
            ...(!window && officialDeepSeek && existing.maxContextTokens === 128000 &&
              existing.effectiveContextTokens === profile?.[0] && { maxContextTokens: existing.effectiveContextTokens }),
            ...(refreshPrices && prices),
            capabilities: {
              ...existing.capabilities,
              ...(officialDeepSeek && { vision: inferred.vision }),
              toolCalls: existing.capabilities.toolCalls || inferred.toolCalls,
              reasoning: existing.capabilities.reasoning || inferred.reasoning,
            },
          };
        }
      } else {
        const ctx = window ?? profile?.[0] ?? 128000;
        const created: ModelConfig = {
          id: `${provider.id}:${modelId}`,
          providerId: provider.id,
          providerName: provider.name,
          name: modelId,
          modelId,
          accentColor: provider.accentColor,
          capabilities: inferred,
          maxContextTokens: ctx,
          effectiveContextTokens: activeWindow??ctx,
          ...(activeWindow&&{defaultContextTokens:activeWindow}),
          ...(output && { maxOutputTokens: output }),
          maxConcurrency: 4,
          ...prices,
          benchTokPerSec: 0,
          benchLatencyMs: 0,
          tierLabel: provider.name,
        };
        updated.push(created);
        byKey.set(key, created);
        addedCount += 1;
      }
    }

    return {
      ok: true,
      models: updated,
      addedCount,
      detail: `已从 ${provider.name} 同步 ${remoteItems.length} 个远端模型（新增 ${addedCount} 个，已刷新能力标签）`,
    };
  } catch (err) {
    return {
      ok: false,
      models: getModels(),
      addedCount: 0,
      detail: `同步异常：${vault.redact(err instanceof Error ? err.message : String(err))}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildEffectiveMessages(opts: Pick<StreamCompletionOptions, 'messages' | 'systemPrompt' | 'userPrompt' | 'imageDataUrls'>): ChatMessage[] {
  if (opts.messages && opts.messages.length > 0) {
    const hasSystem = opts.messages[0]?.role === 'system';
    if (hasSystem || !opts.systemPrompt) return opts.messages;
    return [{ role: 'system', content: opts.systemPrompt }, ...opts.messages];
  }
  return [
    { role: 'system', content: opts.systemPrompt },
    {
      role: 'user',
      content: opts.userPrompt ?? '',
      ...(opts.imageDataUrls && opts.imageDataUrls.length > 0
        ? { imageDataUrls: opts.imageDataUrls }
        : {}),
    },
  ];
}

function serializeOpenAiMessages(
  messages: ChatMessage[],
  useNativeTools: boolean,
  xmlAddendum: string,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let injectedAddendum = false;

  for (const msg of messages) {
    if (msg.role === 'system') {
      const content =
        !useNativeTools && xmlAddendum && !injectedAddendum
          ? `${msg.content}${xmlAddendum}`
          : msg.content;
      if (!useNativeTools && xmlAddendum) injectedAddendum = true;
      out.push({ role: 'system', content });
      continue;
    }

    if (msg.role === 'user') {
      if (msg.imageDataUrls && msg.imageDataUrls.length > 0) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: msg.content },
            ...msg.imageDataUrls.map((url) => ({
              type: 'image_url',
              image_url: { url },
            })),
          ],
        });
      } else {
        out.push({ role: 'user', content: msg.content });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (useNativeTools && msg.toolCalls && msg.toolCalls.length > 0) {
        const entry: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content || '',
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments ?? {}),
            },
          })),
        };
        if (msg.reasoning) entry.reasoning_content = msg.reasoning;
        out.push(entry);
      } else if (!useNativeTools && msg.toolCalls && msg.toolCalls.length > 0) {
        const callsText = msg.toolCalls
          .map(
            (tc) =>
              `<tool_call>${JSON.stringify({ name: tc.name, arguments: tc.arguments })}</tool_call>`,
          )
          .join('\n');
        out.push({
          role: 'assistant',
          content: [msg.content, callsText].filter(Boolean).join('\n'),
        });
      } else {
        out.push({ role: 'assistant', content: msg.content || '' });
      }
      continue;
    }

    if (msg.role === 'tool') {
      if (useNativeTools) {
        out.push({
          role: 'tool',
          tool_call_id: msg.toolCallId,
          content: msg.content,
        });
      } else {
        out.push({
          role: 'user',
          content: `<tool_result name="${msg.name}">\n${msg.content}\n</tool_result>`,
        });
      }
    }
  }

  if (!useNativeTools && xmlAddendum && !injectedAddendum) {
    out.unshift({ role: 'system', content: xmlAddendum.trim() });
  }
  return out;
}

function serializeAnthropicPayload(
  messages: ChatMessage[],
  useNativeTools: boolean,
  xmlAddendum: string,
): { system: string; anthropicMessages: Record<string, unknown>[] } {
  const systemParts: string[] = [];
  const anthropicMessages: Record<string, unknown>[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemParts.push(msg.content);
      continue;
    }

    if (msg.role === 'user') {
      if (msg.imageDataUrls && msg.imageDataUrls.length > 0) {
        const blocks: Record<string, unknown>[] = [];
        for (const url of msg.imageDataUrls) {
          const m = url.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          if (m) {
            blocks.push({
              type: 'image',
              source: {
                type: 'base64',
                media_type: m[1],
                data: m[2],
              },
            });
          }
        }
        blocks.push({ type: 'text', text: msg.content });
        anthropicMessages.push({ role: 'user', content: blocks });
      } else {
        anthropicMessages.push({ role: 'user', content: msg.content });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (useNativeTools && msg.toolCalls && msg.toolCalls.length > 0) {
        const blocks: Record<string, unknown>[] = [];
        if (msg.content) blocks.push({ type: 'text', text: msg.content });
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments ?? {},
          });
        }
        anthropicMessages.push({ role: 'assistant', content: blocks });
      } else if (!useNativeTools && msg.toolCalls && msg.toolCalls.length > 0) {
        const callsText = msg.toolCalls
          .map(
            (tc) =>
              `<tool_call>${JSON.stringify({ name: tc.name, arguments: tc.arguments })}</tool_call>`,
          )
          .join('\n');
        anthropicMessages.push({
          role: 'assistant',
          content: [msg.content, callsText].filter(Boolean).join('\n'),
        });
      } else {
        anthropicMessages.push({ role: 'assistant', content: msg.content || '' });
      }
      continue;
    }

    if (msg.role === 'tool') {
      if (useNativeTools) {
        const block = {
          type: 'tool_result',
          tool_use_id: msg.toolCallId,
          content: msg.content,
        };
        const prev = anthropicMessages.at(-1);
        if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
          (prev.content as unknown[]).push(block);
        } else {
          anthropicMessages.push({ role: 'user', content: [block] });
        }
      } else {
        anthropicMessages.push({
          role: 'user',
          content: `<tool_result name="${msg.name}">\n${msg.content}\n</tool_result>`,
        });
      }
    }
  }

  if (!useNativeTools && xmlAddendum) {
    systemParts.push(xmlAddendum);
  }
  return {
    system: systemParts.join('\n\n'),
    anthropicMessages,
  };
}

async function runLocalCliCompletion(
  bin: string,
  opts: StreamCompletionOptions,
  started: number,
): Promise<StreamCompletionResult> {
  const baseName = path.basename(bin);
  const messages = buildEffectiveMessages(opts);
  const promptText = messages
    .map((m) => `[${m.role}]\n${m.content}`)
    .join('\n\n');

  if (baseName !== 'codex') {
    return {
      usedRealApi: false,
      source: 'local-cli',
      text: '',
      reasoning: '',
      toolCalls: [],
      tokens: 0,
      latencyMs: Date.now() - started,
    };
  }

  return new Promise<StreamCompletionResult>((resolve) => {
    const cwd = opts.cwd || process.cwd();
    const child = spawn(bin, ['exec', '--skip-git-repo-check', '-C', cwd, promptText], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: separateProcessGroup,
      env: { ...process.env, CI: '1' },
    });

    let rawStdout = '';
    let rawStderr = '';
    bindChildLifetime(child, opts.signal, 120000);

    child.stdout.on('data', (chunk: Buffer) => {
      rawStdout += chunk.toString('utf8');
      opts.onDelta({ text: opts.vault.redact(chunk.toString('utf8')) });
    });
    child.stderr.on('data', (chunk: Buffer) => {
      rawStderr += chunk.toString('utf8');
    });

    child.on('close', (code) => {
      const cleanOut = opts.vault.redact(rawStdout).trim();
      const cleanErr = opts.vault.redact(rawStderr).trim();
      if (code === 0 && cleanOut) {
        const estTokens = Math.max(32, Math.round(cleanOut.length * 0.7));
        resolve({
          usedRealApi: true,
          source: 'local-cli',
          text: cleanOut,
          reasoning: '',
          toolCalls: [],
          tokens: estTokens,
          outputTokens: estTokens,
          estimatedOutput: true,
          latencyMs: Date.now() - started,
        });
      } else {
        resolve({
          usedRealApi: false,
          source: 'local-cli',
          text: cleanOut,
          reasoning: '',
          toolCalls: [],
          tokens: 0,
          latencyMs: Date.now() - started,
          error: cleanErr.slice(0, 180) || `CLI exited with code ${code ?? 1}`,
        });
      }
    });

    child.on('error', (err) => {
      resolve({
        usedRealApi: false,
        source: 'local-cli',
        text: '',
        reasoning: '',
        toolCalls: [],
        tokens: 0,
        latencyMs: Date.now() - started,
        error: opts.vault.redact(err.message),
      });
    });
  });
}

// Transport status and structured provider fields are the only retry
// signals. Messages are retained for diagnosis and never parsed as commands.
export function providerIssue(status: number, body: string) {
  // Payment was rejected before inference. This needs operator action even
  // when the body is HTML or contains a conflicting compatibility hint.
  if (status===402) return {
    deferred:true, failureCause:'environment' as const, retryable:false, outcomeUnknown:false,
    accessDenied:false, lowerTokens:false, withoutTools:false,
  };
  let code:unknown, param:unknown, type:unknown;
  try {
    const value = JSON.parse(body);
    const issue = value?.error ?? value;
    type = issue?.type;
    code = issue?.code ?? type;
    param = issue?.param;
  } catch { /* Plain text carries no machine-readable error code. */ }
  const accessDenied = code === 'model_not_found' || code === 'model_access_denied' || code === 'model_not_allowed';
  const context = code === 'context_length_exceeded' || code === 'max_tokens_exceeded';
  const lowerTokens = status === 400 && !accessDenied && (context || param === 'max_tokens' || param === 'max_completion_tokens');
  const withoutTools = !accessDenied && !lowerTokens && (status === 501 || ([400,422].includes(status) &&
    (param === 'tools' || param === 'tool_choice' || code === 'unsupported_tools' || code === 'tools_not_supported')));
  const outcomeUnknown = status === 408 || status === 504;
  // A gateway that has no usable account needs an operator or a quota
  // reset. An immediate retry against the same pool cannot repair it.
  const deferred = status === 503 && (type === 'no_available_account' || code === 'no_available_account');
  const retryable = !deferred && !outcomeUnknown && !accessDenied && ([425,429].includes(status) || (status >= 500 && status !== 501));
  const failureCause: import('../src/types/runtime').FailureCause = accessDenied ? 'model'
    : context ? 'context' : status === 401 || status === 403 ? 'permission'
    : outcomeUnknown || status >= 500 ? 'environment' : retryable || lowerTokens || withoutTools ? 'model' : 'unknown';
  return { accessDenied, lowerTokens, withoutTools, outcomeUnknown, retryable, failureCause, ...(deferred&&{deferred}) };
}

export async function streamModelCompletion(
  opts: StreamCompletionOptions,
): Promise<StreamCompletionResult> {
  const started = Date.now();
  const {
    provider,
    model,
    tools,
    vault,
    signal,
    onDelta,
    maxOutputTokens,
  } = opts;

  const configError = workBuddyConfigError(provider) ??
    (modelAllowed(provider, model.modelId) ? null : workBuddyModelError);
  if (configError) {
    return {
      usedRealApi: false, source: 'local-engine', text: '', reasoning: '',
      toolCalls: [], tokens: 0, latencyMs: 0, error: configError,
    };
  }

  if (provider.protocol === 'local-cli') {
    const bin = resolveLocalCliBinary(provider.baseUrl);
    if (!bin || (process.env.VITEST && process.env.FRANKENSTEIN_ENABLE_TEST_CLI !== '1')) {
      return {
        usedRealApi: false,
        source: bin ? 'local-cli' : 'local-engine',
        text: '',
        reasoning: '',
        toolCalls: [],
        tokens: 0,
        latencyMs: Date.now() - started,
      };
    }
    return runLocalCliCompletion(bin, opts, started);
  }

  const secret = vault.getSecret(provider.apiKeyRef);
  if (!secret) {
    return {
      usedRealApi: false,
      source: 'local-engine',
      text: '',
      reasoning: '',
      toolCalls: [],
      tokens: 0,
      latencyMs: Date.now() - started,
    };
  }

  const base = provider.baseUrl.trim().replace(/\/+$/, '');
  const messages = buildEffectiveMessages(opts);
  const hasTools = Boolean(tools && tools.length > 0);
  const allowedToolNames = hasTools ? new Set(tools!.map((t) => t.name)) : undefined;
  const xmlAddendum = hasTools ? buildXmlToolSystemAddendum(tools!) : '';

  const runAttempt = async (
    useNativeTools: boolean,
    tokenLimit: number,
  ): Promise<{
    retryWithoutTools?: boolean;
    retryLowerTokens?: number;
    result: StreamCompletionResult;
  }> => {
    let fullText = '';
    let fullReasoning = '';
    let inputTokens: number | undefined;
    let cachedInputTokens: number | undefined;
    let cacheCreationTokens: number | undefined;
    let outputTokens: number | undefined;
    const nativeToolCalls: ModelToolCall[] = [];
    let invalidToolBatch = false;
    const addNativeCall = (id: string, name: string, raw: string) => {
      const args = safeParseJsonObject(raw || '{}');
      if (!name || !args) { invalidToolBatch = true; return; }
      nativeToolCalls.push({ id, name, arguments: args });
    };
    let transportPending = false;
    let sawStreamError = false;
    let sawTerminalFrame = false;
    let finishReason: string | undefined;
    let stopReason: string | undefined;
    const responseModels = new Set<string>();
    let response: Response|undefined;
    const sseIdleTimeoutMs = process.env.VITEST ? 30_000 : 120_000;

    try {
      if (provider.protocol === 'anthropic-messages') {
        const { system, anthropicMessages } = serializeAnthropicPayload(
          messages,
          useNativeTools,
          xmlAddendum,
        );
        const payload: Record<string, unknown> = {
          model: model.modelId,
          max_tokens: tokenLimit,
          stream: true,
          system,
          messages: anthropicMessages,
        };
        if (useNativeTools && hasTools) {
          payload.tools = tools!.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          }));
        }

        transportPending = true;
        const res = await (opts.transport ?? fetch)(`${base}/messages`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': secret,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(payload),
          signal,
        });

        transportPending = false;
        if (!res.ok || !res.body) {
          const body = await readRedactedError(res, vault, 8192);
          const issue = providerIssue(res.status, body);
          return {
            retryLowerTokens: issue.lowerTokens && tokenLimit > 1 ? Math.floor(tokenLimit / 2) : undefined,
            retryWithoutTools: !!(useNativeTools && hasTools && issue.withoutTools),
            result: {
              usedRealApi:false, source:'local-engine', text:'', reasoning:'', toolCalls:[],
              tokens:0, latencyMs:Date.now() - started, error:`HTTP ${res.status}: ${body.slice(0,220)}`,
              accessDenied:issue.accessDenied, failureCause:issue.failureCause,
              outcomeUnknown:issue.outcomeUnknown, retryable:issue.retryable, deferred:issue.deferred, httpStatus:res.status,
            },
          };
        }

        const blockTools = new Map<number, { id: string; name: string; rawJson: string }>();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          transportPending = true;
          const { done, value } = await readChunkWithIdleTimeout(
            reader,
            sseIdleTimeoutMs,
            signal,
          );
          transportPending = false;
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (dataStr === '[DONE]') { sawTerminalFrame = true; continue; }
            if (!dataStr) continue;
            try {
              const parsed = JSON.parse(dataStr) as {
                type?: string;
                index?: number;
                message?: {
                  model?: string;
                  usage?: {
                    input_tokens?: number;
                    cache_read_input_tokens?: number;
                    cache_creation_input_tokens?: number;
                    output_tokens?: number;
                  };
                };
                usage?: { output_tokens?: number };
                content_block?: { type?: string; id?: string; name?: string };
                delta?: {
                  type?: string;
                  text?: string;
                  thinking?: string;
                  partial_json?: string;
                  stop_reason?: string;
                };
              };
              if (parsed.type === 'message_stop') sawTerminalFrame = true;
              if (parsed.type === 'message_delta' && typeof parsed.delta?.stop_reason === 'string')
                stopReason = parsed.delta.stop_reason;
              if (typeof parsed.message?.model === 'string') responseModels.add(parsed.message.model);
              if (parsed.type === 'error') {
                sawStreamError = true;
                void reader.cancel().catch(() => {});
                throw new Error('对话流返回错误，请检查模型权限、配额和网关状态。');
              }
              if (parsed.type === 'message_start' && parsed.message?.usage) {
                const usage = parsed.message.usage;
                cachedInputTokens = usage.cache_read_input_tokens;
                cacheCreationTokens = usage.cache_creation_input_tokens;
                // Normalize the disjoint counts to total input, as in Chat Completions.
                inputTokens = usage.input_tokens === undefined ? undefined
                  : usage.input_tokens + (cachedInputTokens ?? 0) + (cacheCreationTokens ?? 0);
                outputTokens = parsed.message.usage.output_tokens;
              }
              if (parsed.type === 'message_delta' && parsed.usage?.output_tokens) {
                outputTokens = parsed.usage.output_tokens;
              }
              if (
                parsed.type === 'content_block_start' &&
                parsed.content_block?.type === 'tool_use' &&
                typeof parsed.index === 'number'
              ) {
                blockTools.set(parsed.index, {
                  id: parsed.content_block.id || `tc-ant-${Date.now()}-${parsed.index}`,
                  name: parsed.content_block.name || '',
                  rawJson: '',
                });
              }
              if (parsed.delta?.thinking) {
                fullReasoning += parsed.delta.thinking;
                onDelta({ reasoning: parsed.delta.thinking });
              }
              if (parsed.delta?.text) {
                fullText += parsed.delta.text;
                onDelta({ text: parsed.delta.text });
              }
              if (
                parsed.delta?.partial_json &&
                typeof parsed.index === 'number' &&
                blockTools.has(parsed.index)
              ) {
                blockTools.get(parsed.index)!.rawJson += parsed.delta.partial_json;
              }
            } catch (err) {
              if (!(err instanceof SyntaxError)) throw err;
              // Ignore malformed keepalive SSE frames
            }
          }
        }

        for (const entry of blockTools.values()) {
          addNativeCall(entry.id, entry.name, entry.rawJson);
        }
      } else {
        const serializedMessages = serializeOpenAiMessages(
          messages,
          useNativeTools,
          xmlAddendum,
        );
        const payload: Record<string, unknown> = {
          model: model.modelId,
          stream: true,
          max_tokens: tokenLimit,
          messages: serializedMessages,
          ...(opts.flashReasoning && model.modelId === 'deepseek-flash' && isDirectDeepSeek(provider)
            ? opts.flashReasoning==='disabled' ? { thinking: { type: 'disabled' } } : {reasoning_effort:'low'}
            : {}),
        };
        if (useNativeTools && hasTools) {
          payload.tools = tools!.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            },
          }));
          payload.tool_choice = 'auto';
        }

        transportPending = true;
        const res = response = await (opts.transport ?? fetch)(`${base}/chat/completions`, {
          method: 'POST',
          redirect: isWorkBuddy(provider) ? 'error' : 'follow',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${secret}`,
          },
          body: JSON.stringify(payload),
          signal,
        });

        transportPending = false;
        if (!res.ok || !res.body) {
          const body = await readRedactedError(res, vault, 8192);
          const issue = providerIssue(res.status, body);
          return {
            retryLowerTokens: issue.lowerTokens && tokenLimit > 1 ? Math.floor(tokenLimit / 2) : undefined,
            retryWithoutTools: !!(useNativeTools && hasTools && issue.withoutTools),
            result: {
              usedRealApi:false, source:'local-engine', text:'', reasoning:'', toolCalls:[],
              tokens:0, latencyMs:Date.now() - started, error:`HTTP ${res.status}: ${body.slice(0,220)}`,
              accessDenied:issue.accessDenied, failureCause:issue.failureCause,
              outcomeUnknown:issue.outcomeUnknown, retryable:issue.retryable, deferred:issue.deferred, httpStatus:res.status,
            },
          };
        }

        const accTools = new Map<number, { id: string; name: string; rawArgs: string }>();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        while (true) {
          transportPending = true;
          const { done, value } = await readChunkWithIdleTimeout(
            reader,
            sseIdleTimeoutMs,
            signal,
          );
          transportPending = false;
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            if (dataStr === '[DONE]') { sawTerminalFrame = true; continue; }
            if (!dataStr) continue;
            try {
              const parsed = JSON.parse(dataStr) as {
                model?: string;
                error?: unknown;
                usage?: {
                  prompt_tokens?: number;
                  completion_tokens?: number;
                  prompt_cache_hit_tokens?: number;
                  prompt_tokens_details?: { cached_tokens?: number };
                };
                choices?: {
                  finish_reason?: string;
                  delta?: {
                    content?: string;
                    reasoning_content?: string;
                    tool_calls?: {
                      index?: number;
                      id?: string;
                      function?: { name?: string; arguments?: string };
                    }[];
                  };
                }[];
              };
              if (typeof parsed.model === 'string') responseModels.add(parsed.model);
              const reason = parsed.choices?.find(c => !!c.finish_reason)?.finish_reason;
              if (reason) {
                finishReason = reason;
                if (NORMAL_FINISH_REASONS.has(reason)) sawTerminalFrame = true;
              }
              if (parsed.error || parsed.choices?.some(c => c.finish_reason === 'error')) {
                sawStreamError = true;
                void reader.cancel().catch(() => {});
                throw new Error('对话流返回错误，请检查模型权限、配额和网关状态。');
              }
              if (parsed.usage) {
                if (typeof parsed.usage.prompt_tokens === 'number') {
                  inputTokens = parsed.usage.prompt_tokens;
                }
                if (typeof parsed.usage.completion_tokens === 'number') {
                  outputTokens = parsed.usage.completion_tokens;
                }
                const cached =
                  parsed.usage.prompt_tokens_details?.cached_tokens ??
                  parsed.usage.prompt_cache_hit_tokens;
                if (typeof cached === 'number') {
                  cachedInputTokens = cached;
                }
              }
              const delta = parsed.choices?.[0]?.delta;
              if (delta?.reasoning_content) {
                fullReasoning += delta.reasoning_content;
                onDelta({ reasoning: delta.reasoning_content });
              }
              if (typeof delta?.content === 'string') {
                fullText += delta.content;
                onDelta({ text: delta.content });
              }
              if (Array.isArray(delta?.tool_calls)) {
                for (let k = 0; k < delta.tool_calls.length; k += 1) {
                  const tc = delta.tool_calls[k];
                  const idx = typeof tc.index === 'number' ? tc.index : k;
                  const slot = accTools.get(idx) ?? {
                    id: tc.id || `tc-oai-${Date.now()}-${idx}`,
                    name: '',
                    rawArgs: '',
                  };
                  if (tc.id) slot.id = tc.id;
                  if (tc.function?.name) slot.name += tc.function.name;
                  if (tc.function?.arguments) slot.rawArgs += tc.function.arguments;
                  accTools.set(idx, slot);
                }
              }
            } catch (err) {
              if (!(err instanceof SyntaxError)) throw err;
              // Ignore non-JSON keepalive frames
            }
          }
        }

        const sortedKeys = Array.from(accTools.keys()).sort((a, b) => a - b);
        for (const key of sortedKeys) {
          const entry = accTools.get(key)!;
          addNativeCall(entry.id, entry.name, entry.rawArgs);
        }
      }

      // Extract any inline <think>...</think> blocks from content into reasoning
      const thinkSplit = extractInlineThinkBlocks(fullText);
      if (thinkSplit.extractedThink) {
        fullReasoning = [fullReasoning, thinkSplit.extractedThink]
          .filter(Boolean)
          .join('\n\n');
      }
      let finalText = thinkSplit.cleanedText;
      let finalToolCalls = nativeToolCalls;
      if (!useNativeTools && allowedToolNames && !invalidToolBatch && !nativeToolCalls.length) {
        const extracted = extractTextToolCalls(finalText, allowedToolNames);
        if (extracted.toolCalls.length > 0) {
          finalText = extracted.cleanText;
          finalToolCalls = extracted.toolCalls;
        }
      }

      const terminalFrame = sawTerminalFrame ||
        (finishReason !== undefined && NORMAL_FINISH_REASONS.has(finishReason));
      const abnormalReason =
        finishReason !== undefined && !NORMAL_FINISH_REASONS.has(finishReason)
          ? finishReason
          : stopReason !== undefined && !NORMAL_STOP_REASONS.has(stopReason)
            ? stopReason
            : undefined;
      const producedOutput = Boolean(invalidToolBatch || finalText.trim() || finalToolCalls.length || fullReasoning.trim());
      let truncatedInReasoning = false;
      if (!invalidToolBatch && !finalText.trim() && !finalToolCalls.length) {
        if (abnormalReason) {
          // The incomplete response below reports the truncation explicitly.
        } else if (fullReasoning.trim().length > 0) {
          truncatedInReasoning = true;
        } else {
          // A completed empty response is a known model failure. An interrupted
          // stream has no such guarantee and must be reconciled before retry.
          return {
            result: {
              usedRealApi: false, source: 'local-engine',
              text: '', reasoning: '', toolCalls: [],
              tokens: (inputTokens ?? 0) + (outputTokens ?? 0),
              inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens,
              responseModels: [...responseModels], verifiedRequestModel: verifiedFreeModel(response),
              latencyMs: Date.now() - started,
              error: terminalFrame ? '空响应，未收到有效文本或工具调用。' : '对话流缺少结束帧',
              failureCause: terminalFrame ? 'model' : 'environment',
              outcomeUnknown: !terminalFrame, retryable: terminalFrame,
            },
          };
        }
      }

      const estOut =
        outputTokens ??
        Math.max(
          32,
          Math.round(
            (fullText.length +
              fullReasoning.length +
              JSON.stringify(finalToolCalls).length) *
              0.7,
          ),
        );
      const totalTokens = (inputTokens ?? 0) + estOut;

      if (abnormalReason) {
        const field = finishReason !== undefined ? 'finish_reason' : 'stop_reason';
        return {
          result: {
            usedRealApi: true,
            source: 'cloud-api',
            text: finalText,
            responseModels: [...responseModels], verifiedRequestModel: verifiedFreeModel(response),
            incompleteStream: true,
            finishReason: abnormalReason,
            reasoning: fullReasoning,
            toolCalls: finalToolCalls,
            tokens: totalTokens,
            inputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            estimatedOutput: outputTokens === undefined,
            outputTokens: estOut,
            latencyMs: Date.now() - started,
            error: `响应未完整结束（${field}=${abnormalReason}）` +
              (producedOutput ? '，已产生的输出可能计费，结果待核对' : '，未产生可用输出'),
            failureCause: 'model',
            outcomeUnknown: producedOutput,
            retryable: !producedOutput,
            ...(truncatedInReasoning ? { truncatedInReasoning: true } : {}),
          },
        };
      }

      return {
        result: {
          usedRealApi: true,
          source: 'cloud-api',
          text: finalText,
          responseModels: [...responseModels], verifiedRequestModel: verifiedFreeModel(response),
          incompleteStream: !terminalFrame,
          reasoning: fullReasoning,
          toolCalls: invalidToolBatch ? [] : finalToolCalls,
          ...(invalidToolBatch && terminalFrame ? {
            error: '模型工具调用格式无效，整批操作未执行',
            invalidResponse: true, failureCause: 'model' as const, retryable: false,
          } : {}),
          tokens: totalTokens,
          inputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          estimatedOutput: outputTokens === undefined,
          outputTokens: estOut,
          latencyMs: Date.now() - started,
          ...(truncatedInReasoning ? { truncatedInReasoning: true } : {}),
        },
      };
    } catch (err) {
      if (
        !transportPending && !sawStreamError && !signal.aborted &&
        fullReasoning.trim().length >= 200 &&
        !fullText.trim() &&
        nativeToolCalls.length === 0
      ) {
        const estOut = outputTokens ?? Math.max(64, Math.round(fullReasoning.length * 0.7));
        return {
          result: {
            usedRealApi: true,
            source: 'cloud-api',
            text: '',
            reasoning: fullReasoning,
            toolCalls: [],
            tokens: (inputTokens ?? 0) + estOut,
            inputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            estimatedOutput: outputTokens === undefined,
            outputTokens: estOut,
            latencyMs: Date.now() - started,
            truncatedInReasoning: true,
          },
        };
      }
      return {
        result: {
          usedRealApi: false,
          source: 'local-engine',
          text: fullText,
          reasoning: fullReasoning,
          toolCalls: [],
          tokens: (inputTokens ?? 0) + (outputTokens ?? 0),
          inputTokens, outputTokens, cachedInputTokens, cacheCreationTokens,
          latencyMs: Date.now() - started,
          error: vault.redact(err instanceof Error ? err.message : String(err)),
          failureCause: transportPending ? 'environment' : 'unknown',
          outcomeUnknown: transportPending,
          responseModels: [...responseModels], verifiedRequestModel: verifiedFreeModel(response),
          retryable: false,
        },
      };
    }
  };

  let useNative = hasTools && model.capabilities.toolCalls;
  let currentTokenLimit = fitOutput(model, projectedInput(messages, tools), maxOutputTokens);

  for (let attempt = 0; attempt < 5 && !signal.aborted; attempt += 1) {
    const res = await runAttempt(useNative, currentTokenLimit);
    if (res.retryLowerTokens && res.retryLowerTokens < currentTokenLimit) {
      currentTokenLimit = res.retryLowerTokens;
      continue;
    }
    if (res.retryWithoutTools && useNative) {
      useNative = false;
      continue;
    }
    return res.result;
  }

  return {
    usedRealApi: false,
    source: 'local-engine',
    text: '',
    reasoning: '',
    toolCalls: [],
    tokens: 0,
    latencyMs: Date.now() - started,
    error: 'aborted',
  };
}
