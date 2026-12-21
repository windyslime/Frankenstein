import { retiredDispatch } from './legacyModels';
// pnpm exec tsx scripts/verify-workbuddy.ts
// Read the current daemon's provider metadata only. All writes go to a disposable instance.
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHistoricalReplayServer } from './replay/server';
import { createFrankensteinServer } from '../server/index';
import { createEmptyRig } from '../src/data/anatomicalSlots';
import { isWorkBuddy, workBuddyConfigError } from '../src/services/workbuddy';
import type { ModelConfig, ProviderConfig, TaskRecord } from '../src/types/domain';

const marker = 'WORKBUDDY_OK';
const command = 'echo ' + marker;
const taskId = 'workbuddy-check';

async function getProvider() {
  const port = Number(process.env.FRANKENSTEIN_PORT || 8787);
  const response = await fetch(`http://127.0.0.1:${port}/api/bootstrap`, {
    signal: AbortSignal.timeout(10000), redirect: 'error',
  });
  if (!response.ok) throw new Error('请先启动本地引擎。');
  const { providers } = await response.json() as { providers: ProviderConfig[] };
  const matches = providers.filter(isWorkBuddy);
  const provider = process.env.WORKBUDDY_PROVIDER_ID
    ? matches.find(p => p.id === process.env.WORKBUDDY_PROVIDER_ID)
    : matches.length === 1 ? matches[0] : undefined;
  if (!provider) throw new Error('请先配置 WorkBuddy。存在多个配置时请用 WORKBUDDY_PROVIDER_ID 指定。');
  const error = workBuddyConfigError(provider);
  if (error) throw new Error(error);
  const base = new URL(provider.baseUrl);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) {
    throw new Error('此验证仅支持本机 WorkBuddy 网关。');
  }
  return provider;
}

async function check() {
  if(process.argv.includes('--live')) retiredDispatch();
  if(process.argv.includes('--fixture') && (process.env.FRANKENSTEIN_DISABLE_KEYCHAIN!=='1' ||
     process.env.WORKBUDDY_FIXTURE_KEY!=='workbuddy-fixture-only')) retiredDispatch();
  const provider = await getProvider();
  if(process.argv.includes('--fixture') && provider.apiKeyRef!=='ENV://WORKBUDDY_FIXTURE_KEY') retiredDispatch();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-check-'));
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  const factory = process.argv.includes('--fixture') && !process.argv.includes('--workflow')
    ? createHistoricalReplayServer : createFrankensteinServer;
  const app = factory({
    dataDir: path.join(dir, 'db'), defaultWorkspace: workspace, workBuddyModelIds: provider.allowedModelIds,
  });
  const { db, orchestrator, server } = app;
  const deadline = setTimeout(() => orchestrator.abortTaskRun(taskId), 180_000);
  try {
    db.saveProviders([provider]);
    db.saveModels([]);
    if (!app.vault.getSecretStatus(provider.apiKeyRef).hasSecret) {
      throw new Error('临时实例无法读取该密钥。请通过系统钥匙串或与服务商引用同名的环境变量提供模型 API Key。');
    }
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    async function post(route: string, body = {}) {
      const response = await fetch(api + route, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(190_000),
      });
      if (!response.ok) throw new Error(`${route} HTTP ${response.status}`);
      return response.json();
    }

    const route = '/providers/' + encodeURIComponent(provider.id);
    const { result } = await post(route + '/test');
    if (!result.ok) throw new Error(result.detail);
    console.log(provider.baseUrl, provider.protocol, result.detail);
    const sync = await post(route + '/sync-models');
    const models = db.getModels();
    if (!sync.ok || !models.length || sync.addedCount !== models.length ||
      models.some(m => m.providerId !== provider.id) ||
      new Set(models.map(m => m.modelId)).size !== models.length) {
      throw new Error('模型目录同步或持久化失败。');
    }
    console.log(sync.detail);
    if (!process.argv.includes('--fixture')) return;
    const workflow = process.argv.includes('--workflow');

    function select(id: string): ModelConfig {
      const model = models.find(m => m.modelId === id);
      if (!model) throw new Error(`同步目录缺少 ${id}，请检查网关模型授权或指定其他模型。`);
      return model;
    }
    // This diagnostic exercises one gateway only. Direct Flash belongs to the full rig.
    const head = select(process.env.WORKBUDDY_HEAD || 'glm-5.4');
    const executor = select(process.env.WORKBUDDY_EXECUTOR || 'minimax-m4');
    const reviewer = select(process.env.WORKBUDDY_REVIEWER || 'glm-5.4');
    if (head.id === executor.id) throw new Error('主控和主执行需使用不同模型。');
    const slots = createEmptyRig();
    for (const slot of Object.values(slots)) {
      slot.locked = true;
      slot.modelId = slot.slotId === 'right_arm' ? executor.id : slot.slotId === 'torso' ? reviewer.id : head.id;
    }
    if (workflow) {
      if (reviewer.modelId === executor.modelId) throw new Error('盲审需使用不同于执行者的模型。');
      slots.throat.modelId = executor.id;
    }
    db.saveRigSlots(slots);
    db.saveSettings({ activePermissionTier: 'review' });
    const handled = new Set<string>();
    orchestrator.events.on('sse', ({ type, payload }: { type: string; payload: TaskRecord }) => {
      if (type !== 'task_updated' || payload.id !== taskId) return;
      const item = payload.stream.at(-1);
      const permission = item?.permission;
      if (!item || permission?.decision !== 'pending' || handled.has(item.id)) return;
      handled.add(item.id);
      const allowed = workflow ? 'write_file answer.txt' : command;
      const decision = permission.commandOrResource === allowed ? 'approved' : 'rejected';
      // The resolver is registered immediately after the event is sent.
      queueMicrotask(() => orchestrator.resolvePendingPermission(taskId, item.id, decision, 'once'));
    });

    const task: TaskRecord = {
      id: taskId, title: 'WorkBuddy 协作验证', mode: 'frankenstein', state: '新建', paused: false,
      workspacePath: workspace, workspaceLabel: 'workspace', branchOrCollection: '', worktreeCount: 0,
      turnCount: 0, spentCny: 0, budgetCny: 5, coordinatorModelId: head.id, pendingCoordinatorModelId: null,
      brief: { goal: '验证命令输出', scope: 'workspace', acceptanceCriteria: [], confirmedDecisions: [], openQuestions: [] },
      stream: [], roleProfiles: [], diffFiles: [], ledger: [],
      terminalOutput: { command: '', exitCode: 0, durationMs: 0, lines: [] },
    };
    if (workflow) {
      await post('/tasks', { task });
      const message = async (body: object): Promise<TaskRecord> =>
        (await post('/tasks/' + taskId + '/messages', { ...body, wait: true })).task;
      db.knowledge.edit(workspace, { action: 'save', text: '本项目长期偏好中文沟通' }, app.vault);
      const draft = await message({ content: `只新建 answer.txt，内容为单行 ${marker}，可有末尾换行，不运行任何命令。` });
      const interview = draft.stream.find(i => i.id === draft.alignment?.itemId);
      if (draft.state !== '问清需求' || !interview?.interview?.options.some(o => o.id === 'confirm') ||
          fs.readdirSync(workspace).length || handled.size || draft.delivery) {
        throw new Error('需求核对未完成，或确认前已开始执行。');
      }
      const done = await message({ decision: { itemId: interview.id, optionId: 'confirm' } });
      const report = done.delivery?.candidates.find(c => c.id === done.delivery?.selected);
      const calls = done.stream.filter(i => i.kind === 'agent' && i.roleTitle !== '统一验证');
      for (const item of calls) console.log(item.roleTitle, item.modelName, item.executionSource, item.tokens);
      const stages = ['提取需求', '独立核对', '主控', '主执行', '全新盲审'];
      const memory = db.deliveryMemory(workspace);
      if (done.running || done.state !== '已完成' || !done.alignment?.confirmed ||
          stages.some(role => !calls.some(i => i.roleTitle === role)) ||
          calls.some(i => i.executionSource !== 'cloud-api' || !i.tokens) ||
          !report?.passed || report.evidence.some(e => e.kind === 'command') ||
          !report.checks.length || report.checks.some(c => !c.met || !c.evidence?.length) ||
          ['user', 'project', 'model', 'experience'].some(key => !memory[key]?.length) ||
          fs.readdirSync(workspace).join() !== 'answer.txt' ||
          ![marker, marker + '\n', marker + '\r\n'].includes(fs.readFileSync(path.join(workspace, 'answer.txt'), 'utf8'))) {
        throw new Error(`确认流程未通过（${done.state}）${done.stream.at(-1)?.verdict?.recommendation ?? ''}`);
      }
      console.log('确认流程通过', done.delivery?.mode, report.checks.length, '项，四类记忆已写入');
      return;
    }
    // This non-interactive connectivity probe exercises exactly three model
    // calls. Use the same direct task entry as other headless diagnostics.
    db.saveTask(task);
    const content = `仅验证终端输出。主控直接安排主执行运行 \`${command}\`，报告输出与退出码，由审查核对。不要读写文件、创建角色、联网或运行其他命令。无需额外规划或测试命令。各角色简短回复。`;
    const { task: done } = await post('/tasks/' + taskId + '/messages', { content, wait: true }) as { task: TaskRecord };
    const agents = done.stream.filter(item => item.kind === 'agent');
    for (const item of agents) {
      console.log(item.slotId, item.modelName, item.executionSource, item.latencyMs + 'ms');
    }
    for (const [slot, model] of [['head', head], ['right_arm', executor], ['torso', reviewer]] as const) {
      if (!agents.some(a => a.slotId === slot && a.modelName === model.name && a.content?.trim() && a.tokens)) {
        throw new Error(`${slot} 没有返回有效内容，请检查该模型的对话权限。`);
      }
    }
    const output = done.terminalOutput;
    if (done.running || done.state !== '已完成' || agents.some(a => a.executionSource !== 'cloud-api') ||
      output.command !== command || output.exitCode !== 0 || !output.lines.includes(marker)) {
      throw new Error(`协作未通过（${done.state}），需所有角色真实返回且命令输出正确。`);
    }
    console.log('协作通过', marker, 'exit', output.exitCode);
  } finally {
    clearTimeout(deadline);
    orchestrator.abortTaskRun(taskId);
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

check().catch(error => {
  console.error(error instanceof Error ? error.message : 'WorkBuddy 验证失败');
  process.exitCode = 1;
});
