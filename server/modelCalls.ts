import {freeModel} from './freeChannel';
import { structuralStep } from './programming';
import { ProviderUnavailable, RunFailure } from './failures';
import { setTimeout as delay } from 'node:timers/promises';
import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import { isDirectDeepSeek } from '../src/data/availableModels';
import { estimateUsage, priceLabel } from '../src/services/pricing';
import type {
    AnatomicalSlotId, ModelConfig, ProviderConfig, TaskRecord
} from '../src/types/domain';
import type { RoleRequestAudit, RoleRequestIsolation } from '../src/types/runtime';
import {
    type ChatMessage,
    type StreamCompletionResult,
    buildEffectiveMessages,
    streamModelCompletion,
} from './adapters';
import { fitOutput, projectedInput } from './modelLimits';
import {
    getToolsForRole
} from './tools';

import { assertProjectRevision, contextWindow, estimateRequest, recordSources } from './context';
import { envelope, publicMessages, validateResult } from './protocol';
import { digest } from './runStore';
import { nowTimeStr, isSlotPinned, slotRoleKey } from './routing';
import { syncRoleUsage } from './roleContext';
import type { AgentRuntime } from './agentRuntime';

export interface ModelIdentityCheck {
  unconfirmed: boolean;
  missing: boolean;
  mismatch: boolean;
  observed: string[];
}

// A provider may echo a different model id (silent substitution) or omit it
// (some local gateways and proxies). Compare against what was requested
// instead of attributing the response to the requested model by default.
export function modelIdentity(model: ModelConfig, responseModels?: string[], verifiedRequestModel?:string): ModelIdentityCheck {
  const observed = (responseModels ?? []).filter(m => typeof m === 'string' && m.trim());
  const confirmed = observed.length === 1 && (observed[0] === model.modelId ||
    (model.id===freeModel && verifiedRequestModel===model.modelId && observed[0]==='hy4-flash-free'));
  return { unconfirmed: !confirmed, missing: observed.length === 0, mismatch: observed.length > 0 && !confirmed, observed };
}

// Capture each completed call before the next checkpoint. A turn may pause,
// switch models, or end early after a tool, with no final execution event.
export function recordUsage(this: AgentRuntime, task: TaskRecord, slotId: AnatomicalSlotId, model: ModelConfig, res: StreamCompletionResult, operation?: string, estimatedInput?: number, candidateId?: string, reservedCostCny?: number) {
  if (!res.outcomeUnknown && !res.usedRealApi && !res.tokens && !res.inputTokens && !res.outputTokens && !res.invalidResponse) return 0;
  const slot = ANATOMICAL_SLOTS.find(s => s.id === slotId)!;
  const estimate = estimateUsage(model, res);
  const identity = modelIdentity(model, res.responseModels,res.verifiedRequestModel);
  // Evaluation has always refused unconfirmed identities. A normal run still
  // records the observation: a mismatch is excluded from cost accounting and
  // warned about, while a gateway that omits the model keeps its priced usage
  // (many local proxies and existing fixtures do this) but is marked unconfirmed.
  const identityUnconfirmed = this.requireModelIdentity ? identity.unconfirmed
    : identity.unconfirmed && res.usedRealApi;
  const excludeIdentity = this.requireModelIdentity ? identity.unconfirmed : identity.mismatch && res.usedRealApi;
  if (res.outcomeUnknown || excludeIdentity) {
    estimate.excluded.push(model.name + (res.outcomeUnknown ? ' · 请求结果待核对'
      : identity.mismatch ? ' · 响应模型与请求不符' : ' · 响应模型未确认'));
    estimate.free = false;
    if(task.runtime?.channel)estimate.costCny=null;
  }
  const identityNote = identityUnconfirmed
    ? identity.missing
      ? `响应未标识模型（身份未确认，请求 ${model.modelId}）`
      : `响应模型 ${identity.observed.join(' / ')} 与请求 ${model.modelId} 不符（身份未确认）`
    : '';
  if (identityUnconfirmed && task.runtime) {
    const warning = identity.missing
      ? `${model.name} 的响应未标识模型，模型身份未确认（请求 ${model.modelId}）`
      : `${model.name} 的响应模型 ${identity.observed.join(' / ')} 与请求 ${model.modelId} 不符，模型身份未确认`;
    const warnings = (task.runtime.warnings ??= []);
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  const event = {
    seq: task.ledger.length + 1,
    time: nowTimeStr(),
    actor: task.mode === 'shangyang' ? slot.shangyangRoleTitle ?? slot.roleTitle : slot.roleTitle,
    slotId,
    model: model.name, candidateId, latencyMs: res.latencyMs,
    responseModels: res.responseModels, outcomeUnknown: res.outcomeUnknown, identityUnconfirmed,
    type: 'usage' as const, inputTokens: res.inputTokens, outputTokens: res.outputTokens,
    cachedInputTokens: res.cachedInputTokens, cacheCreationTokens: res.cacheCreationTokens,
    modelId: model.id, modelVersion: model.version, providerId: model.providerId, estimatedInput, estimatedOutput: res.estimatedOutput, runId: task.runtime?.runId, operation,
    detail: [
      `第 ${task.turnCount} 轮 · ${model.name}（${model.providerName}）`,
      `输入 ${res.inputTokens ?? '未知'}`,
      res.cachedInputTokens ? `其中缓存命中 ${res.cachedInputTokens}` : '',
      res.cacheCreationTokens ? `其中缓存写入 ${res.cacheCreationTokens}` : '',
      `输出${res.estimatedOutput ? '约' : ''} ${res.outputTokens ?? '未知'} token`,
      `每百万 token ${priceLabel(model)}`,
      identityNote,
    ].filter(Boolean).join(' · '),
    tokens: res.tokens,
    ...estimate,
    ...(reservedCostCny!==undefined && estimate.costCny===null && {reservedCostCny}),
  };
  task.ledger.push(event);
  if (estimate.costCny !== null) task.spentCny += estimate.costCny;
  syncRoleUsage(task);
  if (!operation || !task.runtime) this.db.appendAuditEvent(task.id, event);
  return estimate.excluded.length ? null : estimate.costCny;
}

const BLIND_SOURCE = /^(?:request|requirement|acceptance|criteria|artifact|verification|evidence|screenshots?|images?)(?:\/|$)/;

function isolationOf(operation: string): RoleRequestIsolation {
  return operation.startsWith('blind/') ? 'blind'
    : operation.startsWith('history/') ? 'history'
      : operation.startsWith('regression/') ? 'regression' : 'shared';
}

// Sources shown in the role panel are exactly the labels carried by the call
// envelope. Blind review is deliberately restricted to the current request,
// criteria and evidence; a future caller cannot smuggle history or identity in.
function requestSources(task: TaskRecord, operation: string, sources?: string[]) {
  const fallback = operation.startsWith('blind/')
    ? ['request', 'artifact', 'verification']
    : [task.runtime?.requirement ? 'requirement/' + task.runtime.requirementVersion : 'request'];
  const merged = [...new Set((sources && sources.length ? sources : fallback)
    .map(source => source.trim()).filter(Boolean))].slice(0, 128);
  if (operation.startsWith('blind/')) for (const source of merged)
    if (!BLIND_SOURCE.test(source)) throw new RunFailure('permission', '盲审请求包含禁止的来源：' + source.slice(0, 80));
  return merged;
}

interface RoleRequestDraft {
  id: string;
  roleKey: string;
  slotId: AnatomicalSlotId;
  roleTitle: string;
  operation: string;
  modelId: string;
  modelName: string;
  sources: string[];
  tools: string[];
  candidateId?: string;
  isolation: RoleRequestIsolation;
}

function beginRoleRequest(task: TaskRecord, draft: RoleRequestDraft): void {
  const list = task.runtime?.roleRequests;
  if (!list || !draft.id) return;
  const existing = list.find(entry => entry.id === draft.id);
  if (existing) {
    const attempts = existing.attempts + 1;
    Object.assign(existing, draft, { state: 'requested' as const, attempts, at: new Date().toISOString() });
    return;
  }
  list.push({
    ...draft, at: new Date().toISOString(), state: 'requested', attempts: 1, tokens: 0, costCny: null,
  });
}

function finishRoleRequest(task: TaskRecord, id: string | undefined, state: RoleRequestAudit['state'],
  tokens: number, costCny: number | null): void {
  if (!id) return;
  const entry = task.runtime?.roleRequests?.find(item => item.id === id);
  if (entry) Object.assign(entry, { state, tokens, costCny });
}

export async function completeForSlot(this: AgentRuntime,
  task: TaskRecord,
  slotId: AnatomicalSlotId,
  primary: { model: ModelConfig; provider: ProviderConfig },
  opts: {
    itemId: string;
    operation?: string;
    sources?: string[];
    candidateId?: string;
    roleTitle?: string;
    iterationEffort?: 'low';
    advisoryReport?: true;
    resetDelta?: () => void;
    requireResponse?: boolean;
    systemPrompt: string;
    userPrompt?: string;
    messages?: ChatMessage[];
    imageDataUrls?: string[];
    tools?: ReturnType<typeof getToolsForRole>;
    cwd?: string;
    signal: AbortSignal;
    maxOutputTokens?: number;
    onDelta: (delta: { text?: string; reasoning?: string }) => void;
  },
  allowBackup = true,
): Promise<{
  res: StreamCompletionResult;
  usedModel: ModelConfig;
  usedProvider: ProviderConfig;
  costCny: number | null;
}> {
  const { itemId, resetDelta, requireResponse, operation, sources, candidateId: executionId,
    roleTitle: requestedRoleTitle, iterationEffort, advisoryReport, ...request } = opts;
  const candidateId = operation && /^(blind|history|regression)\//.test(operation)
    ? operation.split('/')[1] : executionId;
  const operationName = operation ?? requestedRoleTitle ?? slotId;
  const auditSources = requestSources(task, operationName, sources);
  const auditTools = [...new Set((request.tools ?? []).map(tool => tool.name))].slice(0, 64);
  const slotMeta = ANATOMICAL_SLOTS.find(item => item.id === slotId)!;
  const roleTitle = requestedRoleTitle ?? (task.mode === 'shangyang'
    ? slotMeta.shangyangRoleTitle ?? slotMeta.roleTitle : slotMeta.roleTitle);
  const isolation = isolationOf(operationName);
  const card = task.stream.find(item => item.id === itemId)!;
  const run = this.activeRuns.get(task.id)!;
  const previousText = card.content;
  const previousReasoning = card.reasoningText;
  let pair = primary;
  let costCny: number | null = 0;
  let latencyMs = 0;
  let tokens = 0;
  // Only repeat the outstanding inference. Earlier tool results stay in messages.
  for (let attempt = 0; ; attempt++) {
    await run.checkpoint();
    if (this.requireModelIdentity && task.ledger.some(e => e.identityUnconfirmed && e.runId === task.runtime?.runId))
      throw new RunFailure('model', '评测模型身份不符，已停止后续调用');
    opts.signal.throwIfAborted();
    if (task.runtime?.providerId && pair.provider.id !== task.runtime.providerId)
      throw new RunFailure('permission', '当前模型不符合指定服务商限制，未发送需求');
    const journal = this.db.runs;
    const runId = task.runtime?.runId;
    if (runId) journal.assertSettled(runId);
    const key = operation && runId ? 'model/' + operation + '/' + pair.model.id : '';
    const auditId = key;
    const auditDraft: RoleRequestDraft | undefined = auditId ? {
      id: auditId, roleKey: slotRoleKey(slotId), slotId, roleTitle, operation: operationName,
      modelId: pair.model.id, modelName: pair.model.name, sources: auditSources, tools: auditTools,
      candidateId, isolation,
    } : undefined;
    const prior = key && runId ? journal.operation<StreamCompletionResult>(runId, key) : undefined;
    if(this.engineOptions.channel && prior?.state!=='done') {
      if(!run.free) throw new RunFailure('permission','仅允许已验证的 HY4 Flash 免费版。未配置时只能执行本地检查。');
      try {
        pair={...pair,model:await run.free.authorize(pair.provider,pair.model,opts.signal)};
      } catch {
        opts.signal.throwIfAborted();
        // No model operation was opened. Preserve the execution cursor and
        // stop every lane, without charging the author a repair attempt.
        throw new ProviderUnavailable('未能核对 HY4 Flash 免费状态、期限、可用额度或模型身份。已暂停，核实渠道后可继续。');
      }
    }
    // Keep routing and reasoning separate. Only explicitly marked steps
    // may request a different effort. A blind decision always keeps the
    // provider default and every override is part of the request digest.
    const directFlash=!!runId && pair.model.modelId==='deepseek-flash' && isDirectDeepSeek(pair.provider);
    const quickEdit = directFlash && task.runtime?.executionPath==='solo' &&
      operation?.startsWith('execute/1/main/') && journal.get<boolean>(runId,'quickEdit')===true;
    const boundedReading = directFlash &&
      (operation==='alignment/extract' || operation==='alignment/review' || operation==='verification/design') &&
      journal.get<boolean>(runId,'boundedReading')===true;
    const focusedIteration = directFlash && iterationEffort==='low' &&
      (operation?.startsWith('execute/') || operation?.startsWith('integration/') ||
        operation==='plan/0' || operation==='review-plan' || operation==='design/mechanism' || operation==='design/alternative');
    const projectForm = directFlash && structuralStep(operationName) &&
      journal.get<number>(runId,'projectProtocol')===1;
    const flashReasoning = quickEdit || directFlash && operation?.startsWith('workspace/') ? 'disabled' as const : boundedReading || focusedIteration || projectForm ? 'low' as const : undefined;
    const modelInput = [
      pair.model.modelId, pair.provider.baseUrl, task.runtime?.requirementVersion, slotId,
      request.systemPrompt, request.userPrompt, publicMessages(request.messages),
      request.tools, request.imageDataUrls?.map(digest),
      ...(flashReasoning==='disabled' ? [{thinking:'disabled'}] : flashReasoning==='low' ? [{reasoning_effort:'low'}] : []),
    ];
    if (advisoryReport && prior?.state === 'failed' && prior.result?.rejectedReportDigest) {
      if (prior.result.rejectedReportDigest !== digest(modelInput))
        throw new RunFailure('conflict','审查报告与原始资料不一致');
      return {res: prior.result, usedModel: pair.model, usedProvider: pair.provider, costCny: 0};
    }
    let quota: ReturnType<typeof run.budget.reserve> | undefined;
    let estimate: number | undefined;
    let res:StreamCompletionResult;
    let refusal:ProviderUnavailable|undefined;
    let opened=false;
    let dispatched=false;
    // Replays need no network capacity. A queued request has neither a
    // reservation nor an ambiguous journal entry if the user stops it.
    const pause=run.pauseSignal;
    let release:(()=>void)|undefined;
    try {
      if (prior?.state!=='done') {
        run.checkProvider(pair.provider.id);
        const signal=AbortSignal.any([opts.signal,run.controller.signal,pause]);
        try {release=await this.modelQueue.acquire(pair.model,signal);}
        catch(error) {if (!pause.aborted) throw error;}
      }
      opts.signal.throwIfAborted();
      run.controller.signal.throwIfAborted();
      if (pause.aborted) {attempt--;continue;}
      if (runId) journal.assertSettled(runId);
      if (!prior || prior.state !== 'done') {
        run.checkProvider(pair.provider.id);
        if (!Number.isFinite(task.budgetCny) || !Number.isFinite(task.spentCny) || task.spentCny < 0 ||
            task.spentCny >= task.budgetCny) throw new RunFailure('budget', '本任务费用预算已耗尽');
      }
      if (operation?.startsWith('plan/') && prior?.state!=='done') assertProjectRevision(task);
      const attemptRequest = { ...request, flashReasoning };
      if (key && prior?.state !== 'done') {
        const messages=buildEffectiveMessages(request);
        estimate = estimateRequest(messages,request.tools);
        const input = projectedInput(messages, request.tools);
        if (input >= contextWindow(pair.model)) throw new RunFailure('context', '模型剩余上下文不足，已保留完整需求并停止发送');
        if(task.preferences?.tokenLimit&&operation?.startsWith('execute/')){
          const pending=run.budget.pendingTokens(estimate,AbortSignal.any([opts.signal,run.controller.signal,pause]));
          if(pending){
            release?.();
            release=undefined;
            try{await pending}catch(error){if(!pause.aborted)throw error}
            attempt--;
            continue;
          }
        }
        quota = run.budget.reserve(slotId, pair.model, estimate,
          fitOutput(pair.model, input, request.maxOutputTokens), operation);
        attemptRequest.maxOutputTokens = quota.maxOutputTokens;
      }
      if (key && runId && operation) {
        const packet=envelope(task, slotId, operation, modelInput, undefined, null, auditSources, candidateId, auditTools);
        const started=journal.begin<StreamCompletionResult>(runId,key,modelInput);
        if (started.replay) {
          quota?.release(0,0);
          return { res: started.result, usedModel: pair.model, usedProvider: pair.provider, costCny: 0 };
        }
        opened=true;
        journal.put(runId, 'request/' + key, packet);
        const previous=task.runtime!.usedMemories.length;
        recordSources(task,packet.input.sources);
        if (task.runtime!.usedMemories.length>previous)
          journal.record(task,'MemoryUsed','已载入本次请求的项目记忆 '+(task.runtime!.usedMemories.length-previous)+' 条',
            {key:'memory/'+key});
        if (auditDraft) {
          beginRoleRequest(task, auditDraft);
          this.persistAndPushTask(task);
        }
      }
      const time = run.budget.timeLeft();
      const signal = key && Number.isFinite(time)
        ? AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(1, Math.ceil(time)))]) : request.signal;
      dispatched=true;
      res = await streamModelCompletion({ ...pair, ...attemptRequest, signal, vault: this.vault,
        transport:run.free?.transport ?? this.engineOptions.transport });
      // Stop queued calls before releasing this lane. The refused request
      // still needs its own final accounting and a settled journal record.
      if(res.deferred)refusal=run.deferProvider(pair.provider.id,pair.model.name,res.httpStatus);
    } catch(error) {
      quota?.release(0,dispatched ? null : 0);
      if (opened && runId) {
        finishRoleRequest(task, auditId, dispatched ? 'unknown' : 'failed', tokens, costCny);
        journal.settle(runId,key,dispatched?'unknown':'failed');
      }
      throw error;
    } finally { release?.(); }
    if (key) {
      validateResult(res, request.tools);
      if (res.incompleteStream && !res.error) {
        res.failureCause = 'environment';
        res.error = '对话流缺少结束帧';
        res.outcomeUnknown = true;
      }
      if (this.requireModelIdentity && res.usedRealApi && modelIdentity(pair.model, res.responseModels,res.verifiedRequestModel).unconfirmed) {
        res.failureCause = 'model';
        res.error = '评测响应模型与登记不符或没有标识';
        res.retryable = false;
      }
    }
    const before = task.ledger.length;
    const beforeSpent = task.spentCny;
    const beforeIssues = card.requestIssues?.length ?? 0;
    const cost = this.recordUsage(task, slotId, pair.model, res, operation, estimate, candidateId, quota?.reservedCostCny);
    if (!this.requireModelIdentity && res.usedRealApi) {
      const observed = modelIdentity(pair.model, res.responseModels,res.verifiedRequestModel);
      if (observed.mismatch) {
        (card.requestIssues ??= []).push(
          `${pair.model.name} · 响应模型 ${observed.observed.join(' / ')} 与请求 ${pair.model.modelId} 不符，已标记身份未确认`,
        );
      }
    }
    quota?.release(res.tokens, cost, res.inputTokens);
    costCny = cost === null || costCny === null ? null : costCny + cost;
    latencyMs += res.latencyMs;
    tokens += res.tokens;
    if (auditDraft) finishRoleRequest(task, auditId,
      res.error ? (res.outcomeUnknown ? 'unknown' : 'failed') : 'returned', tokens, costCny);
    if (!res.usedRealApi && !res.error && (pair !== primary || requireResponse)) {
      res.failureCause = 'model';
      res.error = '模型不可用，请检查服务商连接或本地 CLI。';
    }
    if (!res.error && res.usedRealApi && !res.text.trim() && !res.toolCalls.length && (!request.tools || slotId === 'head')) {
      res.usedRealApi = false;
      res.failureCause = 'model';
      res.error = '仅收到推理过程，未返回有效结论。';
      res.retryable = true;
    }
    if (runId && key) {
      const unknown = !!res.error && (res.outcomeUnknown || opts.signal.aborted);
      // A complete stream can contain malformed arguments for an inert report.
      // Preserve the rejection, identity and charge across recovery. Never replay
      // the malformed payload, or apply this rule to an actionable tool batch.
      const rejectedReport = advisoryReport && request.tools?.length === 1 && res.error &&
        res.invalidResponse && res.usedRealApi && !unknown && res.incompleteStream === false &&
        res.failureCause === 'model' && !res.accessDenied && !modelIdentity(pair.model,res.responseModels,res.verifiedRequestModel).unconfirmed;
      if (rejectedReport) {
        res = {...res, rejectedReportDigest: digest(modelInput), usedRealApi: false,
          text:'', reasoning:'', toolCalls:[], retryable:false};
      }
      try {
        journal.settle(runId, key, unknown ? 'unknown' : res.error ? 'failed' : 'done',
          res.error ? rejectedReport ? res : null : { ...res, reasoning: '', truncatedInReasoning: res.truncatedInReasoning || !!res.reasoning }, task, () => {
            journal.put(runId, 'response/' + key, envelope(task, slotId, operation!, modelInput, res, cost, auditSources, candidateId, auditTools));
            if (task.ledger.length > before) this.db.appendAuditEvent(task.id, task.ledger[before]);
          });
      } catch (error) {
        task.ledger.length = before;
        task.spentCny = beforeSpent;
        if (card.requestIssues) card.requestIssues.length = beforeIssues;
        throw error;
      }
      if (unknown) {
        finishRoleRequest(task, auditId, 'unknown', tokens, costCny);
        throw new RunFailure('environment', '网络中断待核对 ' + key);
      }
    }
    await run.checkpoint();
    if (!res.error) {
      return { res: { ...res, tokens, latencyMs }, usedModel: pair.model, usedProvider: pair.provider, costCny };
    }

    // An HTTP response can carry both billable usage and an unusable payload.
    // Keep the usage above but never hand the failed payload to a tool loop.
    res.usedRealApi = false;
    res.text = '';
    res.toolCalls = [];
    const repair = operation === 'alignment/extract/repair' || operation === 'alignment/review/repair';
    if (refusal) {
      (card.requestIssues??=[]).push(refusal.message);
      card.streaming=false;
      throw refusal;
    }
    const waitMs = !repair && pair === primary && res.retryable && attempt < 2 ? 400 * 2 ** attempt : 0;
    const rig = this.getRigSlots()[slotId];
    const pinned = isSlotPinned(task, rig);
    const alternative = !this.engineOptions.channel && !this.requireModelIdentity && !waitMs && pair === primary && allowBackup && !pinned
      ? this.getBackupModelAndProvider(slotId, primary.model.id) : null;
    const backup = task.runtime?.providerId && alternative?.provider.id !== task.runtime.providerId ? null : alternative;
    const action = waitMs ? `${waitMs}ms 后重试`
      : backup ? `切换至备用模型 ${backup.model.name}` : '请求失败，已停止重试';
    const reason = this.vault.redact(res.error).replace(/\s+/g, ' ').slice(0, 220);
    res.error = reason;
    (card.requestIssues ??= []).push(`${pair.model.name} · ${reason} · ${action}`);
    card.content = previousText;
    card.reasoningText = previousReasoning;
    resetDelta?.();
    card.tokens = tokens;
    card.latencyMs = latencyMs;
    if (!waitMs && !backup) card.executionSource = 'local-engine';
    if (backup) {
      const event = {
        seq: task.ledger.length + 1, time: nowTimeStr(), actor: '路由故障切换',
        model: backup.model.name, type: 'config' as const,
        detail: `${pair.model.name} 调用失败，${action}`, tokens: 0, costCny: 0,
      };
      task.ledger.push(event);
      if (!operation || !task.runtime) this.db.appendAuditEvent(task.id, event);
      pair = backup;
      card.modelName = backup.model.name;
    }
    this.persistAndPushTask(task);
    if (!waitMs && !backup) {
      return { res: { ...res, tokens, latencyMs }, usedModel: pair.model, usedProvider: pair.provider, costCny };
    }
    if (waitMs) {
      await delay(waitMs, undefined, { signal: opts.signal });
      latencyMs += waitMs;
    }
  }
}
