import { pageSurvey, flowReport, type WalkPage, type Survey } from './userFlows';
import { digest } from './runStore';
import { runModuleCases } from './moduleChecks';
import { checkSoloGuard } from './soloProof';
import { isDeepStrictEqual } from 'node:util';
import { commandBlocker, RunFailure } from './failures';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DiffFileEvidence, Evidence } from '../src/types/domain';
import type { ToolExecutionContext } from './tools';
import { isolatedCheck } from './agentChecks';
import { inspectWorkspaceWebpage, renderedPage } from './headlessInspect';
import type { RunStore } from './runStore';
import type { EvidenceBinding } from '../src/types/runtime';
import { runProbe } from './probes';
import { bindEvidence, checkEvidence } from './evidence';
import type { Snapshots } from './snapshots';

import { observedChecks, type TestPlan } from './verificationPlan';
import { pageFile } from './contract';
import { evaluateFilePolicy } from './policy';
export { compileVerification, type TestPlan } from './verificationPlan';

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
  walk?: WalkPage,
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
      throw new RunFailure('conflict', '检查点验证证据失效，已阻止重放');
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
    const log = context.vault.redact(e.log);
    // File acceptance requires a complete view. Let reviewProjection allocate
    // the actual model window. Command logs retain their header and test totals.
    const bounded = e.kind === 'diff' || e.kind === 'document'
      ? {text:log, truncated:false}
      : { truncated:log.length > 8000, text:log.length > 8000 && e.kind === 'command'
        ? log.slice(0, 3000) + '\n… 中间日志已省略 …\n' + log.slice(-4980)
        : log.slice(0, 8000) };
    evidence.push({
      ...e, checkIds: observedChecks(plan, e),
      truncated: bounded.truncated,
      id: 'E' + (evidence.length + 1),
      log: bounded.text,
    });
  };
  for (const f of files) {
    const content = fs.readFileSync(path.join(dir, f.path), 'utf8');
    let jsonValid: boolean | undefined;
    if (f.path.endsWith('.json')) {
      try { JSON.parse(content); jsonValid = true; } catch { jsonValid = false; }
    }
    const lines = content ? content.split('\n').length - Number(content.endsWith('\n')) : 0;
    add({
      kind: 'diff', observation:jsonValid === undefined ? undefined : {jsonValid},
      label: f.path, target: f.path, operation: pool.wasPresent(f.path) ? 'modify' : 'create',
      ok: true,
      log: `最终文件共 ${lines} 行，末尾${content.endsWith('\n') ? '有' : '无'}换行符\n` +
        content + (pool.wasPresent(f.path) ? '\n变更片段\n' + f.hunks.map(h =>
          (h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' ') + h.line).join('\n') : ''),
    });
  }
  const commands = new Set(plan.commands);
  const parseJson = new Set(plan.parseJson);
  const recipeNames = new Map<string,string>();
  const pages = plan.noBrowser ? [] : plan.pages ? [...plan.pages] : plan.browser
    ? [{ kind: plan.replay ? 'replay' as const : 'browser' as const, entry: 'index.html', id: 'benchmark' }]
    : [];
  const pageRecipes = new Map<string,string>();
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
      if (!plan.pages && !pages.some(p => p.entry === recipe.file))
        pages.push({ kind: 'browser', entry: recipe.file, id: 'recipe' });
      pageRecipes.set(recipe.file, key);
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
    add({ kind:'diff', target:filename, observation:jsonAttempted ? {jsonValid:ok} : undefined, label:filename+' JSON', recipe:recipeNames.get(filename+' JSON'), ok, jsonAttempted,
      log:ok?'JSON 可解析':jsonAttempted?'JSON 格式错误':found?'无法读取 JSON':'缺少提交文件' });
  }
  for (const probe of plan.probes ?? []) if (probe.kind==='performance' && !plan.noCommands) commands.add(probe.command);
  if (document) add({ kind: 'document', label: '产出文档', ok: true, log: document });
  if (plan.noCommands && (!plan.obligations || plan.obligations.some(o=>o.check.kind==='workflow'))) {
    add({ kind: 'workflow', rule: 'noCommands', label: '命令执行记录', ok: true,
      log: '候选未开放终端工具，统一验证未运行任何命令。' });
  }
  if (
    !plan.obligations && !plan.noCommands &&
    !pages.length &&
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
      if (plan.soloGuard?.kind === 'examples' && command === plan.soloGuard.command) {
        add(await runModuleCases(plan.soloGuard.cases, pool, dir, context, true));
        commit(label);
        continue;
      }
      const out = await isolatedCheck(command, pool.fork(dir), context);
      const required = plan.obligations?.find(o => o.check.kind === 'command' && o.check.command === command)?.check;
      const expected = required?.kind === 'command' ? required.exitCode ?? 0 : 0;
      const blockedBy = commandBlocker(out.commandResult?.exitCode, out.status === 'blocked');
      add({
        kind: 'command', command, expectedExitCode: expected,
        label: command, recipe:recipeNames.get(command),
        ok: !blockedBy && out.commandResult?.exitCode === expected,
        blocked: !!blockedBy, blockedBy,
        log: out.outputForModel,
        exitCode: out.commandResult?.exitCode ?? -1,
        durationMs: out.durationMs,
      });
      commit(label);
    }
    if (plan.moduleCases?.length && !plan.noCommands) {
      await checkpoint();
      if(!restore('module-cases')){
        add(await runModuleCases(plan.moduleCases,pool,dir,context));
        commit('module-cases');
      }
    }
    if (plan.soloGuard) {
      await checkpoint();
      if (!restore('solo-guard')) {
        add(await checkSoloGuard(plan.soloGuard,pool,dir,context,evidence));
        commit('solo-guard');
      }
    }
    for (const [i, probe] of (plan.probes ?? []).entries()) {
      await checkpoint();
      const { criterion: _, ...params } = probe;
      if (plan.noBrowser && 'width' in probe) {
        add({kind:'assertion',probe:params,validator:probe.kind,criterion:probe.criterion,ok:false,blocked:true,blockedBy:'permission',
          label:probe.criterion+' · '+probe.kind,log:'用户禁止打开浏览器，未执行页面验证'});
        continue;
      }
      const label='probe-'+i;
      if (restore(label)) continue;
      const workspacePath=pool.fork(dir);
      const approvedHandler = plan.apiOnly && probe.kind === 'api' && plan.obligations?.some(
        ({ criterion, check }) => criterion === probe.criterion && check.kind === 'assertion' &&
          !check.anyOf && isDeepStrictEqual(check.probe, params));
      add({ ...await runProbe(probe,{...context,workspacePath},outputDir,evidence,plan.noCommands && !approvedHandler), probe: params });
      commit(label);
    }
    for (const page of pages) {
      const workspacePath = pool.fork(dir);
      const file = pageFile(workspacePath, page.entry);
      const permission = evaluateFilePolicy(file, 'read', workspacePath, context.activeTier, context.rules, context.taskApprovedResources);
      if (permission.verdict === 'deny' || (permission.verdict === 'ask' && !await context.requestPermission({
        commandOrResource: 'read_file ' + file, approvalKey: 'read:' + file, matchedRule: permission.matchedRule,
        expectedSideEffect: '在隔离目录打开目标页面并截图',
      }))) {
        add({ kind: 'browser', entry: page.entry, page, label: page.entry, ok: false, blocked: true,
          blockedBy:'permission', log: '禁止读取页面' });
        continue;
      }
      fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
      const explore = !!walk && page.kind==='browser' && !page.selector;
      for (const ratio of page.kind === 'replay' ? [null, 0, 0.5, 0.95] : [null]) {
        await checkpoint();
        const label = 'browser-' + page.id + '-' + ratio;
        if (restore(label)) continue;
        const probe = await inspectWorkspaceWebpage({
          workspacePath,
          entryPath: page.entry,
          viewportWidth: page.width,
          viewportHeight: page.height,
          isolatedWorld: !!page.selector || explore, reviewPreview: true,
          signal: context.signal,
          screenshotAbsPath: path.join(outputDir, randomUUID() + '.png'),
          evalScript: explore ? pageSurvey() :
            page.selector ? 'const el=document.querySelector(' + JSON.stringify(page.selector) + ');' +
              'if (!el || !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return false;' +
              'const r=el.getBoundingClientRect(); return r.width>0 && r.height>0 && r.bottom>0 && r.top<innerHeight && r.right>0 && r.left<innerWidth;'
            : ratio === null
              ? undefined
              : 'const api=window.videoExport; const tour=await api.begin("tour",{fps:3});' +
                'if(!Number.isSafeInteger(tour?.frames)||tour.frames<1) throw new Error("回放缺少有效帧数");' +
                'const frame=Math.floor(tour.frames*' +
                ratio +
                '); if(await api.frame(frame)===false) throw new Error("回放帧失败"); return {frame,frames:tour.frames};',
        });
        const { screenshotSaved, ...details } = probe;
        const frame = ratio === null ? undefined : probe.evalResult as { frame: number; frames: number } | null;
        add({
          kind: 'browser',
          entry: page.entry, page, replay: ratio !== null, frameRatio: ratio ?? undefined,
          recipe: ratio === null ? pageRecipes.get(page.entry) : undefined,
          label: ratio === null ? (page.entry === 'index.html' ? '首页截图' : page.entry + ' 截图') :
            page.entry + ' 回放 ' + ratio * 100 + '%',
          ...(probe.mode === 'static-fallback' || probe.unavailable ? {blocked:true,blockedBy:'environment' as const} : {}),
          observation: { viewport: probe.viewport, image: probe.image,
            visible: page.selector ? probe.evalResult === true : undefined,
            frame: frame?.frame, frames: frame?.frames },
          ok: renderedPage(probe) && (!page.selector || probe.evalResult === true) &&
            (!page.width || (probe.viewport?.width === page.width && probe.viewport?.height === page.height)),
          log: explore ? flowReport(probe) : JSON.stringify(details),
          screenshot: screenshotSaved ?? undefined, reviewPreview: probe.reviewPreview,
        });
        commit(label);
      }
      const opening=evidence.at(-1);
      if(!walk || !explore || !opening?.ok || !opening.screenshot)continue;
      const flows=await walk(page,opening);
      for(const [i,{steps}] of flows.slice(0,4).entries()) {
        await checkpoint();
        const label='walk-'+page.id+'-'+i+'-'+digest(steps);
        if(restore(label))continue;
        const probe=await inspectWorkspaceWebpage({
          workspacePath:pool.fork(dir),entryPath:page.entry,viewportWidth:page.width,viewportHeight:page.height,
          signal:context.signal,isolatedWorld:true,driveInput:true,evalScript:pageSurvey(steps),reviewPreview:true,
          screenshotAbsPath:path.join(outputDir,randomUUID()+'.png')
        });
        // A control may be obscured or missing. Keep that trace, including
        // the failure, but never let this optional observation prove a page
        // obligation or substitute for the approved screenshot.
        const complete=(probe.evalResult as Survey|undefined)?.complete===true;
        add({kind:'browser',entry:page.entry,label:page.entry+' 操作记录 '+(i+1)+(complete?'':' · 操作未走完'),
          ok:renderedPage(probe),log:flowReport(probe),screenshot:probe.screenshotSaved??undefined,reviewPreview:probe.reviewPreview,
          ...(probe.mode==='static-fallback'||probe.unavailable?{blocked:true,blockedBy:'environment' as const}:{})});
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
