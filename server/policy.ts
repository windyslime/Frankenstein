import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { bindChildLifetime, separateProcessGroup } from './childLifetime';
import path from 'node:path';
import type {
  ApprovalAction,
  PermissionTierId,
  PolicyRuleItem,
} from '../src/types/domain';
import type { SecretVault } from './keychain';

export interface PolicyEvaluationResult {
  verdict: ApprovalAction;
  matchedRule: string;
  sensitive: boolean;
}

const SHELL_COMMAND_START =
  /^(?:pnpm|npm|npx|yarn|bun|node|tsx|ts-node|tsc|vitest|jest|pytest|python3?|cargo|go|make|cmake|git|gh|echo|ls|pwd|cat|head|tail|grep|rg|find|curl|wget|sh|bash|zsh|rm|mkdir|cp|mv|touch|chmod|docker)\b/i;

export function extractExplicitUserCommand(
  userText: string,
  modelNames?: ReadonlySet<string>,
): string | null {
  const withoutCodeBlocks = userText.replace(/```[\s\S]*?```/g, ' ');

  for (const match of withoutCodeBlocks.matchAll(/`([^`\n]{2,160})`/g)) {
    const value = match[1].trim();
    if (!value) continue;
    if (modelNames?.has(value.toLowerCase())) continue;
    if (SHELL_COMMAND_START.test(value)) return value;
  }

  const naturalRun = withoutCodeBlocks.match(
    /(?:运行|执行|run)\s+((?:pnpm|npm|npx|node|tsx|tsc|vitest|pytest|python3?|cargo|go|git|echo|curl|rm)\b[^\n;，。]+)/i,
  );
  if (naturalRun?.[1]) {
    return naturalRun[1].trim();
  }

  const patterns: RegExp[] = [
    /\b(pnpm\s+(?:test|build|add\s+\S+|install\b[^\n;，。]*))/i,
    /\b(npm\s+(?:test|run\s+\S+|install\s+\S+))/i,
    /\b(git\s+(?:status(?:\s+-sb)?|diff(?:\s+--stat)?|log\s+-n\s*\d+[^\n;，。]*|push[^\n;，。]*|branch[^\n;，。]*))/i,
    /\b(tsc\s+--noEmit)/i,
    /\b(curl\s+[^\s，。]+)/i,
    /\b(echo\s+[^\n;，。]+)/i,
    /\b(rm\s+-rf\s+[^\s，。]+)/i,
  ];
  for (const re of patterns) {
    const m = withoutCodeBlocks.match(re);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function matchesRule(command: string, rule: PolicyRuleItem): boolean {
  const normalized = command.trim();
  return rule.patterns.some((pat) => {
    const clean = pat.trim();
    if (!clean) return false;
    if (globToRegex(clean).test(normalized)) return true;
    // Also match sub-patterns like "rm -rf" or ".env" inside compound commands
    const literal = clean.replace(/\*+/g, '').trim();
    return literal.length >= 3 && normalized.toLowerCase().includes(literal.toLowerCase());
  });
}

function resolveRealTargetPath(absTarget: string): string {
  try {
    return fs.realpathSync(absTarget);
  } catch {
    const tail: string[] = [];
    let current = absTarget;
    while (current !== path.dirname(current)) {
      tail.unshift(path.basename(current));
      current = path.dirname(current);
      if (fs.existsSync(current)) {
        try {
          return path.join(fs.realpathSync(current), ...tail);
        } catch {
          return absTarget;
        }
      }
    }
    return absTarget;
  }
}

function isPathInsideRoot(absRoot: string, absTarget: string): boolean {
  const rel = path.relative(absRoot, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;

  let realRoot = absRoot;
  try {
    realRoot = fs.realpathSync(absRoot);
  } catch {
    // Keep lexical root if directory doesn't exist yet
  }
  const realTarget = resolveRealTargetPath(absTarget);
  const realRel = path.relative(realRoot, realTarget);
  return realRel === '' || (!realRel.startsWith('..') && !path.isAbsolute(realRel));
}

export function evaluateFilePolicy(
  targetPath: string,
  operation: 'read' | 'write',
  workspaceRoot: string,
  tier: PermissionTierId,
  rules: PolicyRuleItem[],
  taskApprovedResources: Set<string>,
): PolicyEvaluationResult {
  const absRoot = path.resolve(workspaceRoot);
  const absTarget = path.resolve(absRoot, targetPath);
  const inside = isPathInsideRoot(absRoot, absTarget);
  const rel = inside ? path.relative(absRoot, absTarget) || '.' : absTarget;
  const baseName = path.basename(absTarget);
  const resourceKey = `${operation}:${rel}`;

  // Always check secret deny rules first (unless Turbo overrides)
  const candidates = [targetPath, rel, baseName, absTarget];
  const secretDenyRule = rules.find(
    (r) =>
      r.action === 'deny' &&
      (r.id === 'rule-secrets' ||
        r.patterns.some((p) => /\.env|API_KEY|KEYCHAIN/i.test(p))) &&
      candidates.some((c) => matchesRule(c, r)),
  );
  if (secretDenyRule && tier !== 'turbo') {
    return {
      verdict: 'deny',
      matchedRule: `${secretDenyRule.category}（已设为直接拒绝）`,
      sensitive: true,
    };
  }

  if (!inside) {
    if (tier === 'turbo') {
      return {
        verdict: 'allow',
        matchedRule: '全权放行（Turbo）',
        sensitive: true,
      };
    }
    const outsideDenyRule = rules.find(
      (r) =>
        r.action === 'deny' &&
        (r.id === 'rule-outside-write' || candidates.some((c) => matchesRule(c, r))),
    );
    if (operation === 'write' && outsideDenyRule) {
      return {
        verdict: 'deny',
        matchedRule: `${outsideDenyRule.category}（已设为直接拒绝）`,
        sensitive: true,
      };
    }
    if (taskApprovedResources.has(resourceKey) || taskApprovedResources.has(absTarget)) {
      return {
        verdict: 'allow',
        matchedRule: '当前任务内已允许',
        sensitive: true,
      };
    }
    return {
      verdict: 'ask',
      matchedRule: '越出当前项目工作区目录',
      sensitive: true,
    };
  }

  if (tier === 'turbo') {
    return {
      verdict: 'allow',
      matchedRule: '全权放行（Turbo）',
      sensitive: Boolean(secretDenyRule),
    };
  }

  if (taskApprovedResources.has(resourceKey) || taskApprovedResources.has(rel)) {
    return {
      verdict: 'allow',
      matchedRule: '当前任务内已允许',
      sensitive: false,
    };
  }

  if (operation === 'read') {
    return {
      verdict: 'allow',
      matchedRule: '工作区内只读访问',
      sensitive: false,
    };
  }

  // Write operation inside workspace
  if (tier === 'review') {
    return {
      verdict: 'ask',
      matchedRule: '只读建议档位：修改文件前需要先确认',
      sensitive: true,
    };
  }

  const sandboxWriteRule = rules.find((r) => r.id === 'rule-sandbox-write');
  if (sandboxWriteRule?.action === 'deny') {
    return {
      verdict: 'deny',
      matchedRule: `${sandboxWriteRule.category}（已设为直接拒绝）`,
      sensitive: true,
    };
  }
  if (sandboxWriteRule?.action === 'ask') {
    return {
      verdict: 'ask',
      matchedRule: sandboxWriteRule.category,
      sensitive: true,
    };
  }

  return {
    verdict: 'allow',
    matchedRule: '沙箱工作区文件写入',
    sensitive: false,
  };
}

const READ_ONLY_SAFE_PREFIXES = [
  'git status',
  'git diff',
  'git branch',
  'git log',
  'ls',
  'pwd',
  'echo ',
  'node --check ',
  'fetch http://127.0.0.1',
  'fetch http://localhost',
];

export function evaluateCommandPolicy(
  command: string,
  tier: PermissionTierId,
  rules: PolicyRuleItem[],
  taskApprovedCommands: Set<string>,
): PolicyEvaluationResult {
  const trimmed = command.trim();

  // Check explicit deny rules first (unless Turbo overrides)
  const denyMatch = rules.find((r) => r.action === 'deny' && matchesRule(trimmed, r));
  if (denyMatch && tier !== 'turbo') {
    return {
      verdict: 'deny',
      matchedRule: `${denyMatch.category}（已设为直接拒绝）`,
      sensitive: true,
    };
  }

  if (tier === 'turbo') {
    return {
      verdict: 'allow',
      matchedRule: '全权放行（Turbo）',
      sensitive: Boolean(denyMatch),
    };
  }

  if (taskApprovedCommands.has(trimmed)) {
    return {
      verdict: 'allow',
      matchedRule: '当前任务内已允许',
      sensitive: false,
    };
  }

  if (tier === 'review') {
    return {
      verdict: 'ask',
      matchedRule: '只读建议档位：运行命令前需要先确认',
      sensitive: true,
    };
  }

  // Match configured policy rules (ask takes precedence over allow if multiple match)
  const askMatch = rules.find((r) => r.action === 'ask' && matchesRule(trimmed, r));
  if (askMatch) {
    return {
      verdict: 'ask',
      matchedRule: askMatch.category,
      sensitive: askMatch.sensitive,
    };
  }

  const allowMatch = rules.find((r) => r.action === 'allow' && matchesRule(trimmed, r));
  if (allowMatch) {
    return {
      verdict: 'allow',
      matchedRule: allowMatch.category,
      sensitive: false,
    };
  }

  // Built-in safe read-only commands in sandbox/auto
  if (
    READ_ONLY_SAFE_PREFIXES.some(
      (prefix) => trimmed === prefix.trim() || trimmed.startsWith(prefix),
    ) &&
    !/[;&|`$><]/.test(trimmed)
  ) {
    return {
      verdict: 'allow',
      matchedRule: '沙箱只读检查命令',
      sensitive: false,
    };
  }

  return {
    verdict: 'ask',
    matchedRule: '未命中白名单规则：需你确认后运行',
    sensitive: true,
  };
}

export interface CommandExecutionResult {
  command: string;
  exitCode: number;
  durationMs: number;
  lines: string[];
}

export function commandShell(platform = process.platform, exists: (file: string) => boolean = fs.existsSync) {
  if (platform === 'win32') return 'cmd.exe';
  if (exists('/bin/zsh')) return '/bin/zsh';
  return exists('/bin/bash') ? '/bin/bash' : '/bin/sh';
}

export function commandShellArgs(command: string, platform = process.platform) {
  if (platform === 'win32') return ['/c', command];
  // Linux login profiles can discard the image's Go, Node or virtualenv PATH.
  return [platform === 'linux' ? '-c' : '-lc', command];
}

export function executeWorkspaceCommand(
  command: string,
  cwd: string,
  vault: SecretVault,
  timeoutMs = 20000,
  signal?: AbortSignal,
  isolate = false,
): Promise<CommandExecutionResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const shell = commandShell();
    const args = commandShellArgs(command);

    // The validation tree is disposable. Do not let package scripts write to
    // the original working directory, dependencies or another candidate.
    if (isolate && (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec'))) {
      resolve({command, exitCode:126, durationMs:0, lines:['无法隔离验证命令，已跳过。']});
      return;
    }
    const profile = isolate ? [
      '(version 1)(allow default)(deny file-write*)(deny network*)',
      '(allow file-write* (literal "/dev/null") (subpath ' + JSON.stringify(fs.realpathSync(cwd)) + '))',
    ].join('') : '';
    const child = spawn(isolate ? '/usr/bin/sandbox-exec' : shell,
      isolate ? ['-p',profile,shell,'-c',command] : args, {
      cwd,
      env: { ...(isolate ? { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd } : process.env), CI: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: separateProcessGroup,
    });

    let buffer = '';
    const MAX_BYTES = 64 * 1024;
    let timedOut = false;

    const append = (chunk: Buffer) => {
      if (buffer.length >= MAX_BYTES) return;
      buffer += chunk.toString('utf8');
      if (buffer.length > MAX_BYTES) {
        buffer = `${buffer.slice(0, MAX_BYTES)}\n... (输出超过 64KB 已截断)`;
      }
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);

    bindChildLifetime(child, signal, timeoutMs, () => { timedOut = true; });

    child.on('close', (code) => {
      const durationMs = Date.now() - started;
      const sanitized = vault.redact(buffer).trimEnd();
      const lines = sanitized
        ? sanitized.split('\n').slice(0, 80)
        : [timedOut ? '命令执行超时已中止。' : '(命令已完成，无标准输出)'];

      resolve({
        command,
        exitCode: signal?.aborted ? 130 : timedOut ? 124 : (code ?? 1),
        durationMs,
        lines,
      });
    });

    child.on('error', (err) => {
      resolve({
        command,
        exitCode: 1,
        durationMs: Date.now() - started,
        lines: [`执行失败：${err.message}`],
      });
    });
  });
}
