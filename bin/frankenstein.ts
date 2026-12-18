#!/usr/bin/env tsx
import { isChatModel } from '../src/data/availableModels';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import type { PermissionTierId, TaskRecord, WorkMode } from '../src/types/domain';
import { FrankensteinDatabase } from '../server/db';
import { loadWorkBuddyModelIds } from '../server/localWorkBuddy';
import { SecretVault } from '../server/keychain';
import { FrankensteinOrchestrator } from '../server/orchestrator';
import { inspectWorkspace } from '../server/workspace';

const args = process.argv.slice(2);
const db = new FrankensteinDatabase(undefined, undefined, loadWorkBuddyModelIds());
const vault = new SecretVault(db.dataDir);

function printHelp() {
  console.log(`弗兰肯斯坦本地 CLI

用法:
  frankenstein init
  frankenstein provider list
  frankenstein provider add <名称> <BaseURL> <钥匙串引用>
  frankenstein model list
  frankenstein role list
  frankenstein mode set <frankenstein|shangyang>
  frankenstein policy list
  frankenstein run "<任务描述>" [--workspace <目录>] [--policy review|sandbox|auto|turbo]
  frankenstein task list
  frankenstein task show <task-id>
  frankenstein task replay <task-id>`);
}

async function main() {
  const [cmd, sub, ...rest] = args;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'init') {
    const ws = inspectWorkspace(process.cwd());
    db.saveSettings({ workspacePath: ws.path });
    console.log(`已初始化本地数据目录：${db.dataDir}`);
    console.log(`已绑定本地工作区：${ws.path} (${ws.branch})`);
    return;
  }

  if (cmd === 'provider' && sub === 'list') {
    const providers = db.getProviders();
    for (const p of providers) {
      const secret = vault.getSecretStatus(p.apiKeyRef);
      console.log(
        `${p.id.padEnd(12)} | ${p.name.padEnd(14)} | ${p.protocol.padEnd(18)} | ${secret.hasSecret ? '已配密钥' : '未配密钥'} | ${p.baseUrl}`,
      );
    }
    return;
  }

  if (cmd === 'provider' && sub === 'add') {
    const [name, baseUrl, apiKeyRef] = rest;
    if (!name || !baseUrl) {
      console.error('用法: frankenstein provider add <名称> <BaseURL> [钥匙串引用]');
      process.exitCode = 1;
      return;
    }
    const providers = db.getProviders();
    const id = `custom-${Date.now()}`;
    providers.push({
      id,
      name,
      protocol: 'openai-compatible',
      baseUrl,
      apiKeyRef: apiKeyRef || `KEYCHAIN://${name.toUpperCase()}_API_KEY`,
      accentColor: '#98a0ae',
      status: 'untested',
      cacheProfile: {
        verifiedDate: new Date().toISOString().slice(0, 10),
        sessionContinuity: '客户端历史重建',
        responseIdTtl: '未知',
        cacheType: 'stateless',
        cacheTtl: '未知',
        notes: '通过 CLI 添加',
      },
    });
    db.saveProviders(providers);
    console.log(`已添加服务商：${name} (${id})`);
    return;
  }

  if (cmd === 'model' && sub === 'list') {
    const models = db.getModels();
    for (const m of models) {
      console.log(
        `${m.id.padEnd(20)} | ${m.name.padEnd(20)} | ${m.providerName.padEnd(12)} | 阈值 ${Math.round(m.effectiveContextTokens / 1000)}K`,
      );
    }
    return;
  }

  if (cmd === 'role' && sub === 'list') {
    const rigSlots = db.getRigSlots();
    const models = db.getModels();
    for (const slot of ANATOMICAL_SLOTS) {
      const assign = rigSlots[slot.id];
      const m = models.find((item) => item.id === assign.modelId);
      console.log(
        `${slot.anatomyLabel} · ${slot.roleTitle.padEnd(6)} -> ${m ? m.name : '未分配'}${assign.locked ? ' [已锁定]' : ''}`,
      );
    }
    return;
  }

  if (cmd === 'mode' && sub === 'set') {
    const nextMode = rest[0] as WorkMode | undefined;
    if (nextMode !== 'frankenstein' && nextMode !== 'shangyang') {
      console.error('模式仅支持 frankenstein 或 shangyang');
      process.exitCode = 1;
      return;
    }
    db.saveSettings({ mode: nextMode });
    console.log(`当前模式已切换为：${nextMode === 'frankenstein' ? '弗兰肯斯坦' : '商鞅'}`);
    return;
  }

  if (cmd === 'policy' && sub === 'list') {
    const settings = db.getSettings();
    console.log(`当前权限档位：${settings.activePermissionTier}`);
    for (const r of db.getPolicyRules()) {
      console.log(`- [${r.action}] ${r.category} (${r.patterns.join(', ')})`);
    }
    return;
  }

  if (cmd === 'task' && sub === 'list') {
    for (const t of db.getTasks()) {
      console.log(`${t.id} | [${t.mode}] | ${t.state} | ${t.title}`);
    }
    return;
  }

  if (cmd === 'task' && (sub === 'show' || sub === 'replay')) {
    const taskId = rest[0] || db.getTasks()[0]?.id;
    const task = taskId ? db.getTask(taskId) : null;
    if (!task) {
      console.error('未找到任务');
      process.exitCode = 1;
      return;
    }
    console.log(`任务：${task.title} (${task.id})`);
    console.log(`状态：${task.state} · 工作区：${task.workspaceLabel} (${task.branchOrCollection})`);
    for (const ev of task.ledger) {
      console.log(
        `  #${String(ev.seq).padStart(2, '0')} [${ev.time}] ${ev.actor} (${ev.model}): ${ev.detail}`,
      );
    }
    return;
  }

  if (cmd === 'run') {
    const policyIdx = args.indexOf('--policy');
    if (policyIdx !== -1 && args[policyIdx + 1]) {
      db.saveSettings({
        activePermissionTier: args[policyIdx + 1] as PermissionTierId,
      });
    }
    const wsIdx = args.indexOf('--workspace');
    const wsArg = wsIdx !== -1 ? args[wsIdx + 1] : undefined;
    const prompt = sub;
    if (!prompt) {
      console.error('用法: frankenstein run "<任务描述>" [--workspace <目录>] [--policy sandbox]');
      process.exitCode = 1;
      return;
    }

    const settings = db.getSettings();
    let targetWs = wsArg ? path.resolve(wsArg) : settings.workspacePath;
    if (wsArg) {
      fs.mkdirSync(targetWs, { recursive: true });
      db.saveSettings({ workspacePath: targetWs });
    }
    const wsInfo = inspectWorkspace(targetWs);
    const rigSlots = db.getRigSlots();
    const models = db.getModels();
    const chatModels = models.filter(isChatModel);
    const headModelId = chatModels.find(m => m.id === rigSlots.head.modelId)?.id ?? chatModels[0]?.id;
    if (!headModelId) {
      console.error('暂无对话模型，请先在模型设置中同步或添加模型。');
      process.exitCode = 1;
      return;
    }
    const taskId = `task-cli-${Date.now()}`;
    const newTask: TaskRecord = {
      id: taskId,
      title: prompt.slice(0, 32),
      mode: settings.mode,
      state: '新建',
      paused: false,
      workspacePath: wsInfo.path,
      workspaceLabel: wsInfo.label,
      branchOrCollection: wsInfo.branch,
      worktreeCount: wsInfo.worktreeCount,
      turnCount: 0,
      spentCny: 0,
      budgetCny: 5.0,
      workflowVersion: 2,
      coordinatorModelId: headModelId,
      pendingCoordinatorModelId: null,
      brief: {
        goal: prompt.slice(0, 220),
        scope: wsInfo.label,
        acceptanceCriteria: [{ id: 'ac-cli-1', text: '改动经审查与测试验证通过', met: false }],
        confirmedDecisions: [],
        openQuestions: [],
      },
      stream: [],
      roleProfiles: [],
      diffFiles: wsInfo.diffFiles,
      terminalOutput: {
        command: '等待运行命令...',
        exitCode: 0,
        durationMs: 0,
        lines: ['Ready.'],
      },
      ledger: [],
    };
    db.saveTask(newTask);
    db.saveSettings({ activeTaskId: taskId });

    const orchestrator = new FrankensteinOrchestrator(db, vault);
    const seenToolIds = new Set<string>();
    const seenPermIds = new Set<string>();

    orchestrator.events.on('sse', (evt: { type: string; payload: unknown }) => {
      if (evt.type !== 'task_updated') return;
      const t = evt.payload as TaskRecord;
      if (t.id !== taskId) return;
      for (const item of t.stream) {
        if (item.toolCalls) {
          for (const tc of item.toolCalls) {
            if (tc.status !== 'running' && !seenToolIds.has(tc.id)) {
              seenToolIds.add(tc.id);
              console.log(`  [${tc.status}] ${tc.label} (${tc.detail})`);
            }
          }
        }
        if (
          item.kind === 'permission' &&
          item.permission?.decision === 'pending' &&
          !seenPermIds.has(item.id)
        ) {
          seenPermIds.add(item.id);
          const perm = item.permission;
          if (!process.stdin.isTTY) {
            console.log(`  [权限拦截] 非交互终端自动拒绝：${perm.commandOrResource}`);
            orchestrator.resolvePendingPermission(taskId, item.id, 'rejected', 'once');
          } else {
            const rl = readline.createInterface({
              input: process.stdin,
              output: process.stdout,
            });
            rl.question(
              `\n需要确认权限：${perm.commandOrResource}（${perm.matchedRule}）\n允许运行吗？[y/N] `,
              (answer) => {
                rl.close();
                const approved = /^y(?:es)?$/i.test(answer.trim());
                orchestrator.resolvePendingPermission(
                  taskId,
                  item.id,
                  approved ? 'approved' : 'rejected',
                  'once',
                );
              },
            );
          }
        }
      }
    });

    console.log(`正在执行任务（${wsInfo.path}）：${prompt}`);
    let updated = await orchestrator.runTaskTurn(taskId, prompt);
    while (updated?.state === '问清需求') {
      const item = updated.stream.find((i) => i.id === updated?.alignment?.itemId);
      if (!item?.interview) break;
      console.log(item.interview.question);
      if (!process.stdin.isTTY) {
        console.log('等待在工作台确认需求，任务 ' + taskId);
        process.exitCode = 2;
        break;
      }
      const confirmable = item.interview.options.some((o) => o.id === 'confirm');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise<string>((resolve) => {
        rl.once('close', () => resolve(''));
        rl.question(
          confirmable ? '输入 y 确认，或输入补充要求，回车暂停 > ' : '补充要求，回车暂停 > ',
          resolve,
        );
      });
      rl.close();
      if (!answer.trim()) break;
      updated = await orchestrator.runTaskTurn(
        taskId,
        confirmable && /^y(es)?$/i.test(answer.trim()) ? { itemId: item.id, optionId: 'confirm' } : answer,
      );
    }

    if (updated) {
      for (const item of updated.stream) {
        if (item.verdict) console.log(item.verdict.recommendation);
        if (item.kind === 'agent' && item.content) {
          console.log(`\n[${item.roleTitle ?? '系统'} · ${item.modelName ?? ''}]\n${item.content}`);
        }
      }
      console.log(
        `\n最终状态：${updated.state} | 改动文件：${updated.diffFiles.length} | 终端退出码：${updated.terminalOutput.exitCode}`,
      );
    }
    return;
  }

  printHelp();
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    db.close();
  });
