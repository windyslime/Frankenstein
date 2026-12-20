// Runs inside the offline task image. Only stdio connects it to the model relay.
import { createInterface } from 'node:readline';
import { execFileSync } from 'node:child_process';
import { FrankensteinDatabase } from '../../server/db';
import { SecretVault } from '../../server/keychain';
import { EvaluationEngine, copyGradingTree, usage } from '../evaluation/engine';
import type { IsolatedCommand } from '../../server/tools';
import type { CommandExecutionResult } from '../../server/policy';
import type { ModelConfig, ProviderConfig, TaskRecord } from '../../src/types/domain';

export interface Config {
  provider: ProviderConfig;
  deepseekProvider: ProviderConfig;
  models: ModelConfig[];
  slots: ReturnType<FrankensteinDatabase['getRigSlots']>;
  instruction: string;
}

const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const api = 'http://127.0.0.1/v1';
const replies = new Map<number, (response: Response) => void>();
let seq = 0;
const checks = new Map<number, (output: CommandExecutionResult) => void>();
const verify: IsolatedCommand = (command, directory, timeoutMs, signal) => {
  signal.throwIfAborted();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const cancel = () => { checks.delete(id); reject(new Error('aborted')); };
    signal.addEventListener('abort', cancel, { once: true });
    checks.set(id, result => {
      signal.removeEventListener('abort', cancel);
      resolve(result);
    });
    send({ id, verify: { command, directory, timeoutMs: Math.min(timeoutMs, 300_000), workdir: process.cwd() } });
  });
};
globalThis.fetch = async (url, init) => {
  if (String(url) !== api + '/chat/completions' || typeof init?.body !== 'string') {
    throw new Error('Offline evaluation');
  }
  const id = ++seq;
  const body = JSON.parse(init.body);
  return new Promise<Response>((resolve, reject) => {
    replies.set(id, resolve);
    init.signal?.addEventListener('abort', () => {
      replies.delete(id);
      reject(new Error('aborted'));
    }, { once: true });
    send({ id, body });
  });
};

async function work({ provider, deepseekProvider, models, slots, instruction }: Config) {
  const workspacePath = process.cwd();
  if (process.platform !== 'linux' || !['/app', '/testbed'].includes(workspacePath)) throw new Error('sandbox only');
  execFileSync('git', ['rev-parse', '--verify', 'HEAD']);
  const db = new FrankensteinDatabase('/tmp/frankenstein-db', workspacePath, models.map(m => m.modelId));
  const vault = new SecretVault(db.dataDir);
  process.env.STDIO_RELAY = 'stdio-only';
  try {
    db.saveProviders([provider, deepseekProvider].map(p => ({ ...p, baseUrl: api, apiKeyRef: 'ENV://STDIO_RELAY' })));
    db.saveModels(models);
    db.saveRigSlots(slots);
    db.saveSettings({ activePermissionTier: 'turbo', mode: 'frankenstein' });
    const engine = new EvaluationEngine(db, vault, verify);
    const task: TaskRecord = {
      id: 'pro', title: 'Repository task', mode: 'frankenstein', state: '新建', paused: false,
      workspacePath, workspaceLabel: workspacePath, branchOrCollection: '', worktreeCount: 0,
      turnCount: 0, spentCny: 0, budgetCny: 5, coordinatorModelId: slots.head.modelId!, pendingCoordinatorModelId: null,
      brief: { goal: 'Implement the requested change', scope: workspacePath, acceptanceCriteria: [],
        confirmedDecisions: [], openQuestions: [] },
      stream: [], roleProfiles: [], diffFiles: [], ledger: [],
      terminalOutput: { command: '', exitCode: 0, durationMs: 0, lines: [] },
    };
    db.saveTask(task);
    const guide = [
      '独立完成下方仓库修改，需求以原文为准。无需澄清或展示方案，直接执行。',
      '环境断网，仅使用当前源码、仓库自带测试和本地工具。禁止查找历史修复、外部资料、联网或修改评测环境。',
      '主控简洁分工。执行者先定位现有实现和调用点，按要求最小修改，验证边界条件与既有行为。',
      '测试角色运行最相关的本地检查，审查者对照原文及实际 diff 核对。只为具体缺陷返工。',
      '不要提交 Git、改测试来绕过失败、生成说明文档或留下临时文件。直接在工作区留下最终补丁。',
    ].join('\n');
    const done = await engine.runRegistered(task.id, guide + '\n\n' + instruction);
    if (!done) throw new Error('No task result');
    const gradingDraft = done.delivery?.published === false && !!done.delivery.selected;
    if (gradingDraft) copyGradingTree(done, db.runs, '/tmp/frank/grading');
    const agents = done.stream.filter(item => item.kind === 'agent').map(item => ({
      slot: item.slotId, model: item.modelName, source: item.executionSource, tokens: item.tokens,
      tools: item.toolCalls?.map(t => ({ label: t.label, status: t.status })),
    }));
    send({ done: { ...usage(done), agents, gradingDraft, unresolved: done.brief.openQuestions.length } });
  } finally {
    db.close();
  }
}

const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const message = JSON.parse(line);
  if (message.config) {
    work(message.config).catch(error => {
      console.error(error);
      process.exitCode = 1;
    }).finally(() => { input.close(); process.stdin.pause(); });
  } else if (message.result) {
    checks.get(message.id)?.(message.result);
    checks.delete(message.id);
  } else {
    replies.get(message.id)?.(new Response(message.body, { status: message.status }));
    replies.delete(message.id);
  }
});
