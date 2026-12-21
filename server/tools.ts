import { prepareCommand } from './cleanTools';
import { applyTextEdits, textEdits } from './textEdits';
import { type TextCursor, searchPageMatches, searchSnippet, terminalWindow, textPageBytes, textWindow } from './textWindow';
import { safePath } from './snapshots';
import { projectCheckName } from './projectVerifier';
import { skipSnapshotEntry } from './fileScope';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ActionSkillId,
  PermissionTierId,
  PolicyRuleItem,
  RoleMemoryEntry,
  WorkMode,
} from '../src/types/domain';
import { ALL_ACTION_SKILLS } from '../src/data/modelCharacters';
import { inspectWorkspaceWebpage } from './headlessInspect';
import type { SecretVault } from './keychain';
import { normalizeToolArguments } from './protocol';
import {
  type CommandExecutionResult,
  evaluateCommandPolicy,
  evaluateFilePolicy,
  executeWorkspaceCommand,
} from './policy';

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface PermissionPromptInput {
  commandOrResource: string;
  matchedRule: string;
  expectedSideEffect: string;
  approvalKey: string;
}

export type IsolatedCommand = ((command: string, cwd: string, timeoutMs: number,
  signal: AbortSignal) => Promise<CommandExecutionResult>) & { readonly projectCheck?: string; readonly comparisonTimeoutMs?: number };

export interface ToolExecutionContext {
  isolatedCommand?: IsolatedCommand;
  workspacePath: string;
  mode: WorkMode;
  roleTitle: string;
  modelName: string;
  activeTier: PermissionTierId;
  rules: PolicyRuleItem[];
  taskApprovedResources: Set<string>;
  vault: SecretVault;
  signal: AbortSignal;
  touchedFiles: Set<string>;
  independentFilesOnly?: boolean;
  isolateCommand?: boolean;
  cleanPackage?:boolean;
  // The user-facing workspace path that a disposable snapshot was copied
  // from. Commands and tools inside that snapshot must confine absolute
  // references to the original workspace by resolving them into the copy.
  originWorkspacePath?: string;
  publicationRoot?: string;
  beforeWrite?: (target: string) => void;
  requestPermission: (input: PermissionPromptInput) => Promise<boolean>;
  onCommandResult?: (result: CommandExecutionResult) => void;
  onTranscript?: (text:string,truncated:boolean)=>void;
  measureProcess?:boolean;
  onDeliverableUpdated?: (markdown: string, target: string) => void;
  onRememberNote?: (kind: RoleMemoryEntry['kind'], content: string) => string;
  onRecallMemories?: (query: string, includeTeam: boolean) => string;
  onRequestRoleSpawn?: (req: {
    roleTitle: string;
    subtask: string;
    reason: string;
    capability?: 'executor' | 'verifier' | 'reviewer';
    preferredModelId?: string;
    requiredSkills?: ActionSkillId[];
  }) => Promise<ToolExecutionOutput>;
}

const escapeRegexp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Verification and execution commands are authored against the visible
// workspace path (for example `/app`) while they actually run in a disposable
// copy. Rewrite that alias inside the command so `cd /app`, `git -C /app` and
// absolute arguments touch the copy instead of the original tree. The path
// boundary check avoids changing unrelated paths such as `/application`.
export function aliasWorkspaceCommand(
  command: string,
  originWorkspacePath: string | undefined,
  snapshotRoot: string,
): string {
  if (!originWorkspacePath) return command;
  const origins = new Set<string>([path.resolve(originWorkspacePath)]);
  try {
    const real = fs.realpathSync(originWorkspacePath);
    if (real) origins.add(real);
  } catch {
    /* Keep the lexical path when the original workspace is unavailable. */
  }
  const target = path.resolve(snapshotRoot);
  for (const origin of [...origins].sort((a, b) => b.length - a.length)) {
    if (origin === target || origin === path.parse(origin).root) continue;
    try {
      if (fs.realpathSync(snapshotRoot) === origin) continue;
    } catch {
      /* The snapshot may not exist in a pure helper test. */
    }
    const pattern = new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRegexp(origin)}(?=$|[^A-Za-z0-9_.-])`, 'g');
    command = command.replace(pattern, (_match, prefix: string) => prefix + target);
  }
  return command;
}

export interface ToolExecutionOutput {
  emptySuite?:boolean;
  /** Exit status only. Keep the unredacted process transcript out of the tool journal. */
  previewExitCode?:number;
  outcomeUnknown?: boolean;
  status: 'done' | 'error' | 'blocked';
  label: string;
  detail: string;
  durationMs: number;
  outputForModel: string;
  textRead?: {
    path: string;
    complete: boolean;
    range?: { version: string; start: number; end: number };
    // Offsets refer to the redacted output only. No model-generated text is parsed as a cursor.
    page?: { offset: number; length: number; lines: number; next?: TextCursor };
  };
  commandResult?: CommandExecutionResult;
  screenshotAbsPath?: string;
}

export const FRANKENSTEIN_HOST_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const WALK_IGNORED_DIRS = new Set([
  '.git',
  '.swe-pro',
  '.swe-verified',
  '.frank-eval',
  'node_modules',
  'dist',
  '.next',
  '.turbo',
  'target',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.tox',
  '.eggs',
]);

const READ_TOOLS: ToolDefinition[] = [
  {
    name: 'list_files',
    description: '列出当前工作区目录或子目录下的文件与文件夹（含文件大小）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区的目录路径，默认为根目录 "."' },
        maxDepth: { type: 'number', description: '最大遍历深度（1-5，默认 3）' },
      },
    },
  },
  {
    name: 'read_file',
    description: '读取文本并显示行号。单次最多 2000 行或 50 KiB，未读完时按返回的行列位置继续。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区的文件路径' },
        startLine: { type: 'number', description: '起始行号（从 1 开始，可选）' },
        startColumn: { type: 'number', description: '用于接续超长行，首行的起始列（Unicode 码点，从 1 开始）' },
        endLine: { type: 'number', description: '结束行号（包含，可选）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_files',
    description: '在工作区文本文件中按关键字或正则表达式搜索匹配行，返回 path:line: content。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '要搜索的文本或正则表达式' },
        limit: { type:'integer', description:'返回的最大匹配行数，默认 100，总计至多 50 KiB' },
        offset: { type:'integer', description:'跳过前面已看过的匹配行数，默认 0' },
        path: { type: 'string', description: '相对文件路径或子目录（可选），默认整个项目' },
      },
      required: ['pattern'],
    },
  },
];

const WRITE_TOOLS: ToolDefinition[] = [
  {
    name: 'write_file',
    description: '在工作区内创建或覆写文件，自动创建父目录。用于新建源码、HTML、配置或脚本。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区的文件路径，例如 index.html 或 src/scene.js' },
        content: { type: 'string', description: '完整文件内容' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: '单次修改已有文件。优先使用 edits 数组，多个片段一次提交。每个 target 必须在同一版原文中唯一，片段不能重叠。单处也可用顶层 target、replacement，两种格式互斥。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区的文件路径' },
        edits: {
          type: 'array',
          description: '同一文件的全部独立修改，均基于本次调用前的原文。相邻或重合的片段请合并。',
          items: {
            type: 'object',
            properties: { target: {type:'string'}, replacement: {type:'string'} },
            required: ['target','replacement'],
            additionalProperties: false,
          },
        },
        target: { type: 'string', description: '待替换的精确原文片段' },
        replacement: { type: 'string', description: '替换后的新内容' },
      },
      required: ['path'],
    },
  },
];

const allowLongCommands = process.env.FRANKENSTEIN_LONG_COMMANDS === '1';

export function commandTimeout(requested: unknown, extended = allowLongCommands) {
  const fallback = extended ? 180000 : 25000;
  const max = extended ? 600000 : 60000;
  return Math.max(1000, Math.min(max, Math.round(asNumber(requested, fallback))));
}

const EXEC_TOOLS: ToolDefinition[] = [
  {
    name: 'run_command',
    description: '在工作区目录内运行一条本地终端命令（如语法检查、构建、测试、查看文件等），返回退出码与输出。不要启动无限阻塞的前台常驻服务。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 Shell 命令' },
        timeoutMs: { type: 'number', description: allowLongCommands
          ? '超时毫秒数（1000-600000，默认 180000）。首次编译较慢时可指定较长时限。'
          : '超时毫秒数（1000-60000，默认 25000）' },
      },
      required: ['command'],
    },
  },
  {
    name: 'fetch_url',
    description: '发起 HTTP/HTTPS GET 请求读取网页、接口或本地服务页面内容。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整 http:// 或 https:// 地址' },
        maxChars: { type: 'number', description: '最大返回字符数（默认 12000）' },
      },
      required: ['url'],
    },
  },
];

const DELIVERABLE_TOOL: ToolDefinition = {
  name: 'write_deliverable',
  description: '在商鞅模式下更新右侧“产出”面板的 Markdown 报告/表格，并可选同步保存为工作区文件。',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '产出标题（可选）' },
      markdown: { type: 'string', description: 'Markdown 格式的结构化产出正文或表格' },
      saveAsFile: { type: 'string', description: '可选：同时保存到工作区的相对文件路径（如 report.md）' },
    },
    required: ['markdown'],
  },
};

const MEMORY_TOOLS: ToolDefinition[] = [
  {
    name: 'remember_note',
    description: '将关键架构决策、接口约定、踩坑经验、产物清单或审查发现写入你的角色专属持久记忆（跨轮次与同项目任务自动保留）。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['decision', 'artifact', 'lesson', 'review_finding', 'todo'],
          description: '记忆类型',
        },
        content: { type: 'string', description: '简洁明确的记忆内容（1-2 句）' },
      },
      required: ['kind', 'content'],
    },
  },
  {
    name: 'recall_memories',
    description: '检索你的角色专属持久记忆（可选包含团队公开记忆，盲审角色自动屏蔽上游辩解）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键字（可选，留空返回最近记忆）' },
        includeTeam: { type: 'boolean', description: '是否同时检索其他角色的非盲审记忆（默认 false）' },
      },
    },
  },
];

const INSPECT_WEBPAGE_TOOL: ToolDefinition = {
  name: 'inspect_webpage',
  description:
    '启动临时本地静态服务器并用内置无头 Chromium + WebGL 打开工作区内的网页（默认 index.html），自动检测控制台报错、404 资源、WebGL 画布渲染有效性，支持运行 evalScript 验证接口（如 window.videoExport）并截图保存到 scratch/ 目录。',
  parameters: {
    type: 'object',
    properties: {
      entryPath: { type: 'string', description: '相对于工作区的页面入口路径，默认 index.html，支持查询参数和片段，如 index.html?x=2#t=35' },
      viewportWidth: { type: 'number', description: '视口宽度（320-3840，默认 1280）' },
      viewportHeight: { type: 'number', description: '视口高度（240-2160，默认 720）' },
      waitMs: { type: 'number', description: '页面加载后等待渲染毫秒数（默认 1500）' },
      evalScript: {
        type: 'string',
        description: '页面加载后执行的 async JS 脚本体，等待脚本结束后截图。请 await 定位和渲染，返回实际时间与帧号。进度 35% 对应总时长 × 0.35，例如 60 秒的第 21 秒',
      },
      screenshotPath: {
        type: 'string',
        description: '可选：保存 PNG 截图的相对路径（建议放在 scratch/ 目录，例如 scratch/preview.png）',
      },
    },
  },
};

const REQUEST_ROLE_SPAWN_TOOL: ToolDefinition = {
  name: 'request_role_spawn',
  description:
    '当任务包含独立且较重的子模块（如着色器/水体特效、复杂建筑/室内建模、动画与视频导出、专项测试脚本）时，向主控申请动态新建一位专家角色并立即委派该子任务，完成后返回其产出摘要。',
  parameters: {
    type: 'object',
    properties: {
      roleTitle: { type: 'string', description: '专家角色名称，例如“水体与三渲二着色器专家”或“视频导出测试员”' },
      subtask: { type: 'string', description: '明确的子任务目标、负责创建/修改的文件清单与完成标准' },
      reason: { type: 'string', description: '为什么需要拆分此专家角色的一句话理由' },
      capability: {
        type: 'string',
        enum: ['executor', 'verifier', 'reviewer'],
        description: '角色工具权限类型（默认 executor）',
      },
      preferredModelId: { type: 'string', description: '可选：推荐使用的可用模型 id' },
      requiredSkills: {
        type: 'array',
        items: { type: 'string', enum: ALL_ACTION_SKILLS },
        description: '可选：该子任务最核心的动作能力维度（用于按能力榜自动择优选角）',
      },
    },
    required: ['roleTitle', 'subtask', 'reason'],
  },
};

const COORDINATOR_GOVERNANCE_TOOLS: ToolDefinition[] = [
  {
    name: 'update_task_brief',
    description: '更新任务简报（目标、涉及范围、验收清单与待确认项），立即同步到右侧“需求”面板并供全队遵循。',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '清晰的一句话任务核心目标' },
        scope: { type: 'string', description: '涉及目录或模块范围（可选）' },
        acceptanceCriteria: {
          type: 'array',
          items: { type: 'string' },
          description: '可核验的验收要求列表',
        },
        openQuestions: {
          type: 'array',
          items: { type: 'string' },
          description: '待确认事项列表（可选）',
        },
      },
      required: ['goal'],
    },
  },
  {
    name: 'assign_slot_model',
    description:
      '为内置分工槽位（head/eyes/throat/chest/right_arm/left_arm/torso/legs）分配可用模型目录中的模型。普通任务轮次中，对未锁定槽位的调整仅对当前对话会话生效，不会影响其他会话；已锁定槽位不可更改。若不传 modelId 或传 "auto"，将结合 requiredSkills 按动作评分榜自动择优。',
    parameters: {
      type: 'object',
      properties: {
        slotId: {
          type: 'string',
          enum: ['head', 'eyes', 'throat', 'chest', 'right_arm', 'left_arm', 'torso', 'legs'],
          description: '目标分工槽位',
        },
        modelId: { type: 'string', description: '可用模型目录内的模型 id 或名称；省略或填 "auto" 时按动作评分榜自动择优' },
        requiredSkills: {
          type: 'array',
          items: { type: 'string', enum: ALL_ACTION_SKILLS },
          description: '该槽位在本任务中最需要的动作能力标签（如 visual_webgl_ui、surgical_edit、blind_code_review）',
        },
        reason: { type: 'string', description: '一句简短的选择理由' },
      },
      required: ['slotId', 'reason'],
    },
  },
  {
    name: 'spawn_role',
    description:
      '动态新建（或唤醒同名的已有）自定义专家角色并派发明确子任务，从可用模型池中为其挑选最匹配的模型。适合把复杂项目拆分为清晰模块由多位专家分工落盘。',
    parameters: {
      type: 'object',
      properties: {
        roleTitle: { type: 'string', description: '新角色名称，如“码头与建筑室内建模专家”' },
        subtask: { type: 'string', description: '该角色负责创建/修改的具体文件、接口约定与验收要点' },
        reason: { type: 'string', description: '新增该角色的理由' },
        modelId: { type: 'string', description: '从可用模型池中选择的模型 id 或名称（可选，未填时按动作评分榜自动择优）' },
        requiredSkills: {
          type: 'array',
          items: { type: 'string', enum: ALL_ACTION_SKILLS },
          description: '可选：该专家角色所需的核心动作能力维度',
        },
        capability: {
          type: 'string',
          enum: ['executor', 'verifier', 'reviewer'],
          description: '角色工具能力级别（默认 executor）',
        },
        systemPrompt: { type: 'string', description: '该专家角色的定制系统提示词与专长约束（可选）' },
        executionPhase: {
          type: 'string',
          enum: ['before_main', 'after_main'],
          description: '在主执行之前还是之后运行（默认 after_main；若主执行需要整合其模块则选 before_main）',
        },
      },
      required: ['roleTitle', 'subtask', 'reason'],
    },
  },
  {
    name: 'propose_plans',
    description: '当存在多种架构路线需要用户二选一时，输出方案对比卡片并暂停等待用户选用。',
    parameters: {
      type: 'object',
      properties: {
        plans: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              summary: { type: 'string' },
              filesCount: { type: 'number' },
              riskLevel: { type: 'string', enum: ['低', '中', '高'] },
              estimatedDuration: { type: 'string' },
            },
            required: ['title', 'summary'],
          },
        },
      },
      required: ['plans'],
    },
  },
  {
    name: 'ask_clarification',
    description: '仅当需求存在重大歧义无法直接开工时，向用户弹出追问选项卡片并暂停等待答复。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '需要用户确认的问题' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: '2-4 个清晰选项',
        },
      },
      required: ['question', 'options'],
    },
  },
];

export function getCoordinatorTools(): ToolDefinition[] {
  return [...READ_TOOLS, ...MEMORY_TOOLS, ...COORDINATOR_GOVERNANCE_TOOLS];
}

export function getToolsForRole(
  mode: WorkMode,
  role: 'executor' | 'verifier' | 'reviewer',
  options?: { allowRoleSpawn?: boolean; independentFilesOnly?: boolean },
): ToolDefinition[] {
  if (options?.independentFilesOnly) {
    return [...READ_TOOLS, ...WRITE_TOOLS, INSPECT_WEBPAGE_TOOL, ...MEMORY_TOOLS,
      ...EXEC_TOOLS.filter(tool => tool.name === 'fetch_url')];
  }
  if (role === 'reviewer') return [...READ_TOOLS, ...MEMORY_TOOLS];
  if (role === 'verifier') {
    return [...READ_TOOLS, ...EXEC_TOOLS, INSPECT_WEBPAGE_TOOL, ...MEMORY_TOOLS];
  }
  const base = [
    ...READ_TOOLS,
    ...WRITE_TOOLS,
    ...EXEC_TOOLS,
    INSPECT_WEBPAGE_TOOL,
    ...MEMORY_TOOLS,
  ];
  if (options?.allowRoleSpawn !== false) {
    base.push(REQUEST_ROLE_SPAWN_TOOL);
  }
  if (mode === 'shangyang') {
    base.push(DELIVERABLE_TOOL);
  }
  return base;
}

function asString(val: unknown): string {
  return typeof val === 'string' ? val : '';
}

function asNumber(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function stripHtmlToText(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isHostRepoProtectedOverwrite(
  absRoot: string,
  absTarget: string,
): boolean {
  if (path.resolve(absRoot) !== FRANKENSTEIN_HOST_ROOT) return false;
  return fs.existsSync(absTarget);
}

// Secondary executors can create independent files and revise their own output.
// Enforce ownership at dispatch too, since native tool calls can name unadvertised tools.
function canWriteIndependentFile(root: string, target: string, owned: ReadonlySet<string>): boolean {
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) return false;
    if (current === target && stat && (!stat.isFile() || stat.nlink > 1 || !owned.has(relative))) return false;
  }
  return true;
}

export async function executeAgentTool(
  call: ModelToolCall,
  ctx: ToolExecutionContext,
): Promise<ToolExecutionOutput> {
  const started = Date.now();
  const absRoot = path.resolve(ctx.workspacePath);
  const normalizedCall = normalizeToolArguments(call, absRoot, ctx.originWorkspacePath);
  const args = normalizedCall.arguments ?? {};

  if (ctx.signal.aborted) {
    return {
      status: 'blocked',
      label: `已中止：${call.name}`,
      detail: '任务已停止',
      durationMs: 0,
      outputForModel: '任务已被用户中止。',
    };
  }

  try {
    if (ctx.independentFilesOnly) {
      const allowed = getToolsForRole(ctx.mode, 'executor', { independentFilesOnly: true });
      const file = call.name === 'inspect_webpage' ? asString(args.screenshotPath).trim()
        : ['write_file', 'edit_file'].includes(call.name) ? asString(args.path).trim() : '';
      if (!allowed.some(tool => tool.name === call.name) ||
          (file && !canWriteIndependentFile(absRoot, path.resolve(absRoot, file), ctx.touchedFiles))) {
        const detail = '并行执行仅可新建独立文件和修改自己创建的文件。已有文件请交由主执行修改，命令交由测试角色运行。';
        return {
          status: 'blocked', label: `写入隔离 · ${file || call.name}`, detail,
          durationMs: Date.now() - started, outputForModel: `${file || call.name} 已拦截。${detail}`,
        };
      }
    }

    if (call.name === 'list_files') {
      const relInput = asString(args.path).trim() || '.';
      const maxDepth = Math.max(1, Math.min(5, Math.round(asNumber(args.maxDepth, 3))));
      const policy = evaluateFilePolicy(
        relInput,
        'read',
        absRoot,
        ctx.activeTier,
        ctx.rules,
        ctx.taskApprovedResources,
      );
      if (policy.verdict === 'deny') {
        return {
          status: 'blocked',
          label: `列出目录：${relInput}`,
          detail: policy.matchedRule,
          durationMs: Date.now() - started,
          outputForModel: `拒绝访问目录 ${relInput}（${policy.matchedRule}）。`,
        };
      }
      if (policy.verdict === 'ask') {
        const approved = await ctx.requestPermission({
          commandOrResource: `list_files ${relInput}`,
          matchedRule: policy.matchedRule,
          expectedSideEffect: `读取目录 ${relInput} 下的文件列表`,
          approvalKey: `read:${relInput}`,
        });
        if (!approved) {
          return {
            status: 'blocked',
            label: `列出目录：${relInput}`,
            detail: '用户拒绝访问该目录',
            durationMs: Date.now() - started,
            outputForModel: `用户拒绝访问目录 ${relInput}。`,
          };
        }
      }

      const targetDir = path.resolve(absRoot, relInput);
      if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
        return {
          status: 'error',
          label: `列出目录：${relInput}`,
          detail: '目录不存在',
          durationMs: Date.now() - started,
          outputForModel: `目录不存在：${relInput}`,
        };
      }

      const entriesOut: string[] = [];
      const walk = (dir: string, relBase: string, depth: number) => {
        if (entriesOut.length >= 200 || depth > maxDepth) return;
        let items: fs.Dirent[];
        try {
          items = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        items.sort((a, b) => a.name.localeCompare(b.name));
        for (const item of items) {
          if (entriesOut.length >= 200) break;
          if (item.isSymbolicLink() || skipSnapshotEntry(item.name) || WALK_IGNORED_DIRS.has(item.name)) continue;
          const rel = relBase ? `${relBase}/${item.name}` : item.name;
          const full = path.join(dir, item.name);
          if (item.isDirectory()) {
            entriesOut.push(`${rel}/`);
            walk(full, rel, depth + 1);
          } else if (item.isFile()) {
            const size = fs.statSync(full).size;
            entriesOut.push(`${rel} (${size} B)`);
          }
        }
      };
      walk(targetDir, relInput === '.' ? '' : relInput.replace(/\/+$/, ''), 1);
      const output =
        entriesOut.length > 0
          ? entriesOut.join('\n')
          : '(目录为空，当前没有任何文件)';
      return {
        status: 'done',
        label: `列出目录：${relInput}`,
        detail: `共 ${entriesOut.length} 项`,
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: ctx.vault.redact(output),
      };
    }

    if (call.name === 'read_file') {
      const relInput = asString(args.path).trim();
      if (!relInput) {
        return {
          status: 'error',
          label: '读取文件',
          detail: '缺少 path 参数',
          durationMs: Date.now() - started,
          outputForModel: '错误：read_file 必须提供 path 参数。',
        };
      }
      const policy = evaluateFilePolicy(
        relInput,
        'read',
        absRoot,
        ctx.activeTier,
        ctx.rules,
        ctx.taskApprovedResources,
      );
      if (policy.verdict === 'deny') {
        return {
          status: 'blocked',
          label: `读取文件：${relInput}`,
          detail: policy.matchedRule,
          durationMs: Date.now() - started,
          outputForModel: `操作被权限策略拒绝：不能读取 ${relInput}（${policy.matchedRule}）。`,
        };
      }
      if (policy.verdict === 'ask') {
        const approved = await ctx.requestPermission({
          commandOrResource: `read_file ${relInput}`,
          matchedRule: policy.matchedRule,
          expectedSideEffect: `读取工作区外文件 ${relInput}`,
          approvalKey: `read:${relInput}`,
        });
        if (!approved) {
          return {
            status: 'blocked',
            label: `读取文件：${relInput}`,
            detail: '用户拒绝读取',
            durationMs: Date.now() - started,
            outputForModel: `用户拒绝读取文件 ${relInput}。`,
          };
        }
      }

      const absTarget = path.resolve(absRoot, relInput);
      if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
        return {
          status: 'error',
          label: `读取文件：${relInput}`,
          detail: '文件不存在',
          durationMs: Date.now() - started,
          outputForModel: `文件不存在：${relInput}`,
        };
      }

      const buf = fs.readFileSync(absTarget);
      for (let i = 0; i < Math.min(buf.length, 4096); i += 1) {
        if (buf[i] === 0) {
          return {
            status: 'done',
            label: `读取文件：${relInput}`,
            detail: `二进制文件（${buf.length} B）`,
            durationMs: Math.max(1, Date.now() - started),
            outputForModel: `文件 ${relInput} 是二进制文件（${buf.length} 字节），无法按文本显示。`,
          };
        }
      }

      const allLines = buf.toString('utf8').split('\n');
      const startLine = Math.round(asNumber(args.startLine, 1));
      const startColumn = Math.round(asNumber(args.startColumn, 1));
      const page = textWindow(allLines, {
        startLine, startColumn, endLine: Math.round(asNumber(args.endLine, allLines.length)),
      }, line => ctx.vault.redact(line));
      const label = '读取文件：' + relInput;
      if (!page) {
        const detail = '范围无效。文件共 ' + allLines.length + ' 行，起始行和列从 1 开始，结束行不能早于起始行。';
        return {status:'error', label, detail, durationMs: Date.now() - started, outputForModel:detail};
      }
      const {endLine, complete, body, next} = page;
      const column = startColumn > 1 ? '，首行从第 ' + startColumn + ' 列开始' : '';
      const requestedEnd = endLine === args.endLine && !page.partialLastLine;
      const continuation = requestedEnd ? '已到指定末行，按需续读 ' : '继续读取 ';
      const header = ctx.vault.redact(`文件 ${relInput}（显示第 ${startLine}-${endLine} 行，共 ${allLines.length} 行${column}）：\n`);
      const cursor = next && ('startLine=' + next.startLine + (next.startColumn > 1 ? ' startColumn=' + next.startColumn : ''));
      return {
        status: 'done',
        label,
        detail: `${startLine}-${endLine} / ${allLines.length} 行`,
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: header + body + (cursor ? '\n[' + continuation + cursor + ']' : ''),
        textRead: {
          path: path.relative(absRoot, absTarget).split(path.sep).join('/'), complete,
          ...(!complete && { page: { offset: header.length, length: body.length, lines: allLines.length, next } }),
          range: {
            version: createHash('sha256').update(buf).digest('hex'),
            start: startLine + (startColumn > 1 ? 1 : 0),
            end: endLine - (page.partialLastLine ? 1 : 0),
          },
        },
      };
    }

    if (call.name === 'search_files') {
      const pattern = asString(args.pattern).trim();
      const relInput = asString(args.path).trim() || '.';
      if (!pattern) {
        return {
          status: 'error',
          label: '搜索代码',
          detail: '缺少 pattern 参数',
          durationMs: Date.now() - started,
          outputForModel: '错误：search_files 必须提供 pattern 参数。',
        };
      }
      const policy = evaluateFilePolicy(
        relInput,
        'read',
        absRoot,
        ctx.activeTier,
        ctx.rules,
        ctx.taskApprovedResources,
      );
      if (policy.verdict === 'deny') {
        return {
          status: 'blocked',
          label: `搜索：${pattern}`,
          detail: policy.matchedRule,
          durationMs: Date.now() - started,
          outputForModel: `拒绝搜索 ${relInput}（${policy.matchedRule}）。`,
        };
      }

      let regex: RegExp;
      try {
        regex = new RegExp(pattern, 'i');
      } catch {
        regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      }

      const target = path.resolve(absRoot, relInput);
      const relative = path.relative(absRoot, target).split(path.sep).join('/') || '.';
      const failed = (detail:string, status:'error'|'blocked'='error'):ToolExecutionOutput=>({
        status, label:'搜索：'+pattern, detail, durationMs:Date.now()-started, outputForModel:detail,
      });
      if (policy.verdict !== 'allow'||!safePath(absRoot,relative))
        return failed('搜索范围仅限本项目中已允许读取的普通文件或目录。','blocked');
      const matches: string[] = [];
      const limit = Math.max(1, Math.floor(asNumber(args.limit, searchPageMatches)));
      const offset = Math.max(0, Math.floor(asNumber(args.offset, 0)));
      let seen = 0, bytes = 0, more = false;
      const inspect = (full:string, rel:string) => {
        const filePol=evaluateFilePolicy(rel,'read',absRoot,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
        if(filePol.verdict!=='allow')return '当前文件未获读取权限。';
        try {
          const stat=fs.lstatSync(full);
          if(!stat.isFile()||stat.nlink>1)return '仅搜索普通的独立文件。';
          if(stat.size>2*1024*1024)return '文件超过搜索大小限制，请分段读取。';
          const buf=fs.readFileSync(full);
          if(buf.subarray(0,2048).includes(0))return '不能搜索二进制文件。';
          const lines=buf.toString('utf8').split('\n');
          for(let idx=0;idx<lines.length&&!more;idx++){
            const match=regex.exec(lines[idx]);
            if (!match || seen++ < offset) continue;
            const line = ctx.vault.redact(lines[idx]);
            const item = rel + ':' + (idx+1) + ': ' + searchSnippet(line, match.index);
            const size = Buffer.byteLength(item) + (matches.length ? 1 : 0);
            if (matches.length >= limit || bytes + size > textPageBytes) {
              more = true;
              break;
            }
            bytes += size;
            matches.push(item);
          }
        } catch {
          return '文件无法读取。';
        }
      };
      const walk=(dir:string,relBase:string,depth:number)=>{
        if(more||depth>10)return;
        let entries:fs.Dirent[];
        try {entries=fs.readdirSync(dir,{withFileTypes:true});}
        catch {return '无法读取目录。';}
        for(const item of entries){
          if(more)break;
          if(item.isSymbolicLink()||skipSnapshotEntry(item.name)||WALK_IGNORED_DIRS.has(item.name))continue;
          const rel=relBase?relBase+'/'+item.name:item.name;
          const full=path.join(dir,item.name);
          if(item.isDirectory())walk(full,rel,depth+1);
          else if(item.isFile())inspect(full,rel);
        }
      };
      const stat=fs.lstatSync(target,{throwIfNoEntry:false});
      if(!stat)return failed('搜索路径不存在，请核实相对路径。');
      const problem=stat.isDirectory()?walk(target,relative==='.'?'':relative,1):inspect(target,relative);
      if(problem)return failed(problem);

      return {
        status: 'done',
        label: `搜索：${pattern}`,
        detail: `命中 ${matches.length} 处`,
        durationMs: Math.max(1, Date.now() - started),
        outputForModel:
          matches.length > 0
            ? ctx.vault.redact(matches.join('\n')) + (more ? '\n[继续搜索 offset=' + (offset + matches.length) + ']' : '')
            : `未找到与 "${pattern}" 匹配的内容。`,
      };
    }

    if (call.name === 'write_file') {
      const relInput = asString(args.path).trim();
      const content = typeof args.content === 'string' ? args.content : '';
      if (!relInput) {
        return {
          status: 'error',
          label: '写入文件',
          detail: '缺少 path 参数',
          durationMs: Date.now() - started,
          outputForModel: '错误：write_file 必须提供 path 参数。',
        };
      }

      const absTarget = path.resolve(absRoot, relInput);
      let policy = evaluateFilePolicy(
        relInput,
        'write',
        absRoot,
        ctx.activeTier,
        ctx.rules,
        ctx.taskApprovedResources,
      );
      const hostProtected = isHostRepoProtectedOverwrite(
        ctx.publicationRoot ?? absRoot,
        path.resolve(ctx.publicationRoot ?? absRoot, relInput),
      );
      if (
        hostProtected &&
        policy.verdict === 'allow' &&
        ctx.activeTier !== 'turbo' &&
        !ctx.taskApprovedResources.has(`write:${relInput}`)
      ) {
        policy = {
          verdict: 'ask',
          matchedRule: '当前工作区为弗兰肯斯坦自身目录：覆盖宿主文件需你确认',
          sensitive: true,
        };
      }

      if (policy.verdict === 'deny') {
        return {
          status: 'blocked',
          label: `写入文件：${relInput}`,
          detail: policy.matchedRule,
          durationMs: Date.now() - started,
          outputForModel: `操作被权限策略拒绝：禁止写入 ${relInput}（${policy.matchedRule}）。`,
        };
      }
      if (policy.verdict === 'ask') {
        const approved = await ctx.requestPermission({
          commandOrResource: `write_file ${relInput}`,
          matchedRule: policy.matchedRule,
          expectedSideEffect: `将在 ${path.basename(absRoot)} 中写入文件 ${relInput}（${content.split('\n').length} 行）`,
          approvalKey: `write:${relInput}`,
        });
        if (!approved) {
          return {
            status: 'blocked',
            label: `写入文件：${relInput}`,
            detail: '用户拒绝写入',
            durationMs: Date.now() - started,
            outputForModel: `用户拒绝写入文件 ${relInput}。`,
          };
        }
      }

      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      const relNormalized = path.relative(absRoot, absTarget);
      ctx.beforeWrite?.(absTarget);
      fs.writeFileSync(absTarget, content, {
        encoding: 'utf8', flag: ctx.independentFilesOnly && !ctx.touchedFiles.has(relNormalized) ? 'wx' : 'w',
      });
      ctx.touchedFiles.add(relNormalized);
      const lineCount = content.split('\n').length;
      return {
        status: 'done',
        label: `写入文件：${relNormalized}`,
        detail: `${lineCount} 行 · ${Buffer.byteLength(content, 'utf8')} B`,
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: `已成功写入 ${relNormalized}（共 ${lineCount} 行）。`,
      };
    }

    if (call.name === 'edit_file') {
      const relInput = asString(args.path).trim();
      const edits = textEdits(args);
      if (!edits) {
        return {
          status: 'error',
          label: `修改文件：${relInput || '(未指定)'}`,
          detail: '片段替换参数无效',
          durationMs: Date.now() - started,
          outputForModel: 'edit_file 需要 path 和非空 edits 数组，每项含非空 target 和字符串 replacement。单处也可只用顶层 target、replacement。',
        };
      }

      const absTarget = path.resolve(absRoot, relInput);
      let policy = evaluateFilePolicy(
        relInput,
        'write',
        absRoot,
        ctx.activeTier,
        ctx.rules,
        ctx.taskApprovedResources,
      );
      const hostProtected = isHostRepoProtectedOverwrite(
        ctx.publicationRoot ?? absRoot,
        path.resolve(ctx.publicationRoot ?? absRoot, relInput),
      );
      if (
        hostProtected &&
        policy.verdict === 'allow' &&
        ctx.activeTier !== 'turbo' &&
        !ctx.taskApprovedResources.has(`write:${relInput}`)
      ) {
        policy = {
          verdict: 'ask',
          matchedRule: '当前工作区为弗兰肯斯坦自身目录：覆盖宿主文件需你确认',
          sensitive: true,
        };
      }

      if (policy.verdict === 'deny') {
        return {
          status: 'blocked',
          label: `修改文件：${relInput}`,
          detail: policy.matchedRule,
          durationMs: Date.now() - started,
          outputForModel: `操作被权限策略拒绝：禁止修改 ${relInput}（${policy.matchedRule}）。`,
        };
      }
      if (policy.verdict === 'ask') {
        const approved = await ctx.requestPermission({
          commandOrResource: `edit_file ${relInput}`,
          matchedRule: policy.matchedRule,
          expectedSideEffect: `将在 ${path.basename(absRoot)} 中修改文件 ${relInput}`,
          approvalKey: `write:${relInput}`,
        });
        if (!approved) {
          return {
            status: 'blocked',
            label: `修改文件：${relInput}`,
            detail: '用户拒绝修改',
            durationMs: Date.now() - started,
            outputForModel: `用户拒绝修改文件 ${relInput}。`,
          };
        }
      }

      if (!fs.existsSync(absTarget) || !fs.statSync(absTarget).isFile()) {
        return {
          status: 'error',
          label: `修改文件：${relInput}`,
          detail: '文件不存在',
          durationMs: Date.now() - started,
          outputForModel: `文件不存在：${relInput}。如需新建文件请使用 write_file。`,
        };
      }

      const existing = fs.readFileSync(absTarget, 'utf8');
      const result = applyTextEdits(existing, edits);
      if (!result.ok) {
        return {
          status: 'error',
          label: '修改文件：' + relInput,
          detail: result.reason,
          durationMs: Date.now() - started,
          outputForModel: result.reason + '。文件未修改，请根据同一版原文重新提交本批修改。',
        };
      }
      ctx.beforeWrite?.(absTarget);
      fs.writeFileSync(absTarget, result.text, 'utf8');
      const relNormalized = path.relative(absRoot, absTarget);
      ctx.touchedFiles.add(relNormalized);
      return {
        status: 'done',
        label: `修改文件：${relNormalized}`,
        detail: '已替换 ' + edits.length + ' 个片段',
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: '已成功更新 ' + relNormalized + '，替换了 ' + edits.length + ' 个片段。',
      };
    }

    if (call.name === 'run_command') {
      const command = asString(args.command).trim();
      if (!command) {
        return {
          status: 'error',
          label: '运行本地命令',
          detail: '命令为空，已跳过',
          durationMs: Date.now() - started,
          outputForModel: '错误：run_command 必须提供非空的 command 字符串。',
        };
      }
      if(command===projectCheckName&&(!ctx.isolateCommand||!ctx.isolatedCommand?.projectCheck)){
        return {status:'blocked',label:'项目检查不可用',detail:'缺少主机登记的隔离检查',
          durationMs:0,outputForModel:'项目检查未登记，禁止通过本机终端替代。'};
      }
      const timeoutMs = commandTimeout(args.timeoutMs);
      const policy = evaluateCommandPolicy(
        command,
        ctx.activeTier,
        ctx.rules,
        ctx.taskApprovedResources,
      );
      if (policy.verdict === 'deny') {
        return {
          status: 'blocked',
          label: `权限拦截：${command}`,
          detail: policy.matchedRule,
          durationMs: Date.now() - started,
          outputForModel: `命令 "${command}" 被权限策略直接拒绝（${policy.matchedRule}）。请改用安全命令。`,
        };
      }
      if (policy.verdict === 'ask') {
        const approved = await ctx.requestPermission({
          commandOrResource: command,
          matchedRule: policy.matchedRule,
          expectedSideEffect: `将在本地目录 ${path.basename(absRoot)} 中运行该命令`,
          approvalKey: command,
        });
        if (!approved) {
          return {
            status: 'blocked',
            label: `权限拦截：${command}`,
            detail: '你拒绝了该命令的执行申请',
            durationMs: Date.now() - started,
            outputForModel: `用户拒绝运行命令 "${command}"。请调整方案或向用户说明。`,
          };
        }
      }

      // Commands are written against the visible workspace path, but candidate
      // and verification work happens in a disposable copy of it. Resolve the
      // alias before execution so `cd /app` cannot leave the snapshot (and
      // pollute the original tree with caches or other artifacts).
      const executionCommand = aliasWorkspaceCommand(command, ctx.originWorkspacePath, absRoot);
      const setup=ctx.isolateCommand?await prepareCommand(command,absRoot,ctx):{};
      if(setup.error)return {status:'error',label:'独立运行环境',durationMs:Date.now()-started,
        detail:setup.error,outputForModel:ctx.vault.redact(setup.error),
        commandResult:{command,exitCode:127,lines:[ctx.vault.redact(setup.error)],durationMs:Date.now()-started}};
      const rawResult = ctx.isolateCommand && ctx.isolatedCommand
        ? await ctx.isolatedCommand(executionCommand, absRoot, timeoutMs, ctx.signal)
        : await executeWorkspaceCommand(executionCommand, absRoot, ctx.vault, timeoutMs, ctx.signal, ctx.isolateCommand, ctx.onTranscript,ctx.measureProcess);
      const sanitized = rawResult.lines.map(line => ctx.vault.redact(line));
      const lines = rawResult.truncated ? sanitized : terminalWindow(sanitized);
      const cmdRes = { ...rawResult, ...(setup.install&&{install:setup.install}), lines, ...(lines !== sanitized && {truncated:true}) };
      ctx.onCommandResult?.(cmdRes);
      const outputSummary = [
        ...(cmdRes.reused?['复用同一版本、同一检查环境的通过记录，耗时为原始测量。']:[]),
        ...(cmdRes.measurement?['登记指标 '+JSON.stringify(cmdRes.measurement)]:[]),
        ...cmdRes.lines,
      ].join('\n');
      return {
        status: cmdRes.exitCode === 0 ? 'done' : 'error',
        label: `运行本地命令：${command}`,
        detail: `退出码 ${cmdRes.exitCode} · 耗时 ${cmdRes.durationMs}ms · 输出 ${cmdRes.lines.length} 行`,
        durationMs: cmdRes.durationMs,
        outputForModel: `命令：${command}\n退出码：${cmdRes.exitCode}\n输出：\n${outputSummary}`,
        commandResult: cmdRes,
      };
    }

    if (call.name === 'fetch_url') {
      const url = asString(args.url).trim();
      const maxChars = Math.max(500, Math.min(30000, Math.round(asNumber(args.maxChars, 12000))));
      if (!/^https?:\/\//i.test(url)) {
        return {
          status: 'error',
          label: `请求网页：${url || '(空)'}`,
          detail: '仅支持 http:// 或 https://',
          durationMs: Date.now() - started,
          outputForModel: '错误：fetch_url 仅支持 http:// 或 https:// 开头的地址。',
        };
      }
      const policyCmd = `fetch ${url}`;
      const policy = evaluateCommandPolicy(
        policyCmd,
        ctx.activeTier,
        ctx.rules,
        ctx.taskApprovedResources,
      );
      if (policy.verdict === 'deny') {
        return {
          status: 'blocked',
          label: `请求网页：${url}`,
          detail: policy.matchedRule,
          durationMs: Date.now() - started,
          outputForModel: `网络请求被拒绝（${policy.matchedRule}）。`,
        };
      }
      if (policy.verdict === 'ask') {
        const approved = await ctx.requestPermission({
          commandOrResource: policyCmd,
          matchedRule: policy.matchedRule,
          expectedSideEffect: `向外部地址发起只读 HTTP GET 请求`,
          approvalKey: policyCmd,
        });
        if (!approved) {
          return {
            status: 'blocked',
            label: `请求网页：${url}`,
            detail: '用户拒绝网络请求',
            durationMs: Date.now() - started,
            outputForModel: `用户拒绝访问 ${url}。`,
          };
        }
      }

      const fetchCtrl = new AbortController();
      const timer = setTimeout(() => fetchCtrl.abort(), 10000);
      const onParentAbort = () => fetchCtrl.abort();
      ctx.signal.addEventListener('abort', onParentAbort, { once: true });
      try {
        const res = await fetch(url, { signal: fetchCtrl.signal });
        const contentType = res.headers.get('content-type') ?? '';
        const raw = await res.text();
        const cleaned = contentType.includes('text/html') ? stripHtmlToText(raw) : raw;
        const body = cleaned.slice(0, maxChars);
        return {
          status: res.ok ? 'done' : 'error',
          label: `请求网页：${url}`,
          detail: `HTTP ${res.status} · ${body.length} 字符`,
          durationMs: Math.max(1, Date.now() - started),
          outputForModel: ctx.vault.redact(`HTTP ${res.status} (${contentType})\n${body}`),
        };
      } catch (error) {
        const detail = ctx.vault.redact(error instanceof Error ? error.message : String(error));
        return { status:'error', outcomeUnknown:true, label:'请求网页', detail,
          outputForModel:detail, durationMs:Math.max(1,Date.now()-started) };
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onParentAbort);
      }
    }

    if (call.name === 'remember_note') {
      const rawKind = asString(args.kind).trim();
      const validKinds: RoleMemoryEntry['kind'][] = [
        'decision',
        'artifact',
        'lesson',
        'review_finding',
        'todo',
      ];
      const kind = validKinds.includes(rawKind as RoleMemoryEntry['kind'])
        ? (rawKind as RoleMemoryEntry['kind'])
        : 'lesson';
      const content = asString(args.content).trim();
      if (!content) {
        return {
          status: 'error',
          label: '记录角色记忆',
          detail: '缺少 content 参数',
          durationMs: Math.max(1, Date.now() - started),
          outputForModel: '错误：remember_note 必须提供非空的 content。',
        };
      }
      const msg = ctx.onRememberNote
        ? ctx.onRememberNote(kind, content)
        : `已暂存记忆：${content}`;
      return {
        status: 'done',
        label: `写入角色记忆（${kind}）`,
        detail: content.slice(0, 64),
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: msg,
      };
    }

    if (call.name === 'recall_memories') {
      const query = asString(args.query).trim();
      const includeTeam = Boolean(args.includeTeam);
      const output = ctx.onRecallMemories
        ? ctx.onRecallMemories(query, includeTeam)
        : '当前角色尚无历史记忆。';
      return {
        status: 'done',
        label: `检索角色记忆${query ? `：${query}` : ''}`,
        detail: includeTeam ? '含团队公开记忆' : '仅当前角色',
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: output,
      };
    }

    if (call.name === 'request_role_spawn') {
      const roleTitle = asString(args.roleTitle).trim();
      const subtask = asString(args.subtask).trim();
      const reason = asString(args.reason).trim() || '拆分专项子任务以提高完成度';
      const rawCap = asString(args.capability).trim();
      const capability: 'executor' | 'verifier' | 'reviewer' =
        rawCap === 'verifier' || rawCap === 'reviewer' ? rawCap : 'executor';
      const preferredModelId = asString(args.preferredModelId).trim() || undefined;
      const requiredSkills = Array.isArray(args.requiredSkills)
        ? args.requiredSkills.filter(
            (s): s is ActionSkillId =>
              typeof s === 'string' && (ALL_ACTION_SKILLS as string[]).includes(s),
          )
        : undefined;
      if (!roleTitle || !subtask) {
        return {
          status: 'error',
          label: '申请新增协作角色',
          detail: '缺少 roleTitle 或 subtask',
          durationMs: Math.max(1, Date.now() - started),
          outputForModel: '错误：request_role_spawn 必须提供 roleTitle 和 subtask。',
        };
      }
      if (!ctx.onRequestRoleSpawn) {
        return {
          status: 'blocked',
          label: `申请新增角色：${roleTitle}`,
          detail: '当前角色层级不支持继续递归新建子角色',
          durationMs: Math.max(1, Date.now() - started),
          outputForModel: '当前执行深度不允许再次新建子角色，请直接由你自己完成该子任务。',
        };
      }
      return ctx.onRequestRoleSpawn({
        roleTitle,
        subtask,
        reason,
        capability,
        preferredModelId,
        requiredSkills,
      });
    }

    if (call.name === 'inspect_webpage') {
      const entryPath = asString(args.entryPath).trim() || 'index.html';
      const viewportWidth = Math.max(320, Math.min(3840, Math.round(asNumber(args.viewportWidth, 1280))));
      const viewportHeight = Math.max(240, Math.min(2160, Math.round(asNumber(args.viewportHeight, 720))));
      const waitMs = Math.max(200, Math.min(8000, Math.round(asNumber(args.waitMs, 1500))));
      const evalScript = asString(args.evalScript).trim() || undefined;
      const rawScreenshotPath = asString(args.screenshotPath).trim();
      const autoPath = ctx.independentFilesOnly ? `scratch/inspect-${randomUUID()}.png` : 'scratch/.inspect-auto.png';
      const autoCheckPol = !rawScreenshotPath
        ? evaluateFilePolicy(
            autoPath,
            'write',
            absRoot,
            ctx.activeTier,
            ctx.rules,
            ctx.taskApprovedResources,
          )
        : null;
      const screenshotPath =
        rawScreenshotPath ||
        (autoCheckPol?.verdict === 'allow' &&
          (!ctx.independentFilesOnly || canWriteIndependentFile(absRoot, path.resolve(absRoot, autoPath), ctx.touchedFiles))
          ? autoPath : undefined);

      let screenshotAbsPath: string | undefined;
      if (screenshotPath) {
        const pol = evaluateFilePolicy(
          screenshotPath,
          'write',
          absRoot,
          ctx.activeTier,
          ctx.rules,
          ctx.taskApprovedResources,
        );
        if (pol.verdict === 'deny') {
          return {
            status: 'blocked',
            label: `浏览器检查：${entryPath}`,
            detail: pol.matchedRule,
            durationMs: Math.max(1, Date.now() - started),
            outputForModel: `截图路径 ${screenshotPath} 被拒绝（${pol.matchedRule}），请改用工作区内 scratch/ 下的路径。`,
          };
        }
        if (pol.verdict === 'ask') {
          const approved = await ctx.requestPermission({
            commandOrResource: `inspect_webpage ${screenshotPath}`,
            matchedRule: pol.matchedRule,
            expectedSideEffect: `将在 ${path.basename(absRoot)} 中写入页面截图 ${screenshotPath}`,
            approvalKey: `write:${screenshotPath}`,
          });
          if (!approved) {
            return {
              status: 'blocked',
              label: `浏览器检查：${entryPath}`,
              detail: '用户拒绝写入截图',
              durationMs: Math.max(1, Date.now() - started),
              outputForModel: `用户拒绝写入截图 ${screenshotPath}，请改用不截图检查或使用工作区内允许的路径。`,
            };
          }
        }
        screenshotAbsPath = path.resolve(absRoot, screenshotPath);
      }

      const probe = await inspectWorkspaceWebpage({
        workspacePath: absRoot,
        entryPath,
        viewportWidth,
        viewportHeight,
        waitMs,
        evalScript,
        screenshotAbsPath,
        signal: ctx.signal,
      });

      const screenshotNote = probe.screenshotTiming === 'after-eval'
        ? '截图采自 evalScript 执行完成之后。请用 evalResult 核对实际时间与帧号，进度 35% 对应总时长 × 0.35。'
        : probe.screenshotTiming === 'after-eval-error'
          ? '截图采自 evalScript 报错或超时之后，无法确认已定位到目标帧。'
          : probe.screenshotTiming === 'after-load'
            ? '截图采自页面加载等待之后，未指定 evalScript。'
            : probe.mode === 'static-fallback' ? '仅完成静态检查，未运行 evalScript，未截图。' : '未截取画面。';
      const summaryObj = {
        ok: probe.ok,
        mode: probe.mode,
        entryPath: probe.entryPath,
        consoleErrors: probe.consoleErrors,
        pageErrors: probe.pageErrors,
        notFoundPaths: probe.notFoundPaths,
        loadErrors: probe.loadErrors,
        canvasInfo: probe.canvasInfo,
        visualCheck: probe.visualCheck,
        evalResult: probe.evalResult,
        evalError: probe.evalError,
        screenshotSaved: probe.screenshotSaved ? screenshotPath : null,
        screenshotTiming: probe.screenshotTiming ?? null,
        screenshotNote,
      };
      const errorCount =
        probe.consoleErrors.length +
        probe.pageErrors.length +
        probe.notFoundPaths.length +
        probe.loadErrors.length +
        (probe.evalError ? 1 : 0);

      return {
        status: probe.ok ? 'done' : 'error',
        label: `无头浏览器检查：${entryPath}`,
        detail: probe.ok
          ? `${probe.mode} · 0 报错${probe.visualCheck ? ` · 采样色数 ${probe.visualCheck.uniqueColorsSampled}` : ''}`
          : `发现 ${errorCount} 项报错/缺失`,
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: ctx.vault.redact(JSON.stringify(summaryObj, null, 2)),
        screenshotAbsPath: probe.screenshotSaved || undefined,
      };
    }

    if (call.name === 'write_deliverable') {
      const title = asString(args.title).trim();
      const markdown = asString(args.markdown);
      const saveAsFile = asString(args.saveAsFile).trim();
      if (!markdown.trim()) {
        return {
          status: 'error',
          label: '生成产出文档',
          detail: 'markdown 内容为空',
          durationMs: Date.now() - started,
          outputForModel: '错误：write_deliverable 需要非空的 markdown 内容。',
        };
      }
      const formatted = title && !markdown.trimStart().startsWith('#')
        ? `### ${title}\n\n${markdown}`
        : markdown;
      ctx.onDeliverableUpdated?.(formatted, saveAsFile || '产出面板');

      if (saveAsFile) {
        const fileRes = await executeAgentTool(
          {
            id: `${call.id}-file`,
            name: 'write_file',
            arguments: { path: saveAsFile, content: formatted },
          },
          ctx,
        );
        if (fileRes.status !== 'done') return fileRes;
      }

      return {
        status: 'done',
        label: `更新产出文档${saveAsFile ? `：${saveAsFile}` : ''}`,
        detail: `${formatted.split('\n').length} 行 Markdown`,
        durationMs: Math.max(1, Date.now() - started),
        outputForModel: `已更新右侧「产出」面板${saveAsFile ? `并保存到 ${saveAsFile}` : ''}。`,
      };
    }

    return {
      status: 'error',
      label: `未知工具：${call.name}`,
      detail: '未注册该工具名',
      durationMs: Date.now() - started,
      outputForModel: `错误：未知工具 "${call.name}"。可用工具仅限于工具列表中的名称。`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 'error',
      label: `工具异常：${call.name}`,
      detail: ctx.vault.redact(msg).slice(0, 120),
      durationMs: Math.max(1, Date.now() - started),
      outputForModel: `工具 ${call.name} 执行异常：${ctx.vault.redact(msg)}`,
    };
  }
}
