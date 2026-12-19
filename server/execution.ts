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
  sources?: string[];
  candidateId?: string;
  workspacePath: string;
  allowHostRepoEdits: boolean;
  maxSteps: number;
  maxOutputTokens: number;
  explicitFallbackCommand: string | null;
  allowOffline?: boolean;
  operation?: string;
  candidate?: { files?: string[]; document?: string; allowFetch: boolean };
  arenaSandbox?: boolean;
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
    allowHostRepoEdits,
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
  const tools = getToolsForRole(task.mode, roleKind, { allowRoleSpawn, independentFilesOnly })
    .filter(t => !params.candidate ||
      ['list_files','read_file','search_files','write_file','edit_file','write_deliverable'].includes(t.name) ||
      (t.name === 'fetch_url' && params.candidate.allowFetch));
  if (params.candidate && primary.provider.protocol === 'local-cli') throw new Error('候选隔离需要支持工具调用的 API 模型');
  if (independentFilesOnly && primary.provider.protocol === 'local-cli') {
    const item = task.stream.find(s => s.id === itemId)!;
    item.streaming = false;
    item.content = '本地 CLI 无法限制并行写入范围，请为并行执行选择支持工具调用的 API 模型。';
    throw new Error(item.content);
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: initialUserPrompt },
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
  let repeatErrorLoops = 0;
  let accumulatedCleanText = '';
  let hadToolCalls = false;
  let anyBlocked = false;
  let lastBlockedReason = '';
  let lastCommandResult: CommandExecutionResult | null = null;
  let hadWebpageFailure = false;
  let consecutiveErrors = 0;
  let reasoningOnlyNudges = 0;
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
    status: ToolExecutionOutput['status'], durationMs: number, target?: string, args?: unknown,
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
      actor: roleTitle,
      model: usedModel.name,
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
    allowHostRepoEdits,
    touchedFiles: localTouchedFiles,
    beforeWrite: params.changes.beforeWrite,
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
        sources: [...params.sources ?? [], ...toolCallRecords.filter(r=>r.status==='done')
          .map(r=>'tool/'+r.name+'/'+(r.path ?? '.'))],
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
        throw new Error(message);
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
        messages.push({
          role: 'assistant',
          content: '（已完成内部设计推演，下面立即分步调用工具落盘文件）',
          reasoning: res.reasoning.slice(-1500),
        });
        messages.push({
          role: 'user',
          content:
            '[系统提示] 你上一轮在内部思考中推演过长，耗尽了单步输出预算而未发出任何工具调用。请不要在思考中一次性推演所有文件的代码：把思考控制在 150 字以内，立刻调用 write_file 先写出当前最核心的 1-2 个文件，后续步骤再逐个文件继续写！',
        });
        continue;
      }
      if (
        /<\/?tool_calls?>/i.test(res.text) &&
        reasoningOnlyNudges < 3 &&
        step < maxSteps - 1
      ) {
        reasoningOnlyNudges += 1;
        messages.push({
          role: 'assistant',
          content: res.text.replace(/<\/?tool_calls?>/gi, '').trim() || '准备调用工具。',
        });
        messages.push({
          role: 'user',
          content:
            '[系统提示] 请直接通过标准函数调用（function calling）触发工具（例如 run_command / read_file / search_files），不要在正文里输出 `<tool_calls>` 文本标签。',
        });
        continue;
      }
      if (!res.text.trim()) {
        const message = `${roleTitle}只返回了推理过程，未给出有效结果或工具调用。`;
        if (item) Object.assign(item, { content: message, streaming: false, tokens: totalTokens, latencyMs: totalLatencyMs });
        throw new Error(message);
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
    messages.push({
      role: 'assistant',
      content: res.text,
      reasoning: res.reasoning || undefined,
      toolCalls: res.toolCalls,
    });

    const stepScreenshots: string[] = [];
    for (const [callIndex, tc] of res.toolCalls.entries()) {
      if (signal.aborted) break;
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

      const candidateDenied = params.candidate && !allowedCall(tc, tools, workspacePath, params.candidate.files);
      const fetchKey = params.operation && task.runtime && tc.name === 'fetch_url' && !candidateDenied
        ? 'fetch/' + params.operation + '/' + step + '/' + toolItems.length : '';
      const ticket = fetchKey ? this.db.runs.begin<ToolExecutionOutput>(task.runtime!.runId, fetchKey, tc.arguments) : undefined;
      const out: ToolExecutionOutput = candidateDenied
        ? {status:'blocked',label:tc.name,detail:'超出候选权限',durationMs:0,outputForModel:'候选仅可访问副本文件，统一测试由验证阶段负责。'}
        : ticket?.replay ? ticket.result : await executeAgentTool(tc, makeToolCtx());
      if (fetchKey && !ticket?.replay) {
        const fetchState = out.status === 'done'
          ? 'done'
          : /超时|timeout|aborted|中断/i.test(out.detail)
            ? 'unknown'
            : 'failed';
        this.db.runs.settle(task.runtime!.runId, fetchKey, fetchState, out, task);
      }
      await this.activeRuns.get(task.id)!.checkpoint();
      Object.assign(tcUi, {
        label: out.label,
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
      const completedSeq=recordToolLedger(`step-${step}-call-${callIndex}`, tc.name, out.label, out.detail,
        out.status, out.durationMs, target, tc.arguments);
      toolCallRecords.push({
        name: tc.name,
        path: typeof tc.arguments.path === 'string' ? tc.arguments.path : undefined,
        status: out.status,
        ...(tc.name === 'read_file' && params.operation && completedSeq && {
          context:params.operation, completedSeq,
        }),
      });

      if (tc.name === 'inspect_webpage') {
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
        const sig = `${tc.name}:${JSON.stringify(tc.arguments)}`;
        seenErrorSignatures.set(sig, (seenErrorSignatures.get(sig) ?? 0) + 1);
      } else {
        consecutiveErrors = 0;
      }

      messages.push({
        role: 'tool',
        toolCallId: tc.id,
        name: tc.name,
        content: out.outputForModel,
      });
      this.persistAndPushTask(task);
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
          '[实拍视觉反馈] 以上是刚刚 inspect_webpage 渲染出的真实画面截图。请直接用肉眼检查：各核心区域（如半透明水域与水下剖面、泊位船只与驾驶舱、码头与建筑可见室内、灯塔与远山、雨丝与轮廓线、Tour 相机构图）是否都在正确方位且无遮挡/无错位线网？若画面有任何缺失、背对遮挡或镜头异常，请立即继续调用 edit_file / write_file 修复并再次截图确认！',
        imageDataUrls,
      });
    }

    const maxRepeat = Math.max(0, ...seenErrorSignatures.values());
    if (consecutiveErrors >= 3 || maxRepeat >= 2) {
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
