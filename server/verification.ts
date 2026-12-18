import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DiffFileEvidence, Evidence } from '../src/types/domain';
import { executeAgentTool, type ToolExecutionContext } from './tools';
import { inspectWorkspaceWebpage } from './headlessInspect';
import type { Snapshots } from './snapshots';

interface TestPlan {
  commands: string[];
  browser: boolean;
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
) {
  const evidence: Evidence[] = [];
  const add = (e: Omit<Evidence, 'id'>) => {
    evidence.push({
      ...e,
      id: 'E' + (evidence.length + 1),
      log: context.vault.redact(e.log).slice(0, 8000),
    });
  };
  for (const f of files)
    add({
      kind: 'diff',
      label: f.path,
      ok: true,
      log: f.hunks.map((h) => (h.type === 'add' ? '+' : h.type === 'del' ? '-' : ' ') + h.line).join('\n'),
    });
  if (document) add({ kind: 'document', label: '产出文档', ok: true, log: document });
  if (
    !plan.browser &&
    !plan.commands.length &&
    files.some((f) => /\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp|c|rb|swift)$/i.test(f.path))
  ) {
    add({
      kind: 'command',
      label: '缺少可执行验证命令',
      log: '未安排运行检查，不能只凭代码改动认定通过。',
      ok: false,
    });
  }
  for (const command of plan.commands) {
    await checkpoint();
    const workspacePath = pool.fork(dir);
    const deps = path.join(context.workspacePath, 'node_modules');
    if (fs.existsSync(deps) && process.platform === 'darwin') {
      fs.symlinkSync(deps, path.join(workspacePath, 'node_modules'), 'dir');
    }
    const out = await executeAgentTool(
      { id: randomUUID(), name: 'run_command', arguments: { command } },
      { ...context, workspacePath, isolateCommand: true },
    );
    add({
      kind: 'command',
      label: command,
      ok: out.status === 'done',
      blocked: out.status === 'blocked',
      log: out.outputForModel,
      exitCode: out.commandResult?.exitCode ?? -1,
      durationMs: out.durationMs,
    });
  }
  if (plan.browser) {
    const workspacePath = pool.fork(dir);
    fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
    for (const ratio of plan.replay ? [null, 0, 0.5, 0.95] : [null]) {
      await checkpoint();
      const probe = await inspectWorkspaceWebpage({
        workspacePath,
        entryPath: 'index.html',
        signal: context.signal,
        screenshotAbsPath: path.join(outputDir, randomUUID() + '.png'),
        evalScript:
          ratio === null
            ? undefined
            : 'const api=window.videoExport; const tour=await api.begin("tour",{fps:3});' +
              'const frame=Math.floor(tour.frames*' +
              ratio +
              '); await api.frame(frame); return {frame,frames:tour.frames};',
      });
      const { screenshotSaved, ...details } = probe;
      add({
        kind: 'browser',
        replay: ratio !== null,
        label: ratio === null ? '首页截图' : '回放 ' + ratio * 100 + '%',
        ok:
          probe.ok &&
          !probe.evalError &&
          !!screenshotSaved &&
          probe.visualCheck?.nonBlank !== false &&
          !probe.consoleErrors.length &&
          !probe.notFoundPaths.length &&
          !probe.pageErrors.length,
        log: JSON.stringify(details),
        screenshot: screenshotSaved ?? undefined,
      });
    }
  }
  await checkpoint();
  return evidence;
}
