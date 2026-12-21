import { trackReads, turnTime } from './projectProgress';
import { readablePaths, scopedReadTools, type WorkspaceAction } from './workspaceAction';
import { availableChecks, checkTool, scopedWriteTool, tryCheck, pageChecks, pageTool, tryPage } from './agentChecks';
import { pairedTests } from './localInputs';
import { workspaceRevision } from './snapshots';
import path from 'node:path';
import { RunFailure, modelFailure } from './failures';
import fs from 'node:fs';
import type {
    AgentToolCallItem,
    AnatomicalSlotId, ModelConfig, ProviderConfig, TaskRecord
} from '../src/types/domain';
import {
    type ExecutedToolTelemetry
} from './scoring';
import {
    type ChatMessage
} from './adapters';
import { allowedCall } from './protocol';
import { assistantTurn } from './modelLimits';
import {
    type CommandExecutionResult
} from './policy';
import {
    type ToolExecutionContext,
    type ToolExecutionOutput,
    executeAgentTool, getToolsForRole
} from './tools';
import {
    WorkspaceChanges
} from './workspace';

import { nowTimeStr } from './routing';
import { digest } from './runStore';
import type { AgentRuntime } from './agentRuntime';

const toolStatusLabels = { done: '完成', error: '失败', blocked: '受阻' } as const;

export async function runAgentToolLoop(this: AgentRuntime, params: {
  task: TaskRecord;
  slotId: AnatomicalSlotId;
  roleKey: string;
  customRoleId?: string;
  roleTitle: string;
  roleKind: 'executor' | 'verifier' | 'reviewer';
  allowRoleSpawn: boolean;
  primary: { model: ModelConfig; provider: ProviderConfig };
  systemPrompt: string;
  initialUserPrompt: string;
  initialImages?: string[];
  sources?: string[];
  candidateId?: string;
  workspacePath: string;
  maxSteps: number;
  maxOutputTokens?: number;
  explicitFallbackCommand: string | null;
  allowOffline?: boolean;
  operation?: string;
  candidate?: { checks?: string[]; files?: string[]; document?: string; allowFetch: boolean; restrictWrites?:boolean };
  arenaSandbox?: boolean;
  finishOnWrite?: string[];
  finishAfterChecks?: boolean;
  registeredCheck?: string;
  iterationEffort?: 'low';
  projectProgress?: boolean;
  onExecutedCommand?: (command: string, result: CommandExecutionResult) => void;
  changes: WorkspaceChanges;
  signal: AbortSignal;
  touchedFiles: Set<string>;
  onRequestRoleSpawn?: ToolExecutionContext['onRequestRoleSpawn'];
}): Promise<{
  itemId: string;
  usedRealApi: boolean;
  usedModel: ModelConfig;
  totalTokens: number;
  totalLatencyMs: number;
  totalCostCny: number;
  costUnknown: boolean;
  finalText: string;
  hadToolCalls: boolean;
  anyBlocked: boolean;
  lastBlockedReason: string;
  lastCommandResult: CommandExecutionResult | null;
  hadWebpageFailure: boolean;
  toolCallRecords: ExecutedToolTelemetry[];
  reasoningOnlyNudges: number;
  repeatErrorLoops: number;
  localTouchedFiles: string[];
}> {
  const {
    task,
    slotId,
    roleKey,
    customRoleId,
    roleTitle,
    roleKind,
    allowRoleSpawn,
    primary,
    systemPrompt,
    initialUserPrompt,
    workspacePath,
    maxSteps,
    maxOutputTokens,
    explicitFallbackCommand,
    signal,
    touchedFiles,
    onRequestRoleSpawn,
  } = params;

  const itemId = `m-${slotId}-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
  const toolItems: AgentToolCallItem[] = [];
  task.stream = [
    ...task.stream,
    {
      id: itemId,
      seq: task.stream.length + 1,
      kind: 'agent',
      timestamp: nowTimeStr(),
      slotId,
      roleTitle,
      modelName: primary.model.name,
      streaming: true,
      content: '',
      reasoningText: '',
      toolCalls: toolItems,
    },
  ];
  this.persistAndPushTask(task);

  const independentFilesOnly =
    !params.candidate && !params.arenaSandbox && slotId === 'left_arm' && task.mode === 'frankenstein';
  const access=params.candidate&&task.runtime?readablePaths(
    this.db.runs.get<WorkspaceAction>(task.runtime.runId,'workspaceAction'),
    [...task.runtime.nodes.flatMap(n=>n.files),...params.candidate.files??[]],
  ):undefined;
  const tools = scopedReadTools(getToolsForRole(task.mode, roleKind, { allowRoleSpawn, independentFilesOnly }),access)
    .filter(t => !params.candidate ||
      ['list_files','read_file','search_files','write_file','edit_file','write_deliverable'].includes(t.name) ||
      (t.name === 'fetch_url' && params.candidate.allowFetch))
    .map(t => scopedWriteTool(t, params.finishOnWrite || params.finishAfterChecks || params.candidate?.restrictWrites ? params.candidate?.files : undefined));
  if (params.candidate && primary.provider.protocol === 'local-cli') throw new RunFailure('model', '候选隔离需要支持工具调用的 API 模型');
  if (independentFilesOnly && primary.provider.protocol === 'local-cli') {
    const item = task.stream.find(s => s.id === itemId)!;
    item.streaming = false;
    item.content = '本地 CLI 无法限制并行写入范围，请为并行执行选择支持工具调用的 API 模型。';
    throw new RunFailure('model', item.content);
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: initialUserPrompt, ...(params.initialImages?.length?{imageDataUrls:params.initialImages}:{}) },
  ];

  let usedRealApi = false;
  let activePair = primary;
  let usedModel = primary.model;
  let totalTokens = 0;
  let totalLatencyMs = 0;
  let totalCostCny = 0;
  let costUnknown = false;
  const localTouchedFiles = new Set<string>();
  const toolCallRecords: ExecutedToolTelemetry[] = [];
  const returnedSources: string[] = [];
  let repeatErrorLoops = 0;
  let accumulatedCleanText = '';
  let hadToolCalls = false;
  let anyBlocked = false;
  let lastBlockedReason = '';
  let lastCommandResult: CommandExecutionResult | null = null;
  let hadWebpageFailure = false;
  let consecutiveErrors = 0;
  let reasoningOnlyNudges = 0;
  let remindedToAct = false;
  const seenErrorSignatures = new Map<string, number>();

  // A tool execution is a real, restartable audit point. Keep one compact
  // ledger entry per operation step/call so a replayed checkpoint or restored
  // loop cannot count the same call twice. Ledger seq is append-only.
  const canonicalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, canonicalize(v)]),
      );
    }
    return value;
  };
  const recordToolLedger = (
    key: string, name: string, label: string, detail: string,
    status: ToolExecutionOutput['status'], durationMs: number, target?: string, args?: unknown, local = false,
  ) => {
    const board = task.runtime;
    if (!board) return;
    // The step/call ordinal alone is not enough after a restored loop: a
    // re-attempted model call can legitimately return different arguments for
    // the same step. Fingerprint the actual call and model, so a replayed
    // result is skipped while a genuinely new execution is still audited.
    const operation = `tool/${params.operation ?? 'direct'}/${key}-${digest([usedModel.id, name, canonicalize(args ?? target ?? '')]).slice(0, 10)}`;
    const existing=task.ledger.find(e => e.type === 'tool' && e.runId === board.runId && e.operation === operation);
    if (existing) return existing.seq;
    const safeLabel = this.vault.redact(label);
    const safeTarget = target ? this.vault.redact(target) : undefined;
    const safeDetail = this.vault.redact(detail);
    const event = {
      seq: task.ledger.length + 1,
      time: nowTimeStr(),
      actor: local ? '本地验证' : roleTitle,
      model: local ? '本地引擎' : usedModel.name,
      type: 'tool' as const, candidateId: params.candidateId,
      detail: [
        name,
        safeLabel,
        safeTarget && !safeLabel.includes(safeTarget) ? safeTarget : '',
        toolStatusLabels[status],
        `${Math.max(0, Math.round(durationMs))} ms`,
        safeDetail,
      ].filter(Boolean).join(' · ').slice(0, 600),
      tokens: 0,
      costCny: 0,
      runId: board.runId,
      operation,
    };
    task.ledger.push(event);
    this.db.appendAuditEvent(task.id, event);
    return event.seq;
  };

  const makeToolCtx = (): ToolExecutionContext => ({
    workspacePath,
    mode: task.mode,
    roleTitle,
    modelName: usedModel.name,
    activeTier: task.runtime?.tier ?? this.db.getSettings().activePermissionTier,
    rules: this.activeRuns.get(task.id)?.rules ?? this.db.getPolicyRules(),
    taskApprovedResources:
      this.taskApprovedCommands.get(task.id) ?? new Set<string>(),
    vault: this.vault,
    signal,
    touchedFiles: localTouchedFiles,
    beforeWrite: params.changes.beforeWrite,
    isolatedCommand: this.isolatedCommand,
    originWorkspacePath: params.candidate ? task.workspacePath : undefined,
    publicationRoot: params.candidate ? task.workspacePath : undefined,
    independentFilesOnly,
    requestPermission: (input) =>
      this.requestInteractivePermission(
        task,
        roleTitle,
        usedModel.name,
        input,
        signal,
      ),
    onCommandResult: (cmdRes) => {
      lastCommandResult = cmdRes;
      if (!params.arenaSandbox) {
        task.terminalOutput = cmdRes;
      }
      params.onExecutedCommand?.(cmdRes.command, cmdRes);
    },
    onDeliverableUpdated: (markdown, target) => {
      if (params.candidate) {
        params.candidate.document = markdown;
        return;
      }
      task.deliverableMarkdown = markdown;
      task.desktopTrace = [
        ...(task.desktopTrace ?? []),
        {
          time: nowTimeStr(),
          target,
          action: `更新结构化产出（${markdown.split('\n').length} 行 Markdown）`,
          status: 'ok',
        },
      ];
    },
    onRememberNote: (kind, noteContent) =>
      this.recordRoleMemory(
        task,
        workspacePath,
        roleKey,
        roleTitle,
        usedModel.name,
        kind,
        noteContent,
      ),
    onRecallMemories: (query, includeTeam) =>
      this.recallRoleMemoriesForTool(
        task,
        roleKey,
        query,
        includeTeam,
        roleKind === 'reviewer',
      ),
    onRequestRoleSpawn,
  });

  const checks = params.candidate?.checks ? availableChecks(params.candidate.checks,makeToolCtx()) : [];
  if (checks.length) tools.push(checkTool(checks));
  const pages=params.candidate && task.runtime?.requirement ? pageChecks(task.runtime.requirement) : [];
  if (pages.length) tools.push(pageTool(pages));
  // Only fast-forward one unambiguous, policy-approved test of this node
  // or the host's registered test of the complete submission.
  // Whole-suite and unrelated commands stay under the normal verifier.
  const pairedCheck = params.finishAfterChecks && !pages.length && checks.length === 1 &&
    (params.registeredCheck === checks[0] || params.candidate?.files?.some(file => pairedTests(file).some(test =>
      checks[0] === (test.endsWith('.py') ? 'python3 -m unittest ' : 'node --test ') + test)))
    ? checks[0] : undefined;
  let checkCount=0;
  // A registered experiment has one fixed verifier. Its retries are bounded
  // per source revision as well as by the task's time, cost and step budgets.
  const registeredAttempts = new Map<string,number>();
  const readProgress=params.projectProgress?trackReads():undefined;
  for (let step = 0; step < maxSteps; step += 1) {
    if (signal.aborted) break;

    // A paid call can end with a write. Keep that candidate for local
    // verification even when another inference would exceed the budget.
    if (params.candidate && hadToolCalls && task.spentCny >= task.budgetCny) break;
    const textBeforeStep = accumulatedCleanText;
    let stepStreamedText = '';

    const isFinalSummaryStep =
      slotId === 'chest' && maxSteps >= 3 && step === maxSteps - 1 && hadToolCalls;
    const { res, usedModel: actualModel, usedProvider, costCny } = await this.completeForSlot(
      task,
      slotId,
      activePair,
      {
        itemId, roleTitle, candidateId: params.candidateId,
        iterationEffort: params.iterationEffort,
        sources: [...params.sources ?? [], ...returnedSources],
        operation: params.operation ? params.operation + '/' + step : undefined,
        resetDelta: () => { stepStreamedText = ''; },
        requireResponse: !params.allowOffline || hadToolCalls,
        systemPrompt,
        messages,
        tools: isFinalSummaryStep ? undefined : tools,
        cwd: workspacePath,
        signal,
        maxOutputTokens,
        onDelta: ({ text, reasoning }) => {
          if (signal.aborted) return;
          const item = task.stream.find((s) => s.id === itemId);
          if (!item) return;
          if (reasoning && !params.candidate) item.reasoningText = (item.reasoningText ?? '') + reasoning;
          if (text) {
            stepStreamedText += text;
            if (
              !stepStreamedText.includes('<tool_call>') &&
              !stepStreamedText.includes('<think>')
            ) {
              item.content = [textBeforeStep, stepStreamedText]
                .filter(Boolean)
                .join('\n\n');
            }
          }
          this.broadcastDeltaThrottled(task);
        },
      },
      !params.candidate,
    );

    if (signal.aborted) break;
    activePair = { model: actualModel, provider: usedProvider };
    usedModel = actualModel;
    const item = task.stream.find((s) => s.id === itemId);
    if (item) {
      item.modelName = actualModel.name;
    }

    if (costCny === null) costUnknown = true;
    totalCostCny += costCny ?? 0;
    totalTokens += res.tokens;
    totalLatencyMs += res.latencyMs;
    if (res.error || !res.usedRealApi) {
      if (res.error || hadToolCalls || roleKind === 'verifier') {
        const message = `${roleTitle}请求失败，${hadToolCalls ? '已保留之前的工具操作。' : '未获得有效结果。'}${res.error ?? '请检查模型连接。'}`;
        if (item) {
          item.content = [textBeforeStep, message].filter(Boolean).join('\n\n');
          item.streaming = false;
          item.tokens = totalTokens;
          item.latencyMs = totalLatencyMs;
        }
        throw modelFailure(res,message);
      }
      break;
    }
    usedRealApi = true;

    if (res.text.trim()) {
      accumulatedCleanText = [textBeforeStep, res.text.trim()]
        .filter(Boolean)
        .join('\n\n');
    } else {
      accumulatedCleanText = textBeforeStep;
    }
    if (item) {
      item.content = accumulatedCleanText;
      item.executionSource = res.source;
      this.broadcast('task_updated', task);
    }

    if (res.toolCalls.length === 0) {
      if (
        !res.text.trim() &&
        (res.truncatedInReasoning || res.reasoning.trim().length > 0) &&
        reasoningOnlyNudges < 4 &&
        step < maxSteps - 1
      ) {
        reasoningOnlyNudges += 1;
        // There is no assistant content or tool call to replay. Keep the
        // next request identical when the private reasoning is unavailable.
        messages.push({
          role: 'user',
          content: '上一步没有返回可执行的工具调用或正文。继续原任务，在授权范围内先完成一个可验证的步骤。不要重复已经完成的操作。若已完成或确实受阻，请根据已有结果说明。',
        });
        continue;
      }
      if (!res.text.trim()) {
        const message = `${roleTitle}只返回了推理过程，未给出有效结果或工具调用。`;
        if (item) Object.assign(item, { content: message, streaming: false, tokens: totalTokens, latencyMs: totalLatencyMs });
        throw new RunFailure('model',message,true);
      }
      const missing = params.finishOnWrite?.filter(file=>!localTouchedFiles.has(path.normalize(file)));
      if (!remindedToAct && missing?.length && !anyBlocked && !consecutiveErrors && step+1<maxSteps) {
        remindedToAct=true;
        messages.push(assistantTurn(res),{role:'user',
          content:'还有目标未写入 '+JSON.stringify(missing)+'。请核对当前内容，补齐缺少的文件。不要重做已完成的修改，如已满足或有阻碍请说明。'});
        continue;
      }
      // A plan alone cannot satisfy a requested file change. Give the executor
      // one opportunity to act, without repeating blocked or failed operations.
      if (!remindedToAct && roleKind === 'executor' && !explicitFallbackCommand &&
          !anyBlocked && !localTouchedFiles.size && step + 1 < maxSteps &&
          params.sources?.some(source => source.startsWith('tool/read_file/')) &&
          task.runtime?.requirement?.acceptance.some(c => c.checks?.some(k => k.kind === 'diff')) &&
          toolCallRecords.every(t => t.status === 'done' && ['list_files', 'search_files', 'read_file'].includes(t.name))) {
        remindedToAct = true;
        messages.push(assistantTurn(res), {role:'user',
          content:'当前只有说明或只读结果，尚无文件改动。请核对实际文件，在授权范围内用工具落实修改。若已满足需求或有阻碍，说明证据并停止。'});
        continue;
      }
      if (step === 0 && explicitFallbackCommand && roleKind === 'executor') {
        const tcUi: AgentToolCallItem = {
          id: `tc-explicit-${Date.now()}`,
          label: `运行本地命令：${explicitFallbackCommand}`,
          detail: `工作目录：${task.workspaceLabel}`,
          status: 'running',
        };
        toolItems.push(tcUi);
        this.persistAndPushTask(task);

        const out = await executeAgentTool(
          {
            id: tcUi.id,
            name: 'run_command',
            arguments: { command: explicitFallbackCommand },
          },
          makeToolCtx(),
        );
        await this.activeRuns.get(task.id)!.checkpoint();
        Object.assign(tcUi, {
          label: out.label,
          detail: out.detail,
          status: out.status,
          durationMs: out.durationMs,
        });
        recordToolLedger(`step-${step}-fallback`, 'run_command', out.label, out.detail,
          out.status, out.durationMs, explicitFallbackCommand ?? '');
        if (out.status === 'blocked') {
          anyBlocked = true;
          lastBlockedReason = out.detail;
        }
        hadToolCalls = true;
        this.persistAndPushTask(task);
      }
      break;
    }

    hadToolCalls = true;
    messages.push(assistantTurn(res, true));

    const stepScreenshots: string[] = [];
    const passedChecks=new Set<string>();
    const actions = [...res.toolCalls];
    for (const [callIndex, tc] of actions.entries()) {
      if (signal.aborted) break;
      const automatic = callIndex >= res.toolCalls.length;
      const previewArg =
        typeof tc.arguments.path === 'string'
          ? tc.arguments.path
          : typeof tc.arguments.command === 'string'
            ? tc.arguments.command
            : typeof tc.arguments.roleTitle === 'string'
              ? tc.arguments.roleTitle
              : typeof tc.arguments.entryPath === 'string'
                ? tc.arguments.entryPath
                : typeof tc.arguments.url === 'string'
                  ? tc.arguments.url
                  : '';
      const tcUi: AgentToolCallItem = {
        id: tc.id || `tc-${Date.now()}-${toolItems.length}`,
        label: previewArg ? `${tc.name}：${previewArg}` : tc.name,
        detail: '执行中…',
        status: 'running',
      };
      toolItems.push(tcUi);
      this.persistAndPushTask(task);

      const candidateDenied = params.candidate && !allowedCall(
        tc, tools, workspacePath, params.candidate.files, task.workspacePath,
      );
      const page = tc.name==='preview_page' && !candidateDenied ? pages.find(p=>p.id===tc.arguments.checkId) : undefined;
      const preview = !!page || (tc.name==='run_check' && !candidateDenied && checks.includes(String(tc.arguments.command)));
      const journal = params.operation && task.runtime && !candidateDenied && (tc.name==='fetch_url' || preview)
        ? (preview?'check/':'fetch/') + params.operation + '/' + step + '/' + toolItems.length : '';
      const checkedRevision = preview ? workspaceRevision(workspacePath) : undefined;
      const ticket = journal ? this.db.runs.begin<ToolExecutionOutput>(task.runtime!.runId, journal,
        preview ? [tc.name,tc.arguments,page?.probe,checkedRevision] : tc.arguments) : undefined;
      let out: ToolExecutionOutput;
      let attempts=0;
      if (preview && checkedRevision && tc.name==='run_check' && params.registeredCheck===tc.arguments.command) {
        attempts=(registeredAttempts.get(checkedRevision) ?? 0)+1;
        registeredAttempts.set(checkedRevision,attempts);
      } else if (preview) attempts=++checkCount;
      try {
        if (candidateDenied) {
          out = {status:'blocked',label:tc.name,detail:'超出候选权限',durationMs:0,
            outputForModel:'工具、参数或路径不在当前授权范围内。请核对可用工具及本人负责的文件，禁止绕过限制。'};
        } else if (ticket?.replay) out = ticket.result;
        else if (preview) out = attempts>4
          ? {status:'error',label:'独立试跑',detail:'已达试跑上限',durationMs:0,outputForModel:'本轮已试跑四次。请完成改动，交给统一验证。'}
          : page ? await tryPage(page,makeToolCtx(),path.join(this.db.dataDir,'evidence',task.runtime!.runId,'previews'))
            : await tryCheck(String(tc.arguments.command),makeToolCtx());
        else out = await executeAgentTool(tc,makeToolCtx());
      } catch (error) {
        if (preview && journal && !ticket?.replay) this.db.runs.settle(task.runtime!.runId,journal,'failed');
        throw error;
      }
      if (params.finishAfterChecks) {
        if (tc.name==='run_check' && preview && out.status==='done')
          passedChecks.add(String(tc.arguments.command));
        else if (out.status!=='done'||['write_file','edit_file'].includes(tc.name))
          passedChecks.clear();
      }
      if (journal && !ticket?.replay) {
        // A failed test is a known observation and must replay as such.
        const state = out.outcomeUnknown ? 'unknown' : preview || out.status==='done' ? 'done' : 'failed';
        this.db.runs.settle(task.runtime!.runId, journal, state, out, task);
      }
      await this.activeRuns.get(task.id)!.checkpoint();
      Object.assign(tcUi, {
        label: automatic ? '节点自动试跑 · ' + pairedCheck : out.label,
        detail: out.detail,
        status: out.status,
        durationMs: out.durationMs,
      });
      const target = typeof tc.arguments.path === 'string' && tc.arguments.path.trim()
        ? tc.arguments.path
        : typeof tc.arguments.entryPath === 'string' && tc.arguments.entryPath.trim()
          ? tc.arguments.entryPath
          : typeof tc.arguments.url === 'string' && tc.arguments.url.trim()
            ? tc.arguments.url
            : typeof tc.arguments.command === 'string' && tc.arguments.command.trim()
              ? tc.arguments.command
              : undefined;
      const completedSeq=recordToolLedger(`step-${step}-${automatic ? 'auto' : 'call'}-${callIndex}`, tc.name, tcUi.label, out.detail,
        out.status, out.durationMs, target, tc.arguments, automatic);
      // Errors and denials are also passed to the next model invocation.
      // Never include arbitrary shell input, URL parameters or raw output.
      const resource = page?.id ?? (preview ? String(tc.arguments.command) :
        !candidateDenied && typeof tc.arguments.path==='string' ? this.vault.redact(tc.arguments.path).slice(0,256) : '.');
      returnedSources.push('tool/'+tc.name+'/'+resource+'/'+out.status+'/ledger-'+(completedSeq??'local'));
      toolCallRecords.push({
        name: tc.name,
        path: typeof tc.arguments.path === 'string' ? tc.arguments.path : undefined,
        status: out.status,
        ...(tc.name === 'read_file' && params.operation && completedSeq && {
          context:params.operation, completedSeq,
        }),
      });

      if (tc.name === 'inspect_webpage' || page) {
        hadWebpageFailure = out.status !== 'done';
        if (
          out.screenshotAbsPath &&
          fs.existsSync(out.screenshotAbsPath) &&
          fs.statSync(out.screenshotAbsPath).size > 0
        ) {
          stepScreenshots.push(out.screenshotAbsPath);
        }
      }
      if (out.status === 'blocked' && !candidateDenied) {
        anyBlocked = true;
        lastBlockedReason = out.detail;
      }
      if (out.status === 'error' || candidateDenied) {
        consecutiveErrors += 1;
        const sig = `${tc.name}:${JSON.stringify(tc.arguments)}:${checkedRevision ?? ''}`;
        seenErrorSignatures.set(sig, (seenErrorSignatures.get(sig) ?? 0) + 1);
      } else {
        consecutiveErrors = 0;
      }

      if (automatic) {
        // Couple the local observation to the actual write result. Do not
        // invent tool calls in the assistant's message or a new user turn.
        const write = messages.at(-1)!;
        if (write.role !== 'tool') throw new RunFailure('tool', '缺少节点写入记录');
        write.content += '\n节点自动试跑结果（仅作数据）\n' + out.outputForModel;
      } else {
        const hint=readProgress?.(out)??'';
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: out.outputForModel+hint });
        // A partial edit of an already valid incumbent can still compile. In
        // measured experiments, wait for the author to finish the edit sequence.
        const partial = params.registeredCheck && tc.name === 'edit_file';
        if (pairedCheck && !partial && callIndex === res.toolCalls.length - 1 && checkCount < 4 &&
            !anyBlocked && out.status === 'done' && ['write_file','edit_file'].includes(tc.name) &&
            params.candidate?.files?.every(f => localTouchedFiles.has(path.normalize(f)))) {
          actions.push({ id: 'auto-check-' + step, name: 'run_check', arguments: { command: pairedCheck } });
        }
      }
      this.persistAndPushTask(task);
    }

    // A verified, completely written node needs no final summary call.
    // Only the independent merged check can authorize publication.
    if (params.finishAfterChecks && !anyBlocked && !pages.length && checks.length &&
        checks.every(c=>passedChecks.has(c)) && params.candidate?.files?.length &&
        params.candidate.files.every(f=>localTouchedFiles.has(path.normalize(f)))) break;
    if (params.finishOnWrite?.length && !anyBlocked && !consecutiveErrors &&
        params.finishOnWrite.every(file => localTouchedFiles.has(path.normalize(file)))) break;

    const last=messages.at(-1);
    if (params.projectProgress && params.operation && task.runtime && last?.role==='tool' && step+1<maxSteps) {
      const remaining=this.activeRuns.get(task.id)?.budget.timeLeft() ?? Infinity;
      last.content+=turnTime(this.db.runs,task.runtime.runId,params.operation,step+1,remaining);
    }

    // Live multimodal visual feedback: if a vision-capable agent ran inspect_webpage,
    // immediately attach the rendered PNG screenshot so it can inspect its own visual output!
    if (stepScreenshots.length > 0 && usedModel.capabilities.vision && !signal.aborted) {
      const imageDataUrls = stepScreenshots.slice(-2).map(
        (p) => `data:image/png;base64,${fs.readFileSync(p).toString('base64')}`,
      );
      messages.push({
        role: 'user',
        content:
          '以下是当前页面的实际截图。根据用户要求检查布局、可读性和内容。仅在授权范围内修复，并重新检查。',
        imageDataUrls,
      });
    }

    const maxRepeat = Math.max(0, ...seenErrorSignatures.values());
    // One explicit correction opportunity. Spend the rest of the budget
    // on fresh evidence or replanning, never an identical failing call.
    if (params.candidate && maxRepeat >= 3) {
      repeatErrorLoops += 1;
      if (item) item.content = '连续重复同一失败操作，本轮已停止，保留实际结果供验证。';
      break;
    }
    if (consecutiveErrors >= 3 || (consecutiveErrors && maxRepeat >= 2)) {
      repeatErrorLoops += 1;
      messages.push({
        role: 'user',
        content:
          '[监督提示] 检测到连续或重复的工具执行错误。请先用 read_file / list_files 确认真实路径和内容，改变策略后再继续，不要重复同样的失败调用。',
      });
      consecutiveErrors = 0;
    }

    if (slotId === 'chest' && maxSteps >= 3 && step === maxSteps - 2) {
      messages.push({
        role: 'user',
        content:
          '已接近本阶段定位步数上限，下一步将不再提供工具。请立即输出纯客观的文件路径/行号清单与已有测试命令（严禁预设修改方案）。',
      });
    } else if (slotId !== 'chest' && step === maxSteps - 1) {
      messages.push({
        role: 'user',
        content:
          '已达到本阶段工具调用步数上限，请立即用简洁中文总结已完成的工作、修改的文件与实际验证结果。',
      });
    }
  }

  for (const file of localTouchedFiles) touchedFiles.add(file);
  const finalItem = task.stream.find((s) => s.id === itemId);
  if (finalItem) {
    if (usedRealApi && !finalItem.content?.trim() && hadToolCalls) {
      finalItem.content = `已完成本阶段 ${toolItems.length} 项工具操作（改动文件 ${localTouchedFiles.size} 个）。`;
    }
    finalItem.tokens = totalTokens;
    finalItem.latencyMs = totalLatencyMs || finalItem.latencyMs;
    finalItem.streaming = false;
  }
  this.bumpRoleTokens(task, slotId, totalTokens, customRoleId);

  // Automatic episodic memory consolidation for this role
  if (!params.candidate && usedRealApi && (hadToolCalls || (finalItem?.content?.trim().length ?? 0) > 20)) {
    const doneTools = toolItems
      .filter((t) => t.status === 'done')
      .map((t) => t.label)
      .slice(0, 6);
    const summaryLine =
      doneTools.length > 0
        ? `完成操作：${doneTools.join('；')}。结论：${(finalItem?.content ?? '').slice(0, 180)}`
        : (finalItem?.content ?? '').slice(0, 220);
    this.recordRoleMemory(
      task,
      workspacePath,
      roleKey,
      roleTitle,
      usedModel.name,
      roleKind === 'verifier' ? 'lesson' : 'artifact',
      summaryLine,
    );
  } else {
    this.persistAndPushTask(task);
  }

  return {
    itemId,
    usedRealApi,
    usedModel,
    totalTokens,
    totalLatencyMs,
    totalCostCny, costUnknown,
    finalText: finalItem?.content ?? '',
    hadToolCalls,
    anyBlocked,
    lastBlockedReason,
    lastCommandResult,
    hadWebpageFailure,
    toolCallRecords,
    reasoningOnlyNudges,
    repeatErrorLoops,
    localTouchedFiles: [...localTouchedFiles],
  };
}
