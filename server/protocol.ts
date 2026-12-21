import { textEdits } from './textEdits';
import type { AnatomicalSlotId, TaskRecord } from '../src/types/domain';
import type { ModelToolCall, ToolDefinition } from './tools';
import type { ChatMessage, StreamCompletionResult } from './adapters';
import { safePath } from './snapshots';
import { digest } from './runStore';
import path from 'node:path';

/** A response-only form carries data and grants no execution capability. */
export interface ResponseForm {
  tool: ToolDefinition;
  /** Only advisory reports can be missing. A missing report is never an approval. */
  advisory?: true;
  read: (calls: ModelToolCall[], text: string, root: string) => string;
}

type Status = 'requested' | 'returned' | 'rejected';
export interface AgentEnvelope {
  version: 1;
  taskId: string;
  runId: string;
  agentId: AnatomicalSlotId;
  parentTaskId: string | null;
  requirementVersion: number;
  attemptId: string;
  candidateId: string | null;
  workspaceRevision: string;
  input: { digest: string; sources: string[] };
  tools?: string[];
  expectedOutput: 'readings' | 'plan' | 'artifacts' | 'verification' | 'verdict' | 'advice';
  constraints: string[];
  dependencies: string[];
  acceptanceCriteria: string[];
  evidence: string[];
  errors: string[];
  confidence: number | null;
  cost: number | null;
  status: Status;
}

const plain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const validId = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length < 512;
export function textList(v: unknown, max = 128): v is string[] {
  return Array.isArray(v) && v.length <= max && v.every(s => typeof s === 'string' && s.trim() && s.length <= 16000);
}

export function validateEnvelope(value: unknown): asserts value is AgentEnvelope {
  if (!plain(value) || value.version !== 1 ||
      ![value.taskId, value.runId, value.attemptId, value.workspaceRevision].every(validId) ||
      !['head','torso','legs','eyes','chest','left_arm','right_arm','throat'].includes(String(value.agentId)) ||
      !(value.parentTaskId === null || validId(value.parentTaskId)) ||
      !(value.candidateId === null || validId(value.candidateId)) ||
      !Number.isSafeInteger(value.requirementVersion) || Number(value.requirementVersion) < 1 ||
      !plain(value.input) || !textList(value.input.sources, 512) || !/^[a-f0-9]{64}$/.test(String(value.input.digest)) ||
      (value.tools !== undefined && !textList(value.tools, 64)) ||
      !['readings','plan','artifacts','verification','verdict','advice'].includes(String(value.expectedOutput)) ||
      ![value.constraints, value.acceptanceCriteria, value.dependencies, value.evidence, value.errors].every(v => textList(v, 2048)) ||
      !(value.confidence === null || (Number.isFinite(value.confidence) && Number(value.confidence) >= 0 && Number(value.confidence) <= 1)) ||
      !(value.cost === null || (Number.isFinite(value.cost) && Number(value.cost) >= 0)) ||
      !['requested','returned','rejected'].includes(String(value.status))) throw new Error('Agent 通信协议校验失败');
}

// The transport envelope is local. In particular no author, run or model
// identifier, ranking or prior review is prepended to the blind judge's prompt.
export function envelope(task: TaskRecord, agentId: AnatomicalSlotId, operation: string,
  input: unknown, result?: StreamCompletionResult, cost: number | null = null,
  sources?: string[], executionId?: string, tools?: string[]): AgentEnvelope {
  const board = task.runtime!;
  const blind = operation.startsWith('blind/');
  const candidateId = /^(blind|history|regression)\//.test(operation) ? operation.split('/')[1] : executionId ?? null;
  const checkpoint = candidateId && board.checkpoints.filter(c => c.candidateId === candidateId).at(-1);
  const defaultSources = blind ? ['request','artifact','verification']
    : [board.requirement ? 'requirement/'+board.requirementVersion : 'request'];
  const packet: AgentEnvelope = {
    version: 1, taskId: task.id, runId: board.runId, agentId, parentTaskId: null,
    requirementVersion: board.requirementVersion, attemptId: operation, candidateId,
    workspaceRevision: checkpoint ? checkpoint.workspaceRevision : board.workspaceRevision,
    input: { digest: digest(input), sources: (sources && sources.length ? sources : defaultSources).slice(0,512) },
    ...(tools?.length ? { tools: tools.slice(0, 64) } : {}),
    expectedOutput: board.state === 'Understanding' ? 'readings' : operation.startsWith('plan/') ? 'plan' :
      agentId === 'torso' ? 'verdict' : agentId === 'legs' ? 'verification' :
      agentId.endsWith('_arm') ? 'artifacts' : 'advice',
    acceptanceCriteria: board.requirement?.acceptance.map(c => c.id) ?? [],
    constraints: [...(board.requirement?.intent.constraints ?? []),
      ...Object.entries(board.requirement?.constraints ?? {}).map(([key, value]) => key + '=' + value)],
    dependencies: blind ? [] : board.nodes.filter(n => n.owner === agentId).flatMap(n => n.dependencies),
    evidence: checkpoint ? [checkpoint.id] : [], errors: result?.error ? [result.error.slice(0, 400)] : [],
    status: !result ? 'requested' : result.error ? 'rejected' : 'returned', cost,
    confidence: result ? confidenceOf(result.text) : null,
  };
  validateEnvelope(packet);
  return packet;
}

export function confidenceOf(text: string) {
  try {
    const value: unknown = JSON.parse(text);
    if (plain(value) && typeof value.confidence === 'number' && Number.isFinite(value.confidence) &&
        value.confidence >= 0 && value.confidence <= 1) return value.confidence;
  } catch { /* Free prose is never assigned a synthetic confidence. */ }
  return null;
}

// Explicit opt-in for non-executable JSON data. Never treat a schema
// without a type, or a generic object, as unconstrained tool arguments.
export const exampleValueSchema = Object.freeze({
  anyOf: ['string', 'boolean', 'number', 'array', 'object', 'null'].map(type => ({ type })),
});

export function exampleValue(value: unknown): boolean {
  const visit = (v: unknown, depth: number): boolean => {
    if (depth > 16) return false;
    if (v === null || typeof v === 'boolean') return true;
    if (typeof v === 'string') return v.length <= 4000;
    if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER;
    if (Array.isArray(v)) return v.length <= 4000 && v.every(x => visit(x,depth+1));
    return plain(v) && Object.values(v).every(x => visit(x,depth+1));
  };
  return visit(value,0) && JSON.stringify(value).length <= 4000;
}

function conforms(value: unknown, schema: unknown, depth = 0): boolean {
  if (!plain(schema) || depth > 6) return false;
  if (schema === exampleValueSchema) return exampleValue(value);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
  if (schema.type === 'string') return typeof value === 'string' && value.length <= 2_000_000 && !value.includes('\0');
  if (schema.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (schema.type === 'integer') return Number.isSafeInteger(value);
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'array') return Array.isArray(value) && value.length <= 128 &&
    value.every(item => conforms(item, schema.items, depth + 1));
  if (schema.type !== 'object' || !plain(value) || !plain(schema.properties)) return false;
  const properties = schema.properties;
  if (Array.isArray(schema.required) && !schema.required.every(k => Object.hasOwn(value, k))) return false;
  return Object.entries(value).every(([k,v]) => Object.hasOwn(properties,k) && conforms(v, properties[k], depth + 1));
}

// Models sometimes echo the absolute workspace path shown in their context
// even though tool schemas ask for a relative path. Accept that spelling only
// when it resolves inside the workspace; it is equivalent to the relative
// path and all traversal, symlink and allowed-file checks still apply.
export function normalizeToolArguments(
  call: ModelToolCall,
  root: string,
  sourceRoot?: string,
): ModelToolCall {
  if (!plain(call.arguments)) return call;
  const roots = [path.resolve(root)];
  if (sourceRoot) {
    const sourceAbs = path.resolve(sourceRoot);
    if (sourceAbs !== roots[0]) roots.push(sourceAbs);
  }
  const args: Record<string, unknown> = { ...call.arguments };
  let changed = false;
  for (const key of ['path', 'saveAsFile', 'entryPath', 'screenshotPath']) {
    const value = args[key];
    if (typeof value !== 'string' || !path.isAbsolute(value.trim())) continue;
    for (const candidateRoot of roots) {
      const rel = path.relative(candidateRoot, path.resolve(value.trim()));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      args[key] = rel.split(path.sep).join('/');
      changed = true;
      break;
    }
  }
  return changed ? { ...call, arguments: args } : call;
}

export function allowedCall(
  call: ModelToolCall,
  tools: ToolDefinition[],
  root: string,
  allowedFiles?: string[],
  sourceRoot?: string,
) {
  const normalized = normalizeToolArguments(call, root, sourceRoot);
  const spec = tools.find(t => t.name === normalized.name);
  if (!spec || !validId(normalized.id) || !conforms(normalized.arguments, spec.parameters)) return false;
  const args = normalized.arguments;
  const writing = ['write_file','edit_file','write_deliverable'].includes(call.name);
  for (const value of [args.path, args.saveAsFile]) {
    if (value === undefined) continue;
    if (typeof value !== 'string' || !safePath(root, value.trim())) return false;
    if (writing && allowedFiles && !allowedFiles.includes(value.trim())) return false;
  }
  if (normalized.name === 'search_files' && (typeof args.pattern !== 'string' || args.pattern.length > 300)) return false;
  if (normalized.name === 'edit_file' && !textEdits(args)) return false;
  return true;
}

export function validateResult(result: StreamCompletionResult, tools?: ToolDefinition[]) {
  const invalidUsage = [result.tokens, result.outputTokens, result.inputTokens, result.cachedInputTokens,
    result.cacheCreationTokens, result.latencyMs].some(n => n !== undefined && (!Number.isFinite(n) || n < 0));
  if (invalidUsage) {
    for (const key of ['inputTokens','outputTokens','cachedInputTokens','cacheCreationTokens'] as const) {
      const n=result[key];
      if (n!==undefined && (!Number.isSafeInteger(n) || n<0)) delete result[key];
    }
    if (!Number.isFinite(result.latencyMs) || result.latencyMs<0) result.latencyMs=0;
    if (!Number.isSafeInteger(result.tokens) || result.tokens<0)
      result.tokens=(result.inputTokens ?? 0)+(result.outputTokens ?? 0);
  }
  if (result.error || !result.usedRealApi) return;
  if (typeof result.text !== 'string' || !Array.isArray(result.toolCalls) || result.toolCalls.length > 32 ||
      result.toolCalls.some(c => !plain(c) || !validId(c.id) || !validId(c.name) || !plain(c.arguments)) ||
      new Set(result.toolCalls.map(c => c.id)).size !== result.toolCalls.length ||
      (!tools?.length && result.toolCalls.length > 0) ||
      invalidUsage) {
    result.error = '模型响应格式不符合协议';
    result.invalidResponse = true;
    result.failureCause = 'model';
    result.retryable = false;
    result.usedRealApi = false;
    result.toolCalls = [];
    result.text = '';
  }
}

export function publicMessages(messages: ChatMessage[] | undefined) {
  return messages?.map(m => {
    if (m.role !== 'assistant') return m;
    const { contextTokens, reasoning, ...publicTurn } = m;
    return publicTurn;
  });
}
