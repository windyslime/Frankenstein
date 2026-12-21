import { estimatedTokens, referenceByteLimit } from './context';
import { type TextCursor, textPageBytes } from './textWindow';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AgentToolCallItem } from '../src/types/domain';
import type { AgentRuntime } from './agentRuntime';
import type { TaskRun } from './taskRun';
import { objectFrom } from './delivery';
import { safePath } from './snapshots';
import { executeAgentTool } from './tools';

// A possible restriction disables eager reads. It never decides *which*
// references are permitted. Resolve that with a tool proposal or stay closed.
export function requiresReadChoice(text:string) {
  return /(?:禁止|不得|(?<!分)别|请勿|切勿|不许|不能|不要|不准|无需|不可|不允许|仅允许|只能|只允许)[^，。；,;!！\n]{0,12}(?:读|查看|访问|打开|查阅|扫描|搜索)|\b(?:do not|don't|never|must not|no)\s+(?:read|open|scan|inspect|access)/i.test(text);
}

export const negativeIntent =
  /只读|只(?:需|要)?(?:提供|给|看|展示|说明|分析|解释|输出)|仅(?:提供|给|展示|说明|输出)|示例代码|举例|只说|先问|先别|暂不|禁止|不要|不许|不准|不能|别(?:改|动|写|运行|执行|修改)|不(?:要|能|应该|会|用|必|得|再)?(?:改|动|修改|更改|改变|执行|修复|更新|调整|写|读|运行)|只看|仅分析|仅建议|仅供|方案|分析|解释|确认|建议|如何|怎么|是否|能否|可以吗|[?？]|\b(?:no|not|never|only|explain|suggest|before|confirm|plan|how|why|without)\b|don['’]t/i;
export const routingRequest =
  /指定模型|更换模型|切换模型|指定渠道|服务商|指定分工|分配给|角色设置|(?:用|让|给|调用|交给|切换到|换成|指定|选择)\s*(?:主控|副手|[a-zA-Z0-9_.-]{2,}\s*模型|deepseek|minimax|glm|kimi|gemini|claude|gpt)|\b(?:provider|model|agent)\s*[:=]/i;
export const documentPath = /\.(?:md|txt|rst|mdx)$/i;
export const asksForReference =
  /文档|说明书|需求书|设计稿|README|\.(?:mdx?|txt|rst)\b|\bdocs?\b|specification|本地规则|项目规则|参考文件|(?:按(?:照)?|参考|根据|依据|遵循|照着)\s*(?:现有|本地|项目(?:里|中)?的?)(?:的)?\s*文件|according to|(?:based on|following|using)\s+(?:the\s+)?local files?/i;
export const testPath = /(?:\.(?:test|spec)\.[cm]?[jt]s|(?:^|\/)test_[^/]+\.py|_test\.py)$/i;
export const asksForTests =
  /(?:补充?|新增|(?<![大小重改抄])写|添加|加上?|完善|提供|创建|编写)(?:(?!运行|执行|现有|已有|跑)[^，。、,.;；\n]){0,16}(?:测试|用例)|\b(?:add|write|include|create)\b(?:(?!run|existing).){0,26}\btests?\b/i;
export const preserveTests =
  /(?:禁止|不要|不得|不许|无需|不能|不改|保留|保持|别动|别改|别修改|别更改).{0,10}(?:测试|用例)|(?:测试|用例).{0,8}(?:不变|原样|只读)|(?:do not|don't|no|preserve|keep).{0,18}\btests?\b/i;
export const forbidsExecution =
  /(?:禁止|不要|不得|不许|无需|不能|不准|不可|请勿|别).{0,10}(?:运行|执行|命令|跑测试)|\b(?:do not|don['’]t|never|must not|cannot|no)\s+(?:run|execute|commands?|tests?)\b/i;
export const forbidsEdits =
  /只读|(?:禁止|不要|不得|不许|不能|不准|不可|请勿|别).{0,8}(?:修改|改动|编辑|写入|更改|变更)|\bread[- ]only\b|\b(?:do not|don['’]t|never|must not|cannot|no)\s+(?:change|edit|modify|write|touch|edits?|changes?)\b/i;
export const isProjectRule = (file: string) => /(?:^|\/)AGENTS\.md$/i.test(file);
/** A reference can demand more engineering effort than a short request
 * suggests. This affects routing only and never adds editable paths. */
export function substantialGuide(text:string) {
  const body=text.replace(/^\d+:\s?/gm,'');
  const sections=body.match(/^\s*(?:#{1,5}\s+|\d{1,3}[.)、]\s*|[一二三四五六七八九十]+、)/gm);
  return body.length>=4000||body.length>=1200&&(sections?.length??0)>=3;
}
export const isGuide = (file: string) => documentPath.test(file) && !isProjectRule(file);
const fileNames =
  /[\p{L}\p{N}_./-]+\.(?:[cm]?[jt]sx?|py|json|mdx?|rst|txt|yml|yaml|html|css|go|rs|java|rb|sh|c|cc|cpp|cxx|h|hh|hpp|hxx)\b/giu;
export function mentionedPaths(request: string, inventory:readonly string[] = []) {
  // A Windows path must never be silently shortened to its final component.
  // Chinese imperatives often omit spaces between a guide and its target.
  const text = request
    .replaceAll('\\', '/')
    .replace(/(\.(?:mdx?|txt|rst))(?:修改|改|修复|更新|调整|把)(?=[\p{L}_./-])/giu, '$1 ');
  return [
    ...new Set(
      (text.match(fileNames) ?? []).map((file) => {
        const exact=file.replace(/^\.\//,'');
        if(inventory.includes(exact))return exact;
        const names=inventory.filter(name=>file.endsWith(name)&&
          /^(?:请|帮我|根据|按照|依据|参考|按|修改|编辑|更新|调整|修复|改动|改|和|及|与)+$/u.test(file.slice(0,-name.length)));
        if(names.length===1)return names[0];
        return file
          .replace(
            /^(?:请|帮我|根据|按照|参考|按|把|将|修改|修复|调整|新建|创建|新增|更新|编辑|实现|改一下|改下|和|及|的|在)+(?=[a-zA-Z_./-])/u,
            '',
          )
          .replace(/^\.\//, '');
      }),
    ),
  ];
}

const quotes = /「([^」\n]+)」|“([^”\n]+)”|"([^"\n]+)"/g;
export function quotedValues(text:string,file:string) {
  return [...text.matchAll(quotes)]
    .map(m=>m[1]??m[2]??m[3]).filter(value=>value!==file);
}

// Only call after both operands were validated as complete, unique quotes.
// Keep all unquoted text, including a possible approval condition.
export function substitutionInstruction(text: string, before:string, after:string) {
  return text.replace(quotes, (span, a, b, c) => [before,after].includes(a??b??c) ? ' ' : span);
}

export function pairedTests(source: string) {
  const ext = path.posix.extname(source);
  const stem = source.slice(0, -ext.length);
  const base = path.posix.basename(stem);
  const dir = path.posix.dirname(source);
  return ext === '.py'
    ? [path.posix.join(dir, 'test_' + base + ext), stem + '_test.py', 'tests/test_' + base + ext]
    : [
        stem + '.test' + ext,
        stem + '.spec' + ext,
        path.posix.join(dir, '__tests__', base + '.test' + ext),
        path.posix.join(dir, '__tests__', base + '.spec' + ext),
        'tests/' + base + '.test' + ext,
        'test/' + base + '.test' + ext,
      ];
}

export type LocalInput = { path: string; text: string; tool: AgentToolCallItem };

// Use the normal reader so exclusions, redaction and permission checks are shared.
// Partial content is useful in search but cannot establish an automatic edit scope.
export async function readLocalInput(
  runtime: AgentRuntime,
  run: TaskRun,
  file: string,
  workspace = run.task.runtime!.workspace,
  signal = run.controller.signal,
  limit: number | { referenceTokens: number } = textPageBytes,
): Promise<LocalInput | undefined> {
  const { task } = run;
  const { tier } = task.runtime!;
  if (!tier) return;
  const budget = typeof limit === 'number' ? undefined : limit.referenceTokens;
  if (budget !== undefined && (!Number.isFinite(budget) || budget <= 0)) return;
  const maxBytes = typeof limit === 'number' ? limit : referenceByteLimit(limit.referenceTokens);
  const id = randomUUID();
  const fragments: string[] = [];
  let durationMs = 0;
  let version: string | undefined;
  let cursor: TextCursor = { startLine: 1, startColumn: 1 };
  let minimumCost = 0;
  for (;;) {
    await run.checkpoint();
    if (signal.aborted || !safePath(workspace, file)) return;
    const stat = fs.lstatSync(path.join(workspace, file), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > maxBytes || stat.nlink > 1) return;
    const out = await executeAgentTool(
      { id, name: 'read_file', arguments: { path: file, ...cursor } },
      {
        workspacePath: workspace,
        mode: task.mode,
        roleTitle: '本地定位',
        modelName: '本地引擎',
        activeTier: tier,
        rules: run.rules ?? [],
        taskApprovedResources: new Set(),
        vault: runtime.vault,
        signal,
        touchedFiles: new Set(),
        requestPermission: async () => false,
      },
    );
    const read = out.textRead;
    if (signal.aborted || out.status !== 'done' || read?.path !== file) return;
    durationMs += out.durationMs;
    let text = out.outputForModel;
    let detail = out.detail;
    if (!read.complete) {
      // Only explicit project references opt into paging. A partial solo read
      // remains insufficient to authorize an edit, including on the last page.
      if (budget === undefined || !read.page || !read.range) return;
      version ??= read.range.version;
      if (version !== read.range.version) return;
      const { next, offset, length, lines } = read.page;
      const body = text.slice(offset, offset + length);
      const prefix = cursor.startLine + ': ';
      if (!body.startsWith(prefix)) return;
      const piece = cursor.startColumn > 1 ? body.slice(prefix.length) : (fragments.length ? '\n' : '') + body;
      fragments.push(piece);
      minimumCost += estimatedTokens(piece) - 1;
      if (minimumCost > budget) return;
      if (next) {
        if (next.startLine < cursor.startLine ||
          (next.startLine === cursor.startLine && next.startColumn <= cursor.startColumn)) return;
        cursor = next;
        continue;
      }
      detail = lines + ' 行，' + fragments.length + ' 页';
      text = runtime.vault.redact('文件 ' + file + '（共 ' + detail + '）：\n') + fragments.join('');
    } else if (fragments.length) return;
    if (budget !== undefined && estimatedTokens(text) > budget) return;
    return {
      path: file, text,
      tool: { id, status: out.status, label: out.label, detail, durationMs },
    };
  }
}

// Include the root and each applicable ancestor, even beyond the directory
// preview. An unreadable policy cannot authorize an automatic operation.
export async function projectRules(
  runtime: AgentRuntime,
  run: TaskRun,
  files: string[],
  known: string[] = [],
) {
  const paths = new Set(['AGENTS.md']);
  for (const file of files) {
    if (isProjectRule(file)) paths.add(file);
    const parts = file.split('/').slice(0, -1);
    for (let n = 1; n <= parts.length; n++) paths.add(parts.slice(0, n).join('/') + '/AGENTS.md');
  }
  const results: LocalInput[] = [];
  let characters = 0;
  for (const file of paths) {
    if (known.includes(file)) continue;
    const cwd = run.task.runtime!.workspace;
    if (!safePath(cwd, file)) return;
    if (!fs.lstatSync(path.join(cwd, file), { throwIfNoEntry: false })) continue;
    const input = await readLocalInput(runtime, run, file);
    if (!input) return;
    characters += input.text.length;
    if (characters > 48000) return;
    results.push(input);
  }
  return results;
}

export function onlyTestPaths(names: string[]) {
  return names.some((f) => testPath.test(f)) && names.every((f) => testPath.test(f) || documentPath.test(f));
}

// Ignore protected files only as *write targets*. Retain the entire obligation
// as a restriction, and enforce it by freezing the permitted paths. Ambiguous
// rows and requested edits never disappear through this normalization.
export function protectReferences(request: string, files: string[], draft: string) {
  const named = mentionedPaths(request, files);
  if (!named.length) return draft;
  const protectedFiles = files.filter(
    (file) =>
      (documentPath.test(file) || testPath.test(file)) &&
      !named.some((name) => name === file || name === path.posix.basename(file)),
  );
  if (!protectedFiles.length) return draft;
  try {
    const data = objectFrom(draft);
    if (
      !Array.isArray(data.acceptance) ||
      (data.restrictions !== undefined && !Array.isArray(data.restrictions))
    )
      return draft;
    const rows = data.acceptance.filter(
      (row: { text?: string; checks?: { kind?: string; target?: string; anyOf?: string }[] }) =>
        typeof row?.text === 'string' &&
        /保持不变|不得改动|不修改|不更改|不改动|原样保留|unchanged|do not modify/i.test(row.text) &&
        !/新增|补充|添加|另外|同时|\b(?:add|create)\b/i.test(row.text) &&
        Array.isArray(row.checks) &&
        row.checks.length > 0 &&
        row.checks.every(
          (check) =>
            check?.kind === 'diff' && !check.anyOf && check.target && protectedFiles.includes(check.target),
        ),
    );
    if (!rows.length || rows.length === data.acceptance.length) return draft;
    data.restrictions = [...(data.restrictions ?? []), ...rows.map((row: { text: string }) => row.text)];
    data.acceptance = data.acceptance.filter((row: unknown) => !rows.includes(row));
    return JSON.stringify(data);
  } catch {
    return draft;
  }
}

// File mentions in a guide are context. Only an explicit request for all
// listed modules may use its unambiguous per-file headings as a proposed set.
export function requestsGuideModules(request: string) {
  return (
    asksForReference.test(request) &&
    /(?:所有|全部|各个)(?:的)?模块|\ball (?:listed )?modules\b/i.test(request) &&
    mentionedPaths(request).every(isGuide)
  );
}

export function guideModules(guide: string) {
  if (guide.length > 2400 || asksForTests.test(guide) || forbidsExecution.test(guide)) return [];
  const lines = guide.split('\n').slice(1);
  if (!lines.every((line, i) => line.startsWith(i + 1 + ': '))) return [];
  const targets: string[] = [];
  for (const line of lines) {
    const text = line.slice(line.indexOf(': ') + 2).trim();
    const names = mentionedPaths(text);
    if (!names.length) continue;
    const [name] = names;
    if (
      names.length !== 1 ||
      !text.startsWith(name) ||
      !/\.(?:[cm]?js|ts|py)$/i.test(name) ||
      testPath.test(name) ||
      targets.includes(name)
    )
      return [];
    targets.push(name);
  }
  return targets.length >= 2 && targets.length <= 8 ? targets : [];
}

// For a short specification with one standalone rule per explicitly named
// module, use the actual rule and common constraints as the acceptance text.
// No fuzzy matching, paraphrase of old code, or change to either reader's
// checks, permissions, questions or restrictions. Other documents use the
// general multi-reading reconciliation path.
export function guideContract(request: string, files: string[], observations: string[], modules?: string[]) {
  const docs = files.filter(isGuide);
  if (docs.length !== 1 || !asksForReference.test(request) || asksForTests.test(request)) return;
  const targets =
    modules ?? mentionedPaths(request).filter((f) => !testPath.test(f) && /\.(?:[cm]?js|ts|py)$/i.test(f));
  if (targets.length < 2 || !targets.every((file) => files.includes(file))) return;
  const guide = observations[files.indexOf(docs[0])];
  if (!guide || guide.length > 2400 || asksForTests.test(guide)) return;
  const lines = guide.split('\n').slice(1);
  if (!lines.every((line, i) => line.startsWith(i + 1 + ': '))) return;
  const common: string[] = [];
  const byFile = new Map<string, string>();
  for (const line of lines) {
    const text = line.slice(line.indexOf(': ') + 2).trim();
    if (!text) continue;
    const named = targets.filter((file) => text.includes(file));
    if (!named.length) {
      common.push(text);
      continue;
    }
    if (named.length !== 1 || !text.startsWith(named[0]) || byFile.has(named[0])) return;
    byFile.set(named[0], text);
  }
  if (byFile.size !== targets.length) return;
  return (draft: string) => {
    try {
      const data = objectFrom(draft);
      if (!Array.isArray(data.acceptance) || data.acceptance.length !== targets.length + 1) return draft;
      const seen = new Set<string>();
      let command = false;
      for (const row of data.acceptance) {
        if (!Array.isArray(row.checks) || row.checks.length !== 1 || row.checks[0].anyOf) return draft;
        const check = row.checks[0];
        if (check.kind === 'diff' && byFile.has(check.target) && !seen.has(check.target)) {
          row.text = [byFile.get(check.target), ...common].join('\n');
          seen.add(check.target);
        } else if (
          !command &&
          check.kind === 'command' &&
          check.exitCode === 0 &&
          ['node --test', 'python3 -m unittest'].includes(check.command) &&
          request.includes(check.command)
        ) {
          row.text = '运行 ' + check.command + '，退出码为 0。';
          command = true;
        } else return draft;
      }
      return command && seen.size === targets.length ? JSON.stringify(data) : draft;
    } catch {
      return draft;
    }
  };
}
