import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DiffFileEvidence, Evidence } from '../src/types/domain';
import { executeAgentTool, type ToolExecutionContext } from './tools';
import { inspectWorkspaceWebpage, renderedPage } from './headlessInspect';
import type { RunStore } from './runStore';
import type { EvidenceBinding } from '../src/types/runtime';
import { runProbe, type Probe } from './probes';
import { bindEvidence, checkEvidence } from './evidence';
import type { Snapshots } from './snapshots';

export interface TestPlan {
  probes?: Probe[];
  parseJson?: string[];
  recipes?: import('../src/types/learning').Recipe[];
  commands: string[];
  noCommands: boolean;
  browser: boolean;
  noBrowser?: boolean;
  replay: boolean;
}

export async function collectEvidence(
  pool: Snapshots,
  dir: string,
  document: string | undefined,
  files: DiffFileEvidence[],
  plan: TestPlan,
  context: ToolExecutionContext,
  outputDir: string,
  checkpoint: () => Promise<void>,
  journal?: { runs: RunStore; runId: string; binding: EvidenceBinding },
  used?: (id:string) => void,
) {
  const evidence: Evidence[] = [];
  // Only the isolated verifier may reuse a successful observation. The
  // candidate and frozen plan both participate in the operation identity.
  const keyFor = (label: string) => 'verify/' + journal?.binding.candidateId + '/' + label;
  let active: string | undefined;
  const restore = (label: string) => {
    context.signal.throwIfAborted();
    if (!journal) return false;
    const { runs, runId, binding } = journal;
    const ticket = runs.begin<Evidence>(runId, keyFor(label), [binding.workspaceRevision,
      binding.requirementVersion, label, plan]);
    if (!ticket.replay) { active = keyFor(label); return false; }
    const record = ticket.result;
    if (!record.verifiedAt || !checkEvidence([record], { ...binding, verifiedAt: record.verifiedAt }))
      throw new Error('检查点验证证据失效，已阻止重放');
    const { digest: _digest, verifiedAt: _at, ...raw } = record;
    evidence.push(raw);
    return true;
  };
  const commit = (label: string) => {
    context.signal.throwIfAborted();
    if (!journal) return;
    const { runs, runId, binding } = journal;
    const [record] = bindEvidence([evidence.at(-1)!], { ...binding, verifiedAt: new Date().toISOString() });
    runs.settle(runId, keyFor(label), 'done', record);
    active = undefined;
  };
  const add = (e: Omit<Evidence, 'id'>) => {
    evidence.push({
      ...e,
      truncated: e.log.length > 8000,
      id: 'E' + (evidence.length + 1),
      log: context.vault.redact(e.log).slice(0, 8000),
    });
  };
  for (const f of files) {
    const content = fs.readFileSync(path.join(dir, f.path), 'utf8');
    const lines = content ? content.split('\n').length - Number(content.endsWith('\n')) : 0;
    add({
      kind: 'diff',
      label: f.path,
      ok: true,
      log: `最终文件共 ${lines} 行，末尾${content.endsWith('\n') ? '有' : '无'}换行符\n` +
        content + '\n变更片段\n' + f.hunks.map(h =>
          (h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' ') + h.line).join('\n'),
    });
  }
  const commands = new Set(plan.commands);
  const parseJson = new Set(plan.parseJson);
  const recipeNames = new Map<string,string>();
  let browser=plan.browser && !plan.noBrowser;
  for (const recipe of plan.recipes ?? []) {
    if (!files.some(f=>f.path===recipe.file)) continue;
    const key=recipe.kind+' '+recipe.file+' v'+recipe.version;
    if (recipe.kind==='syntax' && !plan.noCommands) {
      const command='node --check '+recipe.file;
      commands.add(command);
      recipeNames.set(command,key);
    } else if (recipe.kind==='json') {
      parseJson.add(recipe.file);
      recipeNames.set(recipe.file+' JSON',key);
    } else if (recipe.kind==='page' && !plan.noBrowser) {
      browser=true;
      recipeNames.set('首页截图',key);
    }
  }
  for (const filename of parseJson) {
    const found = files.some(f => f.path === filename);
    let ok = false;
    let jsonAttempted = false;
    if (found) {
      try {
        const content = fs.readFileSync(path.join(dir,filename),'utf8');
        jsonAttempted = true;
        JSON.parse(content);
        ok = true;
      } catch { /* reading and parsing have different audit outcomes */ }
    }
    add({ kind:'diff', label:filename+' JSON', recipe:recipeNames.get(filename+' JSON'), ok, jsonAttempted,
      log:ok?'JSON 可解析':jsonAttempted?'JSON 格式错误':found?'无法读取 JSON':'缺少提交文件' });
  }
  for (const probe of plan.probes ?? []) if (probe.kind==='performance' && !plan.noCommands) commands.add(probe.command);
  if (document) add({ kind: 'document', label: '产出文档', ok: true, log: document });
  if (plan.noCommands) {
    add({ kind: 'workflow', label: '命令执行记录', ok: true,
      log: '候选未开放终端工具，统一验证未运行任何命令。' });
  }
  if (
    !plan.noCommands &&
    !browser &&
    !commands.size &&
    !plan.probes?.some(p=>p.kind==='api') &&
    files.some((f) => /\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp|c|rb|swift)$/i.test(f.path))
  ) {
    add({
      kind: 'command',
      label: '缺少可执行验证命令',
      log: '未安排运行检查，不能只凭代码改动认定通过。',
      ok: false,
    });
  }
  try {
  for (const [i, command] of (plan.noCommands ? [] : [...commands]).entries()) {
    await checkpoint();
    const label = 'command-' + i;
    if (restore(label)) continue;
    const workspacePath = pool.fork(dir);
    const deps = path.join(context.workspacePath, 'node_modules');
    if (!context.isolatedCommand && fs.existsSync(deps) && process.platform === 'darwin') {
      fs.symlinkSync(deps, path.join(workspacePath, 'node_modules'), 'dir');
    }
    const out = await executeAgentTool(
      { id: randomUUID(), name: 'run_command', arguments: { command } },
      { ...context, workspacePath, isolateCommand: true },
    );
    add({
      kind: 'command',
      label: command, recipe:recipeNames.get(command),
      ok: out.status === 'done' && out.commandResult?.exitCode === 0,
      blocked: out.status === 'blocked' || out.commandResult?.exitCode === 126,
      log: out.outputForModel,
      exitCode: out.commandResult?.exitCode ?? -1,
      durationMs: out.durationMs,
    });
    commit(label);
  }
  for (const [i, probe] of (plan.probes ?? []).entries()) {
    await checkpoint();
    if (plan.noBrowser && 'width' in probe) {
      add({kind:'assertion',validator:probe.kind,criterion:probe.criterion,ok:false,blocked:true,
        label:probe.criterion+' · '+probe.kind,log:'用户禁止打开浏览器，未执行页面验证'});
      continue;
    }
    const label='probe-'+i;
    if (restore(label)) continue;
    const workspacePath=pool.fork(dir);
    add(await runProbe(probe,{...context,workspacePath},outputDir,evidence,plan.noCommands));
    commit(label);
  }
  if (browser) {
    const workspacePath = pool.fork(dir);
    fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
    for (const ratio of plan.replay ? [null, 0, 0.5, 0.95] : [null]) {
      await checkpoint();
      const label = 'browser-' + ratio;
      if (restore(label)) continue;
      const probe = await inspectWorkspaceWebpage({
        workspacePath,
        entryPath: 'index.html',
        signal: context.signal,
        screenshotAbsPath: path.join(outputDir, randomUUID() + '.png'),
        evalScript:
          ratio === null
            ? undefined
            : 'const api=window.videoExport; const tour=await api.begin("tour",{fps:3});' +
              'if(!Number.isSafeInteger(tour?.frames)||tour.frames<1) throw new Error("回放缺少有效帧数");' +
              'const frame=Math.floor(tour.frames*' +
              ratio +
              '); if(await api.frame(frame)===false) throw new Error("回放帧失败"); return {frame,frames:tour.frames};',
      });
      const { screenshotSaved, ...details } = probe;
      add({
        kind: 'browser',
        replay: ratio !== null, recipe:ratio===null?recipeNames.get('首页截图'):undefined,
        label: ratio === null ? '首页截图' : '回放 ' + ratio * 100 + '%',
        ok: renderedPage(probe),
        log: JSON.stringify(details),
        screenshot: screenshotSaved ?? undefined,
      });
      commit(label);
    }
  }
  await checkpoint();
  for (const e of evidence) if (e.recipe && !e.blocked &&
      (e.kind!=='browser' || e.screenshot) && (e.kind!=='command' || (e.exitCode ?? -1)>=0)) used?.(e.recipe);
  return evidence;
  } finally {
    // Only local, isolated probes reach this point. Termination of their
    // subprocess is awaited before the abort propagates to the scheduler.
    if (active && journal && context.signal.aborted)
      journal.runs.settle(journal.runId,active,'failed');
  }
}
