import {emptySuite,noTests} from './testDiscovery';
import { projectCheckName } from './projectVerifier';
import { pairedTests, testPath } from './localInputs';
import { runProbe, type Probe } from './probes';
import type { FrozenRequirement } from '../src/types/runtime';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { evaluateCommandPolicy } from './policy';
import { Snapshots,type ArchivedFile } from './snapshots';
import {
  executeAgentTool,
  type ToolDefinition,
  type ToolExecutionContext,
  type ToolExecutionOutput,
} from './tools';

// Expose a closed set of project checks, never a free-form shell. Independent
// verifier probes stay private until the complete candidate has been evaluated.
export function availableChecks(commands: string[], ctx: ToolExecutionContext) {
  return [...new Set(commands)]
    .filter(
      (c) =>
        c.length <= 256 &&
        (c===projectCheckName && !!ctx.isolatedCommand?.projectCheck ||
        /^(?:node --(?:test|check)|python3? -m (?:unittest|pytest)|pytest|npm test|pnpm test|yarn test|vitest run|cargo test|go test|tsc --noEmit)(?: [\p{L}\d_][\p{L}\d_./-]*)*$/u.test(
          c,
        )) &&
        !c.includes('..') &&
        evaluateCommandPolicy(c, ctx.activeTier, ctx.rules, ctx.taskApprovedResources).verdict === 'allow',
    )
    .slice(0, 8);
}

// Narrow a whole-suite preview only when every owned module has one
// unambiguous test. Explicit file selections and final checks stay intact.
export function nodeChecksFor(commands: string[], owned: string[], readFiles: string[]) {
  const modules = owned.filter((file) => !testPath.test(file));
  if (!modules.length) return commands;
  const paired = modules.map((file) => pairedTests(file).filter((test) => readFiles.includes(test)));
  if (!paired.every((p) => p.length === 1)) return commands;
  const tests = [...new Set(paired.flat())];
  return commands.flatMap((command) => {
    if (
      !['node --test', 'python3 -m unittest'].includes(command) ||
      !tests.every((test) => test.endsWith('.py') === command.startsWith('python'))
    )
      return [command];
    return tests.map((file) => command + ' ' + file);
  });
}

// Advertise the same paths that allowedCall will enforce. Do not mutate
// shared tool definitions as two workers can have disjoint write scopes.
export function scopedWriteTool(tool: ToolDefinition, files?: string[]): ToolDefinition {
  if (!files?.length || !['write_file', 'edit_file'].includes(tool.name)) return tool;
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: {
        ...(tool.parameters.properties as Record<string, unknown>),
        path: { type: 'string', enum: files, description: '本次可写的工作区相对路径' },
      },
    },
  };
}

export function checkTool(commands: string[]): ToolDefinition {
  return {
    name: 'run_check',
    description:
      '在当前候选的一次性隔离副本运行已批准的检查。可按失败日志修复本人文件后重测，其他节点的修改可能还未合并。最终验收另行执行。',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', enum: commands } },
      required: ['command'],
    },
  };
}

// Both preview and final verification run against disposable copies. No
// build cache, generated output or changes made by a test can be published.
export function isolatedCheck(command: string, workspacePath: string, ctx: ToolExecutionContext) {
  const origin = ctx.originWorkspacePath ?? ctx.workspacePath;
  const deps = path.join(origin, 'node_modules');
  if (!ctx.cleanPackage && !ctx.isolatedCommand && fs.existsSync(deps) && process.platform === 'darwin') {
    fs.symlinkSync(deps, path.join(workspacePath, 'node_modules'), 'dir');
  }
  return executeAgentTool(
    { id: randomUUID(), name: 'run_command', arguments: { command } },
    {
      ...ctx,
      workspacePath,
      isolateCommand: true,
      originWorkspacePath: origin,
    },
  );
}

export async function tryCheck(command: string, ctx: ToolExecutionContext, peers:ArchivedFile[]=[]): Promise<ToolExecutionOutput> {
  ctx.signal.throwIfAborted();
  const pool = new Snapshots(ctx.workspacePath);
  try {
    const result = await isolatedCheck(command, pool.forkWithPatch(peers), {
      ...ctx,
      onCommandResult: undefined,
      requestPermission: async () => false,
    });
    if(result.status==='done'&&emptySuite(command,result.outputForModel))return {
      label:'独立试跑 · '+command,status:'error',detail:noTests,emptySuite:true,
      previewExitCode:result.commandResult?.exitCode,
      outputForModel:noTests+'\n'+ctx.vault.redact(result.outputForModel),durationMs:result.durationMs,
    };
    return {
      label: '独立试跑 · ' + command,
      previewExitCode:result.commandResult?.exitCode,
      durationMs: result.durationMs,
      status: result.status,
      detail: ctx.vault.redact(result.detail),
      outputForModel: ctx.vault.redact(result.outputForModel),
    };
  } finally {
    pool.close();
  }
}

// These are immutable interaction recipes. An executor can pick an approved
// check, but it cannot supply script, a URL, an arbitrary selector or a path.
type PageCheck = { id: string; probe: Extract<Probe, { width: number }> };
export function pageChecks(spec: FrozenRequirement): PageCheck[] {
  if (spec.constraints?.browser !== 'permitted') return [];
  const pages: PageCheck[] = [];
  for (const criterion of spec.acceptance)
    for (const k of criterion.checks ?? []) {
      if (k.kind === 'assertion' && 'width' in k.probe && !k.anyOf)
        pages.push({ id: k.id, probe: { ...k.probe, criterion: criterion.id } });
    }
  return pages.slice(0, 8);
}

export function pageTool(pages: PageCheck[]): ToolDefinition {
  return {
    name: 'preview_page',
    description:
      '在候选副本的本地浏览器重放已确认的页面检查，返回尺寸、遮挡、文本匹配及交互结果，修复后可再次检查。',
    parameters: {
      type: 'object',
      properties: { checkId: { type: 'string', enum: pages.map((p) => p.id) } },
      required: ['checkId'],
    },
  };
}

export async function tryPage(
  page: PageCheck,
  ctx: ToolExecutionContext,
  outputDir: string,
): Promise<ToolExecutionOutput> {
  ctx.signal.throwIfAborted();
  const start = performance.now();
  const pool = new Snapshots(ctx.workspacePath);
  try {
    const measurement = await runProbe(
      page.probe,
      { ...ctx, workspacePath: pool.fork(), requestPermission: async () => false },
      outputDir,
      [],
      true,
    );
    return {
      label: '页面试跑 · ' + page.id + ' · ' + page.probe.file,
      durationMs: Math.round(performance.now() - start),
      status: measurement.ok ? 'done' : measurement.blockedBy === 'permission' ? 'blocked' : 'error',
      detail: measurement.ok ? '页面检查通过' : measurement.blocked ? '页面检查不可用' : '页面检查未通过',
      outputForModel: ctx.vault.redact(measurement.log),
      screenshotAbsPath: measurement.screenshot,
    };
  } finally {
    pool.close();
  }
}
