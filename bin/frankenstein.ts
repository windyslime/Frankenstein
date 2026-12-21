#!/usr/bin/env tsx
import { requirementTrace } from '../src/services/requirementTrace';
import { randomUUID } from 'node:crypto';
import { controlOwner, taskStatus } from '../server/runControls';
import { freeModel, freeRig, billingStatus } from '../server/freeChannel';
import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ask, parseProviderAdd, parseRun, permissionQueue } from './runOptions';
import { ANATOMICAL_SLOTS, DIRECT_FLASH_ID } from '../src/data/anatomicalSlots';
import type { TaskRecord, WorkMode } from '../src/types/domain';
import { FrankensteinDatabase, readUnconfirmed } from '../server/db';
import { loadWorkBuddyModelIds } from '../server/localWorkBuddy';
import { SecretVault, type SecretStorage } from '../server/keychain';
import { readProfile } from '../server/runProfile';
import { FrankensteinOrchestrator } from '../server/orchestrator';
import { inspectWorkspace } from '../server/workspace';
import {freeCatalog,freeEndpoint,freeGatewayId,freeUpstream,modelAllowed} from '../src/services/workbuddy';
import {syncModelsFromProviderEndpoint} from '../server/adapters';

const args = process.argv.slice(2);
let db:FrankensteinDatabase;

function printHelp() {
  console.log(`弗兰肯斯坦本地 CLI

安装版在 --frankenstein-cli 后加 --desktop 可使用桌面的任务和连接。默认使用独立 CLI 数据目录。

用法:
  frankenstein init
  frankenstein doctor
  frankenstein channel status
  frankenstein provider list
  frankenstein provider add <名称> <BaseURL> [钥匙串引用] [--workbuddy]
  frankenstein model list
  frankenstein model sync
  frankenstein role list
  frankenstein mode set <frankenstein|shangyang>
  frankenstein policy list
  frankenstein run "<任务描述>" [--workspace <目录>] [--provider workbuddy-gateway] [--policy review|sandbox|auto|turbo] [--tokens <总量>] [--timeout-ms <毫秒>]
  frankenstein knowledge diagnostics
  frankenstein knowledge revoke <方法编号>
  frankenstein task list
  frankenstein task status <task-id>
  frankenstein task trace <task-id>
  frankenstein task steer <task-id> "<补充内容>" [--request-id <编号>]
  frankenstein task pause|resume|cancel <task-id>
  frankenstein task recover <task-id> <run-id> <seq>
  frankenstein task show <task-id>
  frankenstein task replay <task-id>`);
}

type DesktopAccess={profile:string;storage:SecretStorage};
async function main(desktop?:DesktopAccess) {
  const [cmd, sub, ...rest] = args;

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if(cmd==='doctor'){
    if(args.length!==1)throw Error('离线自检不接收参数');
    const {doctor}=await import('../server/doctor');
    const result=await doctor();
    console.log(JSON.stringify(result));
    if(!result.complete)process.exitCode=1;
    return;
  }
  if(cmd==='channel'&&sub==='status'&&!rest.length){
    console.log(JSON.stringify(billingStatus(()=>readUnconfirmed(freeModel,desktop&&path.join(desktop.profile,'Engine')))));
    return;
  }
  const folder=desktop&&path.join(desktop.profile,'Workspace');
  if(folder)fs.mkdirSync(folder,{recursive:true});
  db=new FrankensteinDatabase(desktop&&path.join(desktop.profile,'Engine'),folder,freeCatalog(loadWorkBuddyModelIds()));
  const vault=new SecretVault(db.dataDir,desktop?.storage);

  if (cmd === 'knowledge' && (sub==='diagnostics'||sub==='revoke')) {
    if(sub==='revoke')db.knowledge.diagnostics.revoke(rest[0]);
    console.log(JSON.stringify(db.knowledge.diagnostics.report(),null,2));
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
    const {id, name, baseUrl, apiKeyRef, gateway} = parseProviderAdd(rest);
    if(desktop&&/^(?:LOCAL_)?ENV:\/\//i.test(apiKeyRef))
      throw Error('桌面连接只读取应用加密保存的密钥，请在桌面设置。');
    const providers = db.getProviders();
    if(providers.some(p=>p.id===id))throw Error('已有相同服务商，未覆盖原有配置');
    providers.push({
      id,
      name,
      gateway,
      protocol: 'openai-compatible',
      baseUrl,
      apiKeyRef,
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

  if (cmd==='model'&&sub==='sync'){
    const provider=db.getProviders().find(p=>p.id===freeGatewayId);
    if(!provider||!freeEndpoint(provider)||!modelAllowed(provider,freeUpstream)||rest.length)
      throw Error('请先配置获准的本机 WorkBuddy 网关。此命令只同步 HY4 Flash 免费版。');
    const result=await syncModelsFromProviderEndpoint({...provider,allowedModelIds:[freeUpstream]},()=>db.getModels(),vault);
    if(!result.ok||!result.models.some(m=>m.id===freeModel&&m.modelId===freeUpstream&&m.providerId===provider.id))
      throw Error('未取得免费模型的目录项，未修改原有配置。');
    const current=db.getProviders().find(p=>p.id===provider.id);
    if(current?.baseUrl!==provider.baseUrl||current.apiKeyRef!==provider.apiKeyRef)
      throw Error('网关配置已发生变化，未修改原有配置。');
    db.saveVisibleModels(result.models);
    console.log('已同步 HY4 Flash 免费版目录。推理时另行核对费用与额度。');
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
    const rigSlots = freeRig();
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

  if (cmd === 'task' && ['status','trace','steer','pause','resume','cancel','recover'].includes(sub)) {
    const task = rest[0] && db.getTask(rest[0]);
    if (!task) throw new Error('未找到任务');
    if (sub==='trace'){
      console.log(vault.redact(JSON.stringify(requirementTrace(task)??null)));
      return;
    }
    if (sub === 'status') {
      console.log(JSON.stringify(taskStatus(db,task)));
      return;
    }
    const b=task.runtime;
    if(sub==='cancel'&&b?.recovery&&!task.running){
      b.recovery=undefined;
      b.superseded=undefined;
      db.runs.record(task,'TaskCancelled','用户取消中断任务',{next:'Cancelled'});
      console.log(JSON.stringify(taskStatus(db,task)));
      return;
    }
    if (!b || sub!=='cancel' && b.coordinatorId!==freeModel)
      throw new Error('只能继续当前免费通道的运行');
    if (sub==='recover') {
      if (!b.recovery || task.running || rest.length!==3 || rest[1]!==b.runId || rest[2]!==String(b.seq) ||
          db.runs.unknown(b.runId).length) throw new Error('检查点已变更或操作结果不明，先核对 task status');
      const engine=new FrankensteinOrchestrator(db,vault,undefined,undefined,{channel:'hy4-free',profile:readProfile(process.env.FRANKENSTEIN_EXPERIMENT)});
      const permissions=permissionQueue(process.stdin,process.stdout,!!process.stdin.isTTY,(id,decision)=>{
        engine.resolvePendingPermission(task.id,id,decision,'once');
      });
      engine.events.on('sse',event=>{
        if(event.type==='task_updated'&&event.payload.id===task.id)
          void permissions(event.payload.stream).catch(()=>engine.abortTaskRun(task.id));
      });
      let error='';
      const result=await engine.runTaskTurn(task.id,b.originalRequest,{policy:b.policyOverride,
        recovery:{runId:b.runId,turnCount:task.turnCount,seq:b.seq},confirm:message=>{error=message??''}});
      if (!result) throw new Error(error||'无法恢复');
      console.log(JSON.stringify(taskStatus(db,result)));
      if(result.runtime?.state!=='Completed')process.exitCode=1;
      return;
    }
    if (sub === 'steer') {
      if (rest.length!==2 && !(rest.length===4 && rest[2]==='--request-id')) throw new Error('请提供一条补充要求');
      const key=rest[3]??randomUUID();
      const result=db.runs.enqueue(task.id,{key,runId:b.runId,version:b.requirementVersion,content:rest[1]});
      console.log(JSON.stringify({...result,runId:b.runId,key}));
      return;
    }
    if (sub==='pause'||sub==='resume'||sub==='cancel') {
      console.log(JSON.stringify(await controlOwner(db,task,sub)));
      return;
    }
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
    const { prompt, policy, workspace, providerId, tokenLimit,timeoutMs } = parseRun(args.slice(1));
    if(providerId&&providerId!==freeGatewayId)throw Error('本版本只允许本机 WorkBuddy 的 HY4 Flash 免费版，无法指定其他服务商。');
    const settings = db.getSettings();
    const channel = db.getModels().some(m=>m.id===freeModel) ? 'hy4-free' : 'offline';
    const orchestrator = new FrankensteinOrchestrator(db, vault, undefined, undefined, {channel,profile:readProfile(process.env.FRANKENSTEIN_EXPERIMENT)});
    const rigSlots = orchestrator.getRigSlots();
    const chatModels = orchestrator.getConnectedModels().filter(m=>!providerId || providerId===m.providerId);
    const configuredHead = chatModels.find(m => m.id === rigSlots.head.modelId);
    if (!configuredHead && rigSlots.head.modelId === DIRECT_FLASH_ID && (!providerId || providerId === 'deepseek')) {
      console.error('已保存的独立渠道未启用。本版本只允许 HY4 Flash 免费版，请配置本机 WorkBuddy 并运行 model sync。');
      process.exitCode = 1;
      return;
    }
    if (rigSlots.head.locked && !configuredHead) {
      console.error('本版本仅支持 HY4 Flash 免费版，请检查本机 WorkBuddy 连接和模型目录。');
      process.exitCode = 1;
      return;
    }
    const headModelId = configuredHead?.id ?? chatModels[0]?.id;
    if (!headModelId) {
      console.error('请先配置本机 WorkBuddy 并用 model sync 同步 HY4 Flash 免费版。离线自检可用 doctor。');
      process.exitCode = 1;
      return;
    }
    const targetWs = workspace ? path.resolve(workspace) : settings.workspacePath;
    if (workspace) fs.mkdirSync(targetWs, { recursive: true });
    const wsInfo = inspectWorkspace(targetWs);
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
      preferences:providerId||tokenLimit||timeoutMs ? {providerId,tokenLimit,timeoutMs} : undefined,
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

    const seenToolIds = new Set<string>();
    const permissions = permissionQueue(process.stdin, process.stdout, !!process.stdin.isTTY, (id, decision) => {
      orchestrator.resolvePendingPermission(taskId, id, decision, 'once');
    });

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
      }
      void permissions(t.stream).catch(error => {
        console.error('权限确认失败', error);
        void orchestrator.abortTaskRun(taskId);
      });
    });

    console.log(`正在执行任务 ${taskId}（${wsInfo.path}）：${prompt}`);
    const request = { policy, confirm: (error?: string) => {
      if (error) { console.error(error); process.exitCode = 1; }
    } };
    let updated = await orchestrator.runTaskTurn(taskId, prompt, request);
    while (updated?.state === '问清需求') {
      const item = updated.stream.find((i) => i.id === updated?.alignment?.itemId);
      if (!item?.interview) break;
      console.log(item.interview.question);
      if (!process.stdin.isTTY) {
        console.log('等待在工作台确认需求，任务 ' + taskId);
        process.exitCode = 2;
        break;
      }
      const confirmable = item.interview.options.find((o) => o.id === 'confirm');
      const answer = await ask(process.stdin, process.stdout,
        confirmable ? confirmable.label + '，输入 y 确认，或输入补充要求，回车暂停 > ' : '补充要求，回车暂停 > ');
      if (!answer.trim()) break;
      updated = await orchestrator.runTaskTurn(
        taskId,
        confirmable && /^y(es)?$/i.test(answer.trim()) ? { itemId: item.id, optionId: 'confirm' } : answer,
        request,
      );
    }

    await permissions([]);
    if (updated) {
      for (const item of updated.stream) {
        if (item.verdict) console.log(item.verdict.recommendation);
        if (item.kind === 'agent' && item.content) {
          console.log(`\n[${item.roleTitle ?? '系统'} · ${item.modelName ?? ''}]\n${item.content}`);
        }
      }
      const state = updated.runtime?.state;
      const local = updated.runtime?.executionPath === 'local';
      if ((local || state !== 'Completed') && updated.terminalOutput.lines.length) {
        console.log(stripVTControlCharacters(vault.redact(updated.terminalOutput.lines.join('\n'))));
      }
      const status = local ? '仅运行检查，工作区未修改'
        : updated.delivery?.published === false ? '候选预览，未写入工作区' : '改动文件 ' + updated.diffFiles.length;
      const exit = updated.terminalOutput.exitCode;
      console.log(`\n最终状态 ${updated.state} | ${status}` + (exit < 0 ? '' : ' | 终端退出码 ' + exit));
      if (state === 'AwaitingConfirmation') process.exitCode = 2;
      else if (state !== 'Completed') process.exitCode = 1;
    } else process.exitCode = 1;
    return;
  }

  printHelp();
}

export const runCli=(desktop?:DesktopAccess)=>main(desktop)
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    db?.close();
  });

if(!process.versions.electron)void runCli();
