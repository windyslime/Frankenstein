import { randomUUID } from 'node:crypto';
import type { AgentToolCallItem, StreamItem } from '../src/types/domain';
import type { AgentRuntime } from './agentRuntime';
import type { ChatMessage } from './adapters';
import type { DeliveryInput, ModelPair } from './deliveryEngine';
import { ASSIGNMENT_TOPIC, nowTimeStr, parseCoordinatorPlan } from './routing';
import { inferTaskRequiredSkills, rankModelsForSlotOrSkills, type ExecutedToolTelemetry } from './scoring';
import { allowedCall, textList } from './protocol';
import { parseProbes } from './probes';
import { compileGraph } from './dag';
import { assertProjectRevision, projectPrompt, type ProjectMemory } from './context';
import { executeAgentTool, getCoordinatorTools, type ToolExecutionContext } from './tools';
import { inspectWorkspace } from './workspace';

type PlanningInput = Pick<DeliveryInput, 'task' | 'run' | 'candidatePool' | 'confirmedRequest' |
  'originalSlots' | 'inference' | 'recordAction'> & { head: ModelPair; memory: ProjectMemory[] };

export async function planTask(runtime: AgentRuntime, input: PlanningInput) {
  const { task, head, run, candidatePool, confirmedRequest, originalSlots, memory, recordAction } = input;
  const { signal } = run.controller;
  const workspacePath = task.workspacePath!;
  const wsInfo = inspectWorkspace(workspacePath);
  task.workspaceLabel = wsInfo.label;
  task.branchOrCollection = wsInfo.branch;
  task.worktreeCount = wsInfo.worktreeCount;
  const activeTier = task.runtime!.tier ?? runtime.db.getSettings().activePermissionTier;
  const headToolRecords: ExecutedToolTelemetry[] = [];
  const allowHostRepoEdits = /frankenstein|弗兰肯斯坦|商鞅|orchestrator|rig-studio|anatomical|localBackend/i.test(confirmedRequest);
  const headToolCtxBase = (): ToolExecutionContext => ({
    workspacePath, mode: task.mode, roleTitle: '主控', modelName: head.model.name, activeTier,
    rules: run.rules ?? runtime.db.getPolicyRules(), taskApprovedResources: runtime.taskApprovedCommands.get(task.id) ?? new Set(),
    isolatedCommand: runtime.isolatedCommand, vault: runtime.vault, signal, allowHostRepoEdits, touchedFiles: new Set(),
    requestPermission: prompt => runtime.requestInteractivePermission(task, '主控', head.model.name, prompt, signal),
  });
  const runId = task.runtime!.runId;
  const journal = runtime.db.runs;
  const saved = journal.get<{ plan: DeliveryInput['plan']; headItem: StreamItem; headToolRecords: ExecutedToolTelemetry[] }>(runId, 'plan');
  if (saved) {
    const headItem = task.stream.find(s => s.id === saved.headItem.id) ?? saved.headItem;
    return { ...saved, headItem, headToolCtxBase, wsInfo, allowHostRepoEdits };
  }
  const tools = getCoordinatorTools().filter(t => ['list_files', 'read_file', 'search_files'].includes(t.name));
  const toolCalls: AgentToolCallItem[] = [];
  const headItem: StreamItem = {
    id: randomUUID(), seq: task.stream.length + 1, kind: 'agent', timestamp: nowTimeStr(),
    slotId: 'head', roleTitle: '主控', modelName: head.model.name, streaming: true, toolCalls,
  };
  task.stream.push(headItem);
  runtime.updateRigTelemetry({ head: { runtimeStatus: 'running' } });
  runtime.persistAndPushTask(task);
  const rawScores = runtime.routingScores(task);
  const ranking = rankModelsForSlotOrSkills({
    pool: candidatePool, rawScores, slotId: 'right_arm',
    requiredSkills: inferTaskRequiredSkills(task.mode, confirmedRequest, 'right_arm'),
  });
  const systemPrompt = '你是弗兰肯斯坦工作台的主控。需求已确认，清单不可改写。只读定位，按难度、权限与预算安排执行。' +
    '简单单点用 fast，常规任务 standard，可分割的跨模块任务 cooperate 并用 parallelSubtask 明确副手范围，复杂同题择优 compete。' +
    '多文件且有依赖的任务优先使用 cooperate 及 nodes 数组。assignments 只用于调整槽位模型（slotId/modelId/reason），不能用来放任务节点；任务拆解和依赖必须放在 nodes。' +
    '每个节点都必须是会写入至少一个文件的执行节点，files 必须是工作区相对路径且非空；只读验证、审查或提交不要列为节点，统一验证由系统执行。单文件单点任务不要创建 nodes。' +
    '每个节点独占明确文件，先冻结公共接口，dependencies 引用节点编号，acceptance 覆盖全部必验编号，' +
    '节点总预算不得超过余款。节点格式 {"id":"api","owner":"right_arm","input":"需求","output":"实现","files":["src/api.ts"],"contract":"导出函数签名","dependencies":[],"acceptance":["C1"],"budgetCny":1,"timeoutMs":120000,"retries":1}。owner 仅 right_arm 或 left_arm。' +
    '所有候选统一运行真实验证命令，禁止提权。剩余元 ' + (task.budgetCny - task.spentCny) + '，权限 ' + activeTier +
    (/JSON|三维|3d|页面|web|html|视口|性能|桌面|交互|点击|按钮|表单|API|接口|延迟|空间|布局|动画|浏览器/i.test(confirmedRequest) ||
      task.runtime!.requirement!.acceptance.some(c=>c.requires==='browser' || c.requires==='assertion') ?
    '。按需设置 probes 数组，每条绑定 criterion 和 file。data 用 JSON pointer 与 expected 标量，spatial 用 left、right 指向三维 min/max 包围盒，relation 可选 above、contains、separated。' +
    'api 调用 JS 模块导出的 handle(Request) 返回 Response，需 method、url 相对路径、status。检查响应字段时加 pointer、expected。接口耗时由同一次调用实测。performance 只用于命令，需 command 和 maxMs。' +
    'viewport、interaction 或 desktop 用 width、height、target 选择器和可选 separateFrom 量测元素，交互另需 click 或 input 与 value，text 为操作后完整可见文字。可加 beforeText 核对初始值，repeatText 核对再次点击。点击和表单行为必须使用 interaction 或 desktop，首页截图不能证明操作结果。禁止提供脚本。' : '') +
    '。输出 JSON {"message":"分工说明","adjustmentRequested":false,"continueTask":true,"assignments":[],"nodes":[],"executionMode":"standard","executionBrief":"","parallelSubtask":"","verificationCommands":[]}。';
  const context = projectPrompt(task, 'head', head.model, journal, run.rules ?? [], [
    '用户模式 '+(task.preferences?.mode ?? 'auto')+'，手动指定非协作模式时禁止返回 nodes。',
    '当前分工 ' + JSON.stringify(Object.entries(originalSlots).map(([slot, value]) => [slot, value.modelId, value.locked])),
    '候选 ' + JSON.stringify(ranking.slice(0, 28).map(({ model, matchScore, reason }) => ({
      id: model.id, modelId: model.modelId, capabilities: model.capabilities,
      context: model.effectiveContextTokens, matchScore, reason,
    }))),
  ], memory);
  const sources = journal.get<string[]>(runId,'planningSources') ?? context.sources;
  journal.put(runId,'planningSources',sources);
  const messages = journal.get<ChatMessage[]>(runId, 'planningContext') ??
    [{ role: 'system', content: systemPrompt }, { role: 'user', content: context.text }] as ChatMessage[];
  journal.put(runId, 'planningContext', messages);
  const before = task.spentCny;
  // Locked roles still need enough read-only inspection to produce a grounded
  // plan (especially in benchmark containers where every slot is locked).
  const maxSteps = 6;
  for (let step = 0; step < maxSteps; step++) {
    const { res } = await runtime.completeForSlot(task, 'head', head, {
      itemId: headItem.id, roleTitle: '主控', sources, operation: 'plan/' + step, requireResponse: true,
      systemPrompt: messages[0].content, messages,
      tools: step + 1 === maxSteps ? undefined : tools, cwd: workspacePath, signal,
      maxOutputTokens: 8192, onDelta: () => {},
    }, false);
    assertProjectRevision(task);
    if (res.error || !res.usedRealApi) throw new Error(res.error || '主控未返回有效计划');
    headItem.tokens = (headItem.tokens ?? 0) + res.tokens;
    headItem.latencyMs = (headItem.latencyMs ?? 0) + res.latencyMs;
    headItem.executionSource = res.source;
    if (res.toolCalls.length) {
      messages.push({ role: 'assistant', content: res.text, toolCalls: res.toolCalls });
      for (const tc of res.toolCalls) {
        await run.checkpoint();
        assertProjectRevision(task);
        if (!allowedCall(tc, tools, workspacePath))
          throw new Error('主控只允许读取当前项目的非敏感文件（拒绝 ' + tc.name + ' '
            + JSON.stringify(tc.arguments).slice(0, 360) + '）');
        const out = await executeAgentTool(tc, headToolCtxBase());
        assertProjectRevision(task);
        if (out.status==='done') sources.push('tool/'+tc.name+'/'+String(tc.arguments.path ?? '.'));
        headToolRecords.push({ name: tc.name, path: typeof tc.arguments.path === 'string' ? tc.arguments.path : undefined, status: out.status });
        toolCalls.push({ id: tc.id, label: out.label, detail: out.detail, durationMs: out.durationMs, status: out.status });
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: out.outputForModel });
        runtime.persistAndPushTask(task);
      }
      continue;
    }
    // parseCoordinatorPlan already handles a bare object, fenced JSON and a
    // short intro/outro around the object; parsing raw text avoids losing a
    // valid plan to the stricter whole-body objectFrom helper.
    const plan = parseCoordinatorPlan(res.text);
    if (plan && ((plan.verificationCommands !== undefined && !textList(plan.verificationCommands, 12)) ||
      (plan.executionMode !== undefined && !['fast','standard','cooperate','compete'].includes(plan.executionMode)) ||
      [plan.parallelSubtask, plan.executionBrief].some(v => v !== undefined && typeof v !== 'string')))
      throw new Error('主控计划字段不符合协议');
    if (!plan || !plan.message.trim()) {
      const preview = runtime.vault.redact(res.text || '').replace(/\s+/g, ' ').slice(0, 2400);
      throw new Error('主控未返回符合协议的计划，未开始执行。' + (preview ? ' 输出：' + preview : ''));
    }
    plan.probes = parseProbes(plan.probes,workspacePath,task.runtime!.requirement!.acceptance.map(c=>c.id));
    task.runtime!.nodes = compileGraph(plan.nodes, workspacePath, task.budgetCny - task.spentCny,
      task.runtime!.requirement!.acceptance.map(c => c.id));
    headItem.content = plan.message;
    headItem.streaming = false;
    runtime.bumpRoleTokens(task, 'head', headItem.tokens);
    if (plan.adjustmentRequested && plan.assignments.length) {
      const manual = ASSIGNMENT_TOPIC.test(confirmedRequest);
      const applied = runtime.applySlotAssignmentList(task, plan.assignments, head.model, originalSlots,
        candidatePool, manual ? '用户要求' : '主控会话选角', false,
        { persistGlobal: true, source: manual ? 'user' : 'coordinator' });
      if (applied.error) throw new Error(applied.error);
    }
    recordAction(head.model, { slotId: 'head', roleTitle: '主控', roleKey: 'head', roleKind: 'coordinator',
      model: head.model, usedRealApi: true, toolCalls: headToolRecords, reasoningOnlyNudges: 0,
      repeatErrorLoops: 0, touchedFiles: [], tokens: headItem.tokens, latencyMs: headItem.latencyMs,
      costCny: task.spentCny - before, summaryText: plan.message.slice(0, 240) });
    runtime.persistAndPushTask(task);
    journal.put(runId, 'plan', { plan, headItem, headToolRecords });
    return { plan, headItem, headToolRecords, headToolCtxBase, wsInfo, allowHostRepoEdits };
  }
  throw new Error('已达到规划步数上限，未取得有效计划。');
}
