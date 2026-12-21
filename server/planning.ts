import { WorkContext, projectQuery } from './workContext';
import { modulePlan, modulePlanner } from './modulePlan';
import { digest } from './runStore';
import { readablePaths, scopedReadTools, type WorkspaceAction } from './workspaceAction';
import { planPerspectives } from './projectDesign';
import { checkProjectFiles, codingPlan, engineeringPlanner, projectPlanTool, sizeCodingNodes, type CodingProject } from './programming';
import { RunFailure, modelFailure } from './failures';
import { randomUUID } from 'node:crypto';
import type { AcceptanceCheck, AgentToolCallItem, StreamItem } from '../src/types/domain';
import type { VerificationCheck } from '../src/types/verification';
import type { AgentRuntime } from './agentRuntime';
import type { ChatMessage } from './adapters';
import { assistantTurn } from './modelLimits';
import type { DeliveryInput, ModelPair } from './deliveryEngine';
import { nowTimeStr, parseCoordinatorPlan } from './routing';
import { requiredSkillsFor, rankModelsForSlotOrSkills, type ExecutedToolTelemetry } from './scoring';
import { allowedCall, textList } from './protocol';
import { parseProbes } from './probes';
import { compileGraph } from './dag';
import { testPath, pairedTests } from './localInputs';
import { assertProjectRevision, projectPrompt, type ProjectMemory } from './context';
import { executeAgentTool, getCoordinatorTools, type ToolExecutionContext } from './tools';
import { inspectWorkspace } from './workspace';

type PlanningInput = Pick<DeliveryInput, 'task' | 'run' | 'candidatePool' | 'confirmedRequest' |
  'originalSlots' | 'inference' | 'recordAction'> & { head: ModelPair; memory: ProjectMemory[] };

// A planner sometimes repeats a frozen command check verbatim instead of
// returning its string. Accept only the same command and expected outcome.
export function planCommands(value: unknown, frozen: VerificationCheck[]) {
  if (textList(value, 12)) return value;
  if (!Array.isArray(value) || value.length > 12) return;
  const commands = value.map(row => {
    if (typeof row === 'string') return row;
    if (!row || typeof row !== 'object' || Array.isArray(row) ||
        Object.keys(row).some(k => k !== 'command' && k !== 'exitCode')) return;
    const match = frozen.find(k => k.kind === 'command' && k.command === row.command &&
      (k.exitCode ?? 0) === (row.exitCode === undefined ? 0 : row.exitCode));
    return match?.kind === 'command' ? match.command : undefined;
  });
  return textList(commands, 12) ? commands : undefined;
}

// Assign each node its own file obligations plus the shared checks. Unknown
// ids must reach compileGraph so they are rejected instead of disappearing.
export function bindNodeChecks(nodes: unknown, criteria: AcceptanceCheck[]) {
  const relevant = (files: string[]) => criteria.filter(c =>
    !c.checks?.some(k => k.kind === 'diff') ||
    c.checks.some(k => k.kind === 'diff' && files.includes(k.target)),
  ).map(c => c.id);
  if (Array.isArray(nodes)) {
    for (const node of nodes) {
      if (!Array.isArray(node?.files) || !Array.isArray(node.acceptance)) continue;
      const unknown = node.acceptance.filter((id: string) => !criteria.some(c => c.id === id));
      node.acceptance = [...new Set([...relevant(node.files), ...unknown])];
    }
  }
  return relevant;
}

export async function planTask(runtime: AgentRuntime, input: PlanningInput) {
  const { task, head, run, candidatePool, originalSlots, memory, recordAction } = input;
  const { signal } = run.controller;
  const workspacePath = task.workspacePath!;
  const wsInfo = inspectWorkspace(workspacePath);
  task.workspaceLabel = wsInfo.label;
  task.branchOrCollection = wsInfo.branch;
  task.worktreeCount = wsInfo.worktreeCount;
  const activeTier = task.runtime!.tier ?? runtime.db.getSettings().activePermissionTier;
  const access=readablePaths(runtime.db.runs.get<WorkspaceAction>(task.runtime!.runId,'workspaceAction'));
  if(access)wsInfo.topFiles=wsInfo.topFiles.filter(f=>access.includes(f));
  const headToolRecords: ExecutedToolTelemetry[] = [];
  const headToolCtxBase = (): ToolExecutionContext => ({
    workspacePath, mode: task.mode, roleTitle: '主控', modelName: head.model.name, activeTier,
    rules: run.rules ?? runtime.db.getPolicyRules(), taskApprovedResources: runtime.taskApprovedCommands.get(task.id) ?? new Set(),
    isolatedCommand: runtime.isolatedCommand, vault: runtime.vault, signal, touchedFiles: new Set(),
    requestPermission: prompt => runtime.requestInteractivePermission(task, '主控', head.model.name, prompt, signal),
  });
  const runId = task.runtime!.runId;
  const journal = runtime.db.runs;
  const saved = journal.get<{ plan: DeliveryInput['plan']; headItem: StreamItem; headToolRecords: ExecutedToolTelemetry[] }>(runId, 'plan');
  if (saved) {
    task.runtime!.plannedSkills = saved.plan.requiredSkills;
    const headItem = task.stream.find(s => s.id === saved.headItem.id) ?? saved.headItem;
    return { ...saved, headItem, headToolCtxBase, wsInfo };
  }
  const local = task.runtime!.executionPath==='local';
  if (local || task.runtime!.executionPath === 'solo') {
    const headItem = task.stream.find(item => item.id === task.alignment?.itemId);
    const targets = journal.get<string[]>(runId,'automaticTargets');
    if (!headItem || !targets || (!local&&!targets.length)) throw new RunFailure('conflict','单 Agent 的原始执行范围已丢失');
    const plan: DeliveryInput['plan'] = {
      message: local?'仅运行指定检查':'单 Agent · ' + targets.join('、'), executionMode:'fast',
      continueTask:true, adjustmentRequested:false, assignments:[],
      executionBrief:local?'保留工作区原样':'只修改 ' + JSON.stringify(targets) + '，覆盖需求的边界条件，保留已有接口和无关改动。',
    };
    return {plan, headItem, headToolRecords, headToolCtxBase, wsInfo};
  }
  const tools = scopedReadTools(getCoordinatorTools().filter(t => ['list_files', 'read_file', 'search_files'].includes(t.name)),access);
  const workContext=new WorkContext(journal,task,'plan',workspacePath,access,headToolCtxBase().rules,
    s=>runtime.vault.redact(s));
  if(!access||access.length)tools.push(projectQuery);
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
    requiredSkills: requiredSkillsFor(task, 'right_arm'),
  });
  const project=journal.get<CodingProject>(runId,'codingProject');
  const systemPrompt = project ? engineeringPlanner : '你是弗兰肯斯坦工作台的主控。需求已确认，清单不可改写。只读定位，按难度、权限与预算安排执行。' +
    '简单单点用 fast，常规任务 standard，可分割的跨模块任务 cooperate 并用 parallelSubtask 明确副手范围，复杂同题择优 compete。' +
    '多文件且有依赖的任务优先使用 cooperate 及 nodes 数组。assignments 只用于调整槽位模型（slotId/modelId/reason），不能用来放任务节点；任务拆解和依赖必须放在 nodes。' +
    '每个节点都必须是会写入至少一个文件的执行节点，files 必须是工作区相对路径且非空；只读验证、审查或提交不要列为节点，统一验证由系统执行。单文件单点任务不要创建 nodes。' +
    '每个节点独占明确文件，先冻结公共接口，dependencies 引用节点编号，acceptance 覆盖全部必验编号，' +
    '节点总预算不得超过余款。节点格式 {"id":"api","owner":"right_arm","input":"需求","output":"实现","files":["src/api.ts"],"contract":"导出函数签名","dependencies":[],"acceptance":["C1"],"budgetCny":1,"timeoutMs":120000,"retries":1}。owner 仅 right_arm 或 left_arm。' +
    '所有候选统一运行真实验证命令，禁止提权；验证在隔离副本运行，副本不含 .git，不要生成 git 类验证命令，改用测试或直接文件检查。剩余元 ' + (task.budgetCny - task.spentCny) + '，权限 ' + activeTier +
    (task.runtime!.requirement!.acceptance.some(c => c.checks?.some(k =>
      k.kind === 'assertion' || k.kind === 'browser' || k.kind === 'replay')) ?
    '。冻结的检查由系统自动运行，不要重复。按需设置额外 probes 数组，每条绑定 criterion 和 file。data 用 JSON pointer 与 expected 标量，spatial 用 left、right 指向三维 min/max 包围盒，relation 可选 above、contains、separated。' +
    'api 调用 JS 模块导出的 handle(Request) 返回 Response，需 method、url 相对路径、status。检查响应字段时加 pointer、expected。接口耗时由同一次调用实测。需要连续请求时用 next 数组，后续项沿用同一文件，restart:true 表示新进程，concurrent:true 表示与上一项并发。performance 只用于命令，需 command 和 maxMs。' +
    '有保存和重开要求且契约适配时用 fullstack。给 HTML file、width、height、JS handler 的 handle(Request)、同一路径 url(/api/ 下)、POST 成功 status、提交和重开 GET 共有字段 pointer、三个不同 #id 的 input、click、target、合成输入 value、初始 beforeText、保存及重开均包含一次输入值的完整 text。需要页面与命令权限。' +
    'viewport、interaction 或 desktop 用 width、height、target 选择器和可选 separateFrom 量测元素，交互另需 click 或 input 与 value，text 为操作后完整可见文字。可加 beforeText 核对初始值，repeatText 核对再次点击。普通点击和表单行为使用 interaction 或 desktop，首页截图不能证明操作结果。禁止提供脚本。' : '') +
    '。可用 requiredSkills 补充执行所需技能（能力 ID 数组）。只用候选目录中精确 id 调整未锁定角色，仅本任务生效。输出 JSON {"message":"分工说明","adjustmentRequested":false,"continueTask":true,"assignments":[],"nodes":[],"executionMode":"standard","executionBrief":"","parallelSubtask":"","verificationCommands":[]}。';
  const automatic = journal.get<string[]>(runId,'automaticTargets');
  const modules = automatic?.filter(f=>!testPath.test(f)) ?? [];
  const requested = task.preferences?.mode && task.preferences.mode!=='auto'
    ? task.preferences.mode : task.runtime!.requirement!.routing?.mode;
  const split = modules.length>=2 && (!requested || requested==='cooperate');
  if(project && !project.shortCycle && journal.get(runId,'projectProtocol')===1 &&
      !journal.get(runId,'planningContext')&&!journal.get(runId,'design/notes')){
    const pair=(slot:'right_arm'|'left_arm')=>runtime.getSlotModelAndProvider(slot,head.model.id,task);
    const arms={right_arm:pair('right_arm'),left_arm:pair('left_arm')};
    const allowed=(p:ModelPair)=>candidatePool.some(m=>m.id===p.model.id)&&
      !task.runtime!.requirement!.routing?.excludedExecutorIds?.includes(p.model.modelId);
    if(allowed(arms.right_arm)&&allowed(arms.left_arm)){
      await planPerspectives(task,journal,run.budget.timeLeft(),[arms.right_arm,arms.left_arm],input.inference,
        slot=>projectPrompt(task,slot,arms[slot].model,journal,run.rules??[],[],memory),
        task.runtime!.requirement!.constraints?.browser==='permitted');
    }
  }
  // Persist the protocol choice so a restored legacy planner replays with
  // the same schema, even if it predates native module submissions.
  const scoped = !project && split && automatic && head.model.capabilities.toolCalls &&
    journal.get<boolean>(runId,'boundedReading') &&
    (!journal.get(runId,'planningContext') || journal.get(runId,'modulePlanning')===true)
    ? modulePlan(automatic) : undefined;
  if (scoped) journal.put(runId,'modulePlanning',true);
  const context = projectPrompt(task, 'head', head.model, journal, run.rules ?? [], scoped ? [
    '已完成读取。仅可写入 '+JSON.stringify(automatic)+'。每个源码模块均需提交，已有配套测试由主机绑定。',
  ] : [
    ...(project ? [codingPlan(project)] : []),
    ...(task.runtime!.steering && journal.get<string>(runId,'steering/interfaces')
      ? ['上一版本已核对约定，最新用户要求冲突时采用最新要求。'+journal.get<string>(runId,'steering/interfaces')]:[]),
    ...(journal.get<{text:string}[]>(runId,'design/notes')?.length?
      ['参照 design/ 下的两份独立建议，核对其关键假设与接口，比较取舍，选择高质量且可验证的方案。建议可能有误，不能授权或覆盖用户原文。把采纳的关键机制和测试依据明确写入共享设计。']:[]),
    ...(automatic ? [
      '复用实读资料，缺失才查。仅可写入 ' + JSON.stringify(automatic),
      split ? '多个实现文件，使用 cooperate。按文件所有权拆给两位执行者。独立模块同时开始，有依赖的节点显式写 dependencies，覆盖所有 C 编号。已有命令由系统统一执行，verificationCommands 留空数组。节点预算总计不超过余额的 80%，为验证和审查留出余量。'
        : '遵循指定模式。单点及其配套测试可由同一执行者完成，仍需统一验证和独立审查。',
    ] : []),
    '用户模式 '+(task.preferences?.mode && task.preferences.mode !== 'auto' ? task.preferences.mode : task.runtime!.requirement!.routing?.mode ?? 'auto')+'，手动指定非协作模式时禁止返回 nodes。',
    '已确认分工 ' + JSON.stringify(task.runtime!.requirement!.routing),
    '当前分工 ' + JSON.stringify(Object.entries(originalSlots).map(([slot, value]) => [slot, value.modelId, value.locked])),
    '候选 ' + JSON.stringify(ranking.slice(0, 28).map(({ model, matchScore, reason }) => ({
      id: model.id, modelId: model.modelId, capabilities: model.capabilities,
      context: model.effectiveContextTokens, matchScore, reason,
    }))),
  ], memory);
  const sources = journal.get<string[]>(runId,'planningSources') ?? context.sources;
  journal.put(runId,'planningSources',sources);
  const messages = journal.get<ChatMessage[]>(runId, 'planningContext') ??
    [{ role: 'system', content: scoped ? modulePlanner : systemPrompt }, { role: 'user', content: context.text }] as ChatMessage[];
  journal.put(runId, 'planningContext', messages);
  const before = task.spentCny;
  // Locked roles still need enough read-only inspection to produce a grounded
  // plan (especially in benchmark containers where every slot is locked).
  const submission=project&&head.model.capabilities.toolCalls
    ? projectPlanTool(task.runtime!.requirement!.acceptance.map(c=>c.id)) : scoped?.tool;
  const maxSteps = submission ? 7 : 6;
  const readKeys=new Set<string>();
  let repairedGraph=false;
  let finishOnly=false;
  for (let step = 0; step < maxSteps; step++) {
    // Preserve five optional read turns and a chance to correct the graph
    // even when all of those turns are used. Never silently drop the tools.
    if(submission&&!finishOnly&&(step>=maxSteps-2||repairedGraph)){
      finishOnly=true;
      if (!scoped || !repairedGraph) messages.push({role:'user',content:'只读阶段已结束。请依据现有证据只调用一次 '+submission.name+' 提交完整分工。把不影响接口的未决细节交给实际实现者核对。'});
    }
    const available=submission?(finishOnly?[submission]:[submission,...tools]):
      step+1===maxSteps?undefined:tools;
    const fitted=workContext.fit(messages,head.model,available,step);
    if(fitted!==messages){
      messages.splice(0,messages.length,...fitted);
      sources.push('context/plan/'+step);
    }
    const { res } = await runtime.completeForSlot(task, 'head', head, {
      itemId: headItem.id, roleTitle: '主控', sources, operation: 'plan/' + step, requireResponse: true,
      iterationEffort: project?.shortCycle && step===0 ? 'low' : undefined,
      systemPrompt: messages[0].content, messages,
      tools: available, cwd: workspacePath, signal,
      onDelta: () => {},
    }, false);
    assertProjectRevision(task);
    if (res.error || !res.usedRealApi) throw modelFailure(res, res.error || '主控未返回有效计划');
    headItem.tokens = (headItem.tokens ?? 0) + res.tokens;
    headItem.latencyMs = (headItem.latencyMs ?? 0) + res.latencyMs;
    headItem.executionSource = res.source;
    const submitting=submission&&res.toolCalls.some(tc=>tc.name===submission.name);
    const correct=(detail:string)=>{
      repairedGraph=true;
      messages.push(assistantTurn(res));
      if(res.toolCalls.length){
        for(const tc of res.toolCalls)messages.push({role:'tool',name:tc.name,toolCallId:tc.id,content:detail});
      }else messages.push({role:'user',content:detail});
    };
    if(submitting&&(res.toolCalls.length!==1||!allowedCall(res.toolCalls[0],[submission],workspacePath))){
      const problem=scoped?'提交无效。单独调用 submit_module_plan，只填 executionBrief、modules，使用完整的源码路径。':'本轮未执行。请单独提交一次 submit_project_plan，仅填写 message、executionBrief、nodes，验收编号按清单填写。';
      if(repairedGraph||step+1===maxSteps)throw new RunFailure('planning',problem);
      correct(problem);
      continue;
    }
    if (res.toolCalls.length&&!submitting) {
      messages.push(assistantTurn(res));
      let novel=false;
      for (const tc of res.toolCalls) {
        await run.checkpoint();
        assertProjectRevision(task);
        if (!tools.some(t => t.name === tc.name))
          throw new RunFailure('permission', '主控只允许使用已开放的只读工具');
        // A denied read has no side effect. Keep it out of the source list,
        // and let the bounded planning loop finish with the available files.
        const key=digest([tc.name,tc.arguments]);
        const permitted=!finishOnly&&(!submission||!readKeys.has(key))&&allowedCall(tc, tools, workspacePath);
        if(permitted){
          readKeys.add(key);
          novel=true;
        }
        const out = permitted
          ? tc.name==='project_query' ? workContext.observe(tc.arguments,step+'/'+toolCalls.length)
            : await executeAgentTool(tc, headToolCtxBase())
          : { status: 'blocked' as const, label: tc.name, durationMs: 0,
              detail: readKeys.has(key)?'之前已读取相同内容':'读取阶段、范围或工具参数不符合限制，未执行',
              outputForModel: '此读取未执行。只能使用项目快照内的非敏感资料。不要重试同一请求，依据已有资料继续规划。' };
        assertProjectRevision(task);
        if (out.status==='done') sources.push('tool/'+tc.name+'/'+String(tc.arguments.path ?? '.'));
        headToolRecords.push({ name: tc.name, path: typeof tc.arguments.path === 'string' ? tc.arguments.path : undefined, status: out.status });
        toolCalls.push({ id: tc.id, label: out.label, detail: out.detail, durationMs: out.durationMs, status: out.status });
        messages.push({ role: 'tool', toolCallId: tc.id, name: tc.name, content: out.outputForModel });
        runtime.persistAndPushTask(task);
      }
      if(submission&&!novel&&!finishOnly){
        finishOnly=true;
        messages.push({role:'user',content:'没有新的可读证据。请只调用 '+submission.name+' 提交分工。'});
      }
      continue;
    }
    // parseCoordinatorPlan already handles a bare object, fenced JSON and a
    // short intro/outro around the object; parsing raw text avoids losing a
    // valid plan to the stricter whole-body objectFrom helper.
    let submitted = submitting ? res.toolCalls[0].arguments : undefined;
    if (submitted && scoped) {
      try {
        submitted = scoped.bind(submitted,task.budgetCny-task.spentCny,run.budget.timeLeft());
      } catch (error) {
        if (!(error instanceof RunFailure) || repairedGraph || step+1===maxSteps) throw error;
        correct(error.message+'。用 submit_module_plan 重新提交全部模块。');
        continue;
      }
    }
    const plan = parseCoordinatorPlan(submitted?JSON.stringify({
      ...submitted,adjustmentRequested:false,assignments:[],continueTask:true,
      executionMode:'cooperate',verificationCommands:[],
    }):res.text);
    if ((project||scoped) && !plan && step+1<maxSteps && !repairedGraph) {
      correct(submission?'没有收到完整分工。请用 '+submission.name+' 提交原方案。':'没有读到完整的规划 JSON。保留原方案并按系统指定结构返回完整 JSON。');
      continue;
    }
    if (plan?.verificationCommands !== undefined) {
      const approved = task.runtime!.requirement!.acceptance.flatMap(c => c.checks ?? []);
      const commands = planCommands(plan.verificationCommands, approved);
      if (!commands) throw new RunFailure('planning', '主控验证命令格式或预期退出码与验收要求不一致');
      plan.verificationCommands = commands;
    }
    if (plan && (
      (plan.executionMode !== undefined && !['fast','standard','cooperate','compete'].includes(plan.executionMode)) ||
      [plan.parallelSubtask, plan.executionBrief].some(v => v !== undefined && typeof v !== 'string')))
      throw new RunFailure('planning', '主控计划字段不符合协议');
    if (!plan || !plan.message.trim()) {
      const preview = runtime.vault.redact(res.text || '').replace(/\s+/g, ' ').slice(0, 2400);
      throw new RunFailure('planning', '主控未返回符合协议的计划，未开始执行。' + (preview ? ' 输出：' + preview : ''));
    }
    task.runtime!.plannedSkills = plan.requiredSkills;
    plan.probes = parseProbes(plan.probes,workspacePath,task.runtime!.requirement!.acceptance.map(c=>c.id));
    const criteria=task.runtime!.requirement!.acceptance;
    const budget=task.budgetCny-task.spentCny;
    try {
      if(project){
        if(plan.adjustmentRequested||plan.assignments.length||plan.probes?.length||
            plan.verificationCommands?.some(cmd=>!criteria.some(c=>c.checks?.some(k=>k.kind==='command'&&k.command===cmd))))
          throw new RunFailure('planning','保留已确认的角色、权限和检查。不要补充命令、探针或模型分配');
        plan.executionMode='cooperate';
        plan.nodes=sizeCodingNodes(plan.nodes,project,criteria.map(c=>c.id),budget,run.budget.timeLeft());
      }
      const relevant = bindNodeChecks(automatic ? plan.nodes : undefined, criteria);
      let nodes=compileGraph(plan.nodes, workspacePath,budget,criteria.map(c=>c.id));
      // If planning omitted the split, the already frozen independent file
      // obligations still define disjoint ownership. Do not guess a dependency
      // order, expand scope or replace a planner's dependency graph.
      if (split && !nodes.length && automatic && modules.length<=8 &&
          automatic.every(f=>modules.includes(f)||modules.filter(source=>pairedTests(source).includes(f)).length===1)) {
        const inputs=journal.get<{source:string;text:string}[]>(runId,'referenceFiles') ?? [];
        const independent=modules.every(file=>{
          const input=inputs.find(i=>i.source==='tool/read_file/'+file);
          return input && !/\b(?:import|require|from|include)\b/.test(input.text);
        });
        if (independent) {
          nodes=compileGraph(modules.map((file,i)=>{
            const files=automatic.filter(f=>f===file||pairedTests(file).includes(f));
            return {id:'module-'+(i+1),owner:i%2?'left_arm':'right_arm',input:file,output:file,files,
              contract:'保留原有对外接口，只完成 '+files.join('、')+' 的要求。',
              dependencies:[],acceptance:relevant(files),budgetCny:budget*0.7/modules.length,
              timeoutMs:120000,retries:1};
          }),workspacePath,budget,criteria.map(c=>c.id));
          plan.executionMode='cooperate';
          plan.message='按已核对的文件分别执行，合并后统一验证。';
        }
      }
      if(automatic && nodes.length && (nodes.some(n=>n.files.some(f=>!automatic.includes(f))) ||
          automatic.some(f=>!nodes.some(n=>n.files.includes(f)))))
        throw new RunFailure('planning','分工文件和已核对的范围不一致');
      if(project)checkProjectFiles(project,workspacePath,nodes.flatMap(n=>n.files));
      task.runtime!.nodes=nodes;
    } catch (error) {
      // An automatic split can be corrected once while still in the read-only
      // planning stage. The new graph must pass the exact same validator.
      if (!project && (!automatic || !split) || repairedGraph || step+1===maxSteps || !(error instanceof RunFailure) ||
          error.cause!=='planning'||!plan.continueTask) throw error;
      correct('当前分工不能执行。'+runtime.vault.redact(error.message).slice(0,600)+
        (scoped ? '。通过 submit_module_plan 重新提交每个源码文件和依赖的路径。' :
          (submission?'。通过 submit_project_plan 重新提交完整分工。':'。按原要求重新返回完整 JSON。')+
          '每个目标只安排一个节点负责，依赖引用节点 id，覆盖所有验收编号，保持原权限和分工范围。'));
      continue;
    }
    headItem.content = plan.message;
    headItem.streaming = false;
    runtime.bumpRoleTokens(task, 'head', headItem.tokens);
    if (plan.adjustmentRequested && plan.assignments.length) {
      const permitted = plan.assignments.filter(a => !['right_arm','left_arm'].includes(a.slotId) ||
        !task.runtime!.requirement!.routing?.excludedExecutorIds?.includes(a.modelId));
      const applied = runtime.applySlotAssignmentList(task, permitted, head.model, originalSlots,
        candidatePool, '主控会话选角', true, { source: 'coordinator' });
      if (applied.error) throw new RunFailure('planning', applied.error);
    }
    recordAction(head.model, { slotId: 'head', roleTitle: '主控', roleKey: 'head', roleKind: 'coordinator',
      model: head.model, usedRealApi: true, toolCalls: headToolRecords, reasoningOnlyNudges: 0,
      repeatErrorLoops: 0, touchedFiles: [], tokens: headItem.tokens, latencyMs: headItem.latencyMs,
      costCny: task.spentCny - before, summaryText: plan.message.slice(0, 240) });
    runtime.persistAndPushTask(task);
    journal.put(runId, 'plan', { plan, headItem, headToolRecords });
    return { plan, headItem, headToolRecords, headToolCtxBase, wsInfo };
  }
  throw new RunFailure('planning', '已达到规划步数上限，未取得有效计划。');
}
