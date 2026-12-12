import { BenchmarkRow, PermissionTierId, PolicyRuleItem } from '../types/domain';

export interface PermissionTierMeta {
  id: PermissionTierId;
  name: string;
  cnLabel: string;
  badgeColor: string;
  summary: string;
  dangerous?: boolean;
}

export const PERMISSION_TIERS: PermissionTierMeta[] = [
  {
    id: 'review',
    name: 'Review',
    cnLabel: '只读建议',
    badgeColor: '#60a5fa',
    summary: '只看代码、给方案，改文件或跑命令前都要先问你',
  },
  {
    id: 'sandbox',
    name: 'Sandbox',
    cnLabel: '沙箱隔离',
    badgeColor: '#34d399',
    summary: '在项目沙箱里直接跑，越出目录或遇到敏感命令再问你',
  },
  {
    id: 'auto',
    name: 'Auto',
    cnLabel: '按规则自动',
    badgeColor: '#f59e0b',
    summary: '命中白名单直接放行，没配过的敏感操作照常弹窗确认',
  },
  {
    id: 'turbo',
    name: 'Turbo',
    cnLabel: '全权放行',
    badgeColor: '#f87171',
    summary: '按当前系统账号权限直接执行，不再逐条弹窗确认',
    dangerous: true,
  },
];

export const INITIAL_POLICY_RULES: PolicyRuleItem[] = [
  {
    id: 'rule-tests',
    category: '运行项目测试和类型检查',
    sensitive: false,
    action: 'allow',
    patterns: ['pnpm test*', 'vitest*', 'cargo test*', 'tsc --noEmit'],
  },
  {
    id: 'rule-sandbox-write',
    category: '写入隔离分支（Worktree）代码',
    sensitive: false,
    action: 'allow',
    patterns: ['wt/**', 'src/**', 'tests/**'],
  },
  {
    id: 'rule-deps',
    category: '安装或升级依赖包',
    sensitive: true,
    action: 'ask',
    patterns: ['pnpm add*', 'npm install*', 'pip install*'],
  },
  {
    id: 'rule-network',
    category: '访问外部网址或下载文件',
    sensitive: true,
    action: 'ask',
    patterns: ['curl *', 'wget *', 'fetch https://*'],
  },
  {
    id: 'rule-outside-write',
    category: '改项目外的文件或批量删除',
    sensitive: true,
    action: 'deny',
    patterns: ['rm -rf *', '~/.ssh/**', '/etc/**'],
  },
  {
    id: 'rule-secrets',
    category: '读取密钥或环境变量文件',
    sensitive: true,
    action: 'deny',
    patterns: ['*API_KEY*', '.env*', 'KEYCHAIN://*'],
  },
  {
    id: 'rule-git-history',
    category: '改 Git 历史或推送到远程',
    sensitive: true,
    action: 'ask',
    patterns: ['git push*', 'git rebase*', 'git reset --hard*'],
  },
  {
    id: 'rule-desktop-cu',
    category: '商鞅模式控制浏览器和本机软件',
    sensitive: true,
    action: 'ask',
    patterns: ['browser:*', 'desktop:Numbers.app', 'desktop:Finder'],
  },
];

export const INITIAL_BENCHMARKS: BenchmarkRow[] = [
  {
    id: 'b-single',
    strategy: '单模型直接做',
    passRatePct: 62.5,
    firstPassPct: 45.0,
    avgReworkRounds: 2.6,
    reviewPrecisionPct: 0,
    reviewRecallPct: 0,
    policyApprovalPct: 71.0,
    avgDurationSec: 54,
    avgCostCny: 0.14,
  },
  {
    id: 'b-dual-exec',
    strategy: '双模型并行写（Worktree 隔离）',
    passRatePct: 75.0,
    firstPassPct: 57.5,
    avgReworkRounds: 1.9,
    reviewPrecisionPct: 68.0,
    reviewRecallPct: 61.5,
    policyApprovalPct: 78.5,
    avgDurationSec: 49,
    avgCostCny: 0.25,
  },
  {
    id: 'b-clean-review',
    strategy: '加上盲审代码审查',
    passRatePct: 85.0,
    firstPassPct: 72.5,
    avgReworkRounds: 1.4,
    reviewPrecisionPct: 86.4,
    reviewRecallPct: 79.2,
    policyApprovalPct: 84.0,
    avgDurationSec: 63,
    avgCostCny: 0.31,
  },
  {
    id: 'b-full-frankenstein',
    strategy: '完整多角色分工（追问 + 监督 + 盲审 + 跑测试）',
    passRatePct: 95.0,
    firstPassPct: 87.5,
    avgReworkRounds: 1.1,
    reviewPrecisionPct: 92.8,
    reviewRecallPct: 90.4,
    policyApprovalPct: 93.2,
    avgDurationSec: 71,
    avgCostCny: 0.42,
  },
];
