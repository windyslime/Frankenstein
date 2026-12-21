import type { ModelConfig } from '../src/types/domain';
import type { ChatMessage, StreamCompletionResult } from './adapters';
import type { ToolDefinition } from './tools';
import { piLimits as developmentLimits } from './piLimits.generated';

// The installed client discovers limits from its configured catalog. The
// unfiltered research snapshot is used only by the development host.
declare const __FRANKENSTEIN_BETA__: boolean;
const piLimits:typeof developmentLimits =
  typeof __FRANKENSTEIN_BETA__ !== 'undefined' && __FRANKENSTEIN_BETA__ ? {} : developmentLimits;

type ModelRef = Pick<ModelConfig, 'providerId' | 'modelId'>;
type Model = ModelRef & Partial<Pick<ModelConfig, 'maxContextTokens' | 'effectiveContextTokens' | 'defaultContextTokens' | 'maxOutputTokens'>>;
type Limits = readonly [number, number];

// Custom gateways can expose a native model ID without the original provider.
// Don't guess between conflicting limits for an ambiguous model name.
const shared = new Map<string, Limits | null>();
for (const [key, limits] of Object.entries(piLimits)) {
  const name = key.slice(key.indexOf(':') + 1);
  const prev = shared.get(name);
  shared.set(name, prev === undefined || (prev && prev[0] === limits[0] && prev[1] === limits[1]) ? limits : null);
}

export function positiveTokens(value: unknown): number | undefined {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function piProfile({ providerId, modelId }: ModelRef) {
  const name = modelId.trim().toLowerCase();
  const exact = piLimits[providerId.toLowerCase() + ':' + name];
  if (exact) return exact;
  const vendor = name.startsWith('minimax-') ? 'minimax' : name.startsWith('glm-') ? 'zai' :
    name.startsWith('deepseek-') ? 'deepseek' : name.startsWith('claude-') ? 'anthropic' :
    name.startsWith('gpt-') ? 'openai' : undefined;
  return (vendor && piLimits[vendor + ':' + name]) || shared.get(name) || undefined;
}

// Defaults for models with no metadata come from Pi's custom provider composer.
export function maximumOutput(model: Model) {
  return positiveTokens(model.maxOutputTokens) ?? piProfile(model)?.[1] ?? 16_384;
}

export function modelContext(model: Model) {
  const configured = positiveTokens(model.effectiveContextTokens);
  const known = piProfile(model)?.[0];
  const stored = positiveTokens(model.maxContextTokens);
  // Older direct DeepSeek entries were saved with the custom-provider placeholder
  // even after the effective window was updated to the full native window.
  const stale = model.providerId === 'deepseek' && stored === 128_000 && known !== undefined &&
    known > stored && configured === known;
  const size = stale ? known : stored ?? known ?? configured ?? 128_000;
  return Math.min(size,configured??size,positiveTokens(model.defaultContextTokens)??size);
}

// Pi 1.10 reserves 15% of the estimated input, with 4096 tokens of headroom.
// Its 32K threshold only applies near a full window, never as a global ceiling.
export function fitOutput(model: Model, input: number, requested?: number) {
  const free = modelContext(model) - Math.ceil(input);
  const room = free - Math.max(4096, Math.ceil(input * 0.15));
  const available = room >= 32_768 ? room : Math.min(32_768, free - 4096);
  const desired = positiveTokens(requested) ?? maximumOutput(model);
  return Math.max(1, Math.min(desired, positiveTokens(model.maxOutputTokens) ?? Infinity, available));
}

type Reply = Pick<StreamCompletionResult, 'text' | 'reasoning' | 'toolCalls' | 'inputTokens' | 'outputTokens' |
  'estimatedOutput' | 'incompleteStream' | 'error'>;

// A completed reply measures its whole prefix. Input counts are already
// normalized to include caches by both transports. Never add them twice.
export function assistantTurn(reply: Reply, includeReasoning = false): Extract<ChatMessage, {role:'assistant'}> {
  const message: Extract<ChatMessage, {role:'assistant'}> = {role:'assistant', content: reply.text};
  if (includeReasoning && reply.reasoning) message.reasoning = reply.reasoning;
  if (reply.toolCalls.length) message.toolCalls = reply.toolCalls;
  const { inputTokens: input, outputTokens: output } = reply;
  if (!reply.estimatedOutput && !reply.incompleteStream && !reply.error &&
      input !== undefined && Number.isSafeInteger(input) && input >= 0 &&
      output !== undefined && Number.isSafeInteger(output) && output >= 0) {
    message.contextTokens = positiveTokens(input + output);
  }
  return message;
}

// Pi's content projection uses a fixed image allowance instead of the
// length of the base64 encoding. Budgeting uses the same unit.
export const projectedImageChars = 4800;

export function projectedInput(messages: ChatMessage[], tools?: ToolDefinition[]) {
  let n = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.contextTokens) return n + m.contextTokens;
    let chars = m.content.length;
    if (m.role === 'user') chars += (m.imageDataUrls?.length ?? 0) * projectedImageChars;
    if (m.role === 'assistant') {
      chars += m.reasoning?.length ?? 0;
      for (const c of m.toolCalls ?? []) chars += c.name.length + JSON.stringify(c.arguments).length;
    }
    n += Math.ceil(chars / 3.5);
  }
  return n + (tools?.length ? Math.ceil(JSON.stringify(tools).length / 3.5) : 0);
}
