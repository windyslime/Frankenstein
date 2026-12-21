import { terminalWindow } from './textWindow';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { bindChildLifetime, runtimeLibraries, separateProcessGroup } from './childLifetime';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  ApprovalAction,
  CompetitionMeasurement,
  PermissionTierId,
  PolicyRuleItem,
} from '../src/types/domain';
import type { SecretVault } from './keychain';

export interface PolicyEvaluationResult {
  verdict: ApprovalAction;
  matchedRule: string;
  sensitive: boolean;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*+/g, '*')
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
    if (rule.action === 'allow') return false;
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
    if (taskApprovedResources.has(resourceKey)) {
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

  if (taskApprovedResources.has(resourceKey)) {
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

  if (/[;&|\x60$><\n\r]/.test(trimmed) && !trimmed.startsWith('fetch ')) {
    return { verdict: 'ask', matchedRule: '复合命令须单独确认', sensitive: true };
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
      (prefix) => trimmed === prefix.trim() || trimmed.startsWith(prefix.trim() + ' ') ||
        (prefix.startsWith('fetch ') && trimmed.startsWith(prefix + ':') && /^fetch http:\/\/(localhost|127\.0\.0\.1):\d+(?:\/|$)/.test(trimmed)),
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
  peakRssBytes?:number;
  install?:string;
  command: string;
  exitCode: number;
  durationMs: number;
  lines: string[];
  /** Set at the point where output was actually clipped, never from log text. */
  truncated?: boolean;
  /** Set only by a host-registered verifier, never inferred from the log. */
  measurement?: CompetitionMeasurement;
  reused?: boolean;
}

export interface WorkspaceContainerBinding {
  containerId: string;
  image?: string;
  workdir: string;
  envPrefix?: string;
  rootDir: string;
}

export function resolveWorkspaceContainerBinding(
  cwd: string,
): WorkspaceContainerBinding | null {
  let current = path.resolve(cwd);
  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = path.join(current, '.git', 'frankenstein-container.json');
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
          containerId?: unknown;
          image?: unknown;
          workdir?: unknown;
          envPrefix?: unknown;
        };
        if (typeof parsed.containerId === 'string' && parsed.containerId.trim()) {
          return {
            containerId: parsed.containerId.trim(),
            image: typeof parsed.image === 'string' ? parsed.image.trim() : undefined,
            workdir:
              typeof parsed.workdir === 'string' && parsed.workdir.trim()
                ? parsed.workdir.trim()
                : '/testbed',
            envPrefix:
              typeof parsed.envPrefix === 'string' && parsed.envPrefix.trim()
                ? parsed.envPrefix.trim()
                : undefined,
            rootDir: current,
          };
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export function formatCommandOutputLines(
  sanitized: string,
  timedOut: boolean,
): string[] {
  return commandOutput(sanitized, timedOut).lines;
}

export function commandOutput(sanitized: string, timedOut: boolean) {
  const all = sanitized ? sanitized.split('\n')
    : [timedOut ? '命令执行超时已中止。' : '(命令已完成，无标准输出)'];
  const lines = terminalWindow(all);
  return {lines, ...(lines !== all && {truncated:true})};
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

function verificationProfile(cwd: string) {
  const root = fs.realpathSync(cwd);
  const executable=fs.realpathSync(process.execPath);
  const runtime = path.dirname(path.dirname(executable));
  const readable = [root, '/System', '/usr', '/bin', '/sbin', '/dev', '/private/etc', '/Library/Apple',
    '/Library/Developer', '/Library/Frameworks/Python.framework', '/opt/homebrew', '/private/var/db/timezone'];
  if (runtime.endsWith('/node') || /\/versions\/node\/[^/]+$/.test(runtime)) readable.push(runtime);
  if(process.versions.electron&&process.platform==='darwin')
    readable.push(path.dirname(executable),...runtimeLibraries(executable));
  const deps = path.join(root, 'node_modules');
  if (fs.existsSync(deps)) {
    const actual = fs.realpathSync(deps);
    if (path.basename(actual) === 'node_modules') readable.push(actual);
  }
  return [
    '(version 1)(allow default)(deny file-read-data)(deny file-write*)(deny network*)',
    '(deny signal)(allow signal (target self))(deny appleevent-send)',
    '(allow file-read-data (literal "/") ' + readable.map(p => '(subpath ' + JSON.stringify(p) + ')').join(' ') + ')',
    '(allow file-write* (literal "/dev/null") (subpath ' + JSON.stringify(root) + '))',
  ].join('');
}

export function executeWorkspaceCommand(
  command: string,
  cwd: string,
  vault: SecretVault,
  timeoutMs = 20000,
  signal?: AbortSignal,
  isolate = false,
  onTranscript?: (text:string,truncated:boolean)=>void,
  measureProcess = false,
): Promise<CommandExecutionResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const containerBinding = !isolate ? resolveWorkspaceContainerBinding(cwd) : null;
    const shell = commandShell();
    const args = commandShellArgs(command);

    // The validation tree is disposable. Do not let package scripts write to
    // the original working directory, dependencies or another candidate.
    if (isolate && (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec'))) {
      resolve({command, exitCode:126, durationMs:0, lines:['无法隔离验证命令，已跳过。可配置 FRANKENSTEIN_VERIFY_IMAGE 使用本地 Docker 镜像。']});
      return;
    }
    const profile = isolate ? verificationProfile(cwd) : '';
    // Stack traces refer to the disposable process root. Retain relative
    // filenames for diagnosis without retaining user-specific temp paths.
    const roots=isolate?new Set([fs.realpathSync(cwd),path.resolve(cwd)]):new Set<string>();
    // Finder doesn't source shell profiles. Run approved simple Node argv
    // with the engine runtime and keep the original isolation boundary.
    const directNode=isolate&&/^node(?: +[\p{L}\d_./=-]+)+$/u.test(command);

    let spawnBin: string;
    let spawnArgs: string[];
    if (containerBinding) {
      const relSubdir = path
        .relative(containerBinding.rootDir, path.resolve(cwd))
        .split(path.sep)
        .filter((part) => part && part !== '.')
        .join('/');
      const targetWorkdir = relSubdir
        ? path.posix.join(containerBinding.workdir, relSubdir)
        : containerBinding.workdir;
      const wrappedCmd = containerBinding.envPrefix
        ? `${containerBinding.envPrefix}; ${command}`
        : command;
      spawnBin = 'docker';
      spawnArgs = [
        'exec',
        '-w',
        targetWorkdir,
        containerBinding.containerId,
        '/bin/bash',
        '-c',
        wrappedCmd,
      ];
    } else if (isolate) {
      spawnBin = '/usr/bin/sandbox-exec';
      spawnArgs = directNode?['-p',profile,fs.realpathSync(process.execPath),...command.split(/ +/).slice(1)]:
        ['-p', profile, shell, '-c', command];
    } else {
      spawnBin = shell;
      spawnArgs = args;
    }

    // Resolve project tools exactly as a package script would, but never
    // prepend project bins for system executables or arbitrary shell input.
    const toolPath = isolate && /^(?:vitest run(?: --pool=threads --no-cache)?|tsc --noEmit)(?: [\p{L}\d_./-]+)*$/u.test(command)
      ? [path.join(cwd,'node_modules','.bin'),process.env.PATH].join(path.delimiter)
      : process.env.PATH;
    // The sampler lives outside the candidate's sandbox. Only the OS timing
    // tool can write its output. A line printed by the program is not a metric.
    const record=measureProcess&&isolate&&process.platform==='darwin'?
      fs.mkdtempSync(path.join(os.tmpdir(),'frank-rss-')):undefined;
    if(record){
      spawnArgs=['-l','-o',path.join(record,'stats'),spawnBin,...spawnArgs];
      spawnBin='/usr/bin/time';
    }
    const child = spawn(spawnBin, spawnArgs, {
      cwd,
      // zsh uses TMPPREFIX for here-documents, independently of TMPDIR.
      env: { ...(record?{LC_ALL:'C'}:{}), ...(isolate ? { PATH: toolPath, HOME: fs.realpathSync(cwd), TMPDIR: fs.realpathSync(cwd), TMPPREFIX: path.join(cwd,'.verify-') }
        : process.env), ...(directNode&&process.versions.electron?{ELECTRON_RUN_AS_NODE:'1'}:{}), CI: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: separateProcessGroup,
    });

    const HEAD_MAX = onTranscript ? 960 * 1024 : 32 * 1024;
    const TAIL_MAX = 64 * 1024;
    let headBuf = '';
    let tailBuf = '';
    let overflowed = false;
    let timedOut = false;

    const append = (text: string) => {
      if (!overflowed) {
        headBuf += text;
        if (headBuf.length > HEAD_MAX + TAIL_MAX) {
          overflowed = true;
          tailBuf = headBuf.slice(-TAIL_MAX);
          headBuf = headBuf.slice(0, HEAD_MAX);
        }
      } else {
        tailBuf += text;
        if (tailBuf.length > TAIL_MAX * 2) {
          tailBuf = tailBuf.slice(-TAIL_MAX);
        }
      }
    };

    child.stdout.setEncoding('utf8').on('data', append);
    child.stderr.setEncoding('utf8').on('data', append);

    bindChildLifetime(child, signal, timeoutMs, () => { timedOut = true; });

    child.on('close', (code) => {
      const durationMs = Date.now() - started;
      let peakRssBytes:number|undefined;
      if(record){
        try{
          const stats=fs.readFileSync(path.join(record,'stats'),'utf8');
          const rss=Number(/^\s*(\d+)\s+maximum resident set size\s*$/m.exec(stats)?.[1]);
          if(Number.isSafeInteger(rss)&&rss>0)peakRssBytes=rss;
        }catch{ /* missing host measurement stays unknown */ }
        finally{fs.rmSync(record,{recursive:true,force:true})}
      }
      const combined = overflowed
        ? `${headBuf}\n... (中间输出超过 ${(HEAD_MAX+TAIL_MAX)/1024}KB 已截断，以下为尾部关键输出) ...\n${tailBuf.slice(-TAIL_MAX)}`
        : headBuf;
      let diagnostic=combined;
      if(code!==0)for(const root of roots){
        diagnostic=diagnostic.replaceAll(pathToFileURL(root).href+'/','./').replaceAll(root+path.sep,'./');
      }
      const sanitized = vault.redact(diagnostic).trimEnd();
      const output = commandOutput(sanitized, timedOut);
      if(output.truncated||overflowed)onTranscript?.(sanitized,overflowed);

      resolve({
        command,
        exitCode: signal?.aborted ? 130 : timedOut ? 124 : (code ?? 1),
        ...(peakRssBytes!==undefined&&{peakRssBytes}),
        durationMs,
        ...output,
        ...(overflowed && {truncated:true}),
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
