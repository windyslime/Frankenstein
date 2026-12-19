import { PermissionTierId, PolicyRuleItem } from '../types/domain';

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

export function isPermissionTier(value: unknown): value is PermissionTierId {
  return PERMISSION_TIERS.some(tier => tier.id === value);
}
