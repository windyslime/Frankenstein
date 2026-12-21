import type { ExecutionConstraints, RoutingChoices, VerificationCheck } from '../types/verification';
import { ACTION_SKILL_SHORT_LABELS } from '../data/modelCharacters';

export function describeConstraints(c: ExecutionConstraints) {
  const names = { permitted: '允许', forbidden: '禁止', unknown: '未确认，停用' };
  return [names[c.browser] + '浏览器', c.apiOnly && c.commands === 'permitted' ? '仅允许已列出的本地接口检查，禁止其他命令' : names[c.commands] + '命令', names[c.network] + '联网'].join('、');
}

export function describeRouting(route: RoutingChoices) {
  const modes = { fast:'快速', standard:'标准', cooperate:'协作', compete:'竞争' };
  return [
    route.providerId && '指定服务商　' + route.providerId,
    route.mode && '执行模式　' + modes[route.mode],
    route.requiredSkills?.length && '执行能力　' + route.requiredSkills.map(k => ACTION_SKILL_SHORT_LABELS[k]).join('、'),
    route.highRisk && '需要独立复核计划',
    route.continuation && '继续核对上次未解决的问题',
    route.excludedExecutorIds?.length && '排除执行模型　' + [...route.excludedExecutorIds].sort().join('、'),
    ...(route.assignments ?? []).map(a => (a.scope === 'global' ? '更改全局分工' : '本任务分工') + '　' + a.slotId + ' → ' + a.modelId),
  ].filter((line): line is string => typeof line === 'string' && !!line);
}

export function describeTarget(c: VerificationCheck): string {
  const group = c.anyOf ? '任选组 ' + c.anyOf + ' · ' : '';
  const visual = 'visualReview' in c && c.visualReview ? ' · 需看图复核' : '';
  const parts = (...items: unknown[]) => group + items.filter(Boolean).join(' · ') + visual;
  const limit = (ms?: number, cmp?: string) => ms !== undefined && (cmp === 'lt' ? '< ' : '≤ ') + ms + ' ms';
  switch (c.kind) {
    case 'diff': return parts(({ create:'新建', modify:'修改', change:'变更' })[c.operation ?? 'change'] + ' ' + c.target);
    case 'workflow': return parts('全程不执行命令');
    case 'document': return parts('核对交付文档');
    case 'history': return parts(c.repair ? '核对同一命令先失败再修复的记录' : '核对历次验证记录');
    case 'command': return parts(c.command, '预期退出码 ' + (c.exitCode ?? 0));
    case 'browser': case 'replay':
      return parts(c.kind === 'replay' ? '回放并截图' : '截图', c.entry || '入口待确认',
        c.entrySource === 'unique' && '自动选取唯一入口', c.width && c.width + ' × ' + c.height,
        c.selector && '可见元素 ' + c.selector);
    case 'assertion': {
      const p = c.probe;
      switch (p.kind) {
        case 'json': return parts('解析 JSON', p.file);
        case 'data': return parts(p.file, p.pointer + ' = ' + JSON.stringify(p.expected));
        case 'spatial': return parts(p.file, p.left, ({above:'位于上方',contains:'包含',separated:'分离'})[p.relation], p.right);
        case 'api': return parts(p.file, p.method + ' ' + p.url, p.body && '请求体 ' + p.body, '状态码 ' + p.status,
          p.pointer !== undefined && p.pointer + ' = ' + JSON.stringify(p.expected), limit(p.maxMs,p.comparison));
        case 'fullstack': return parts('保存并重开',p.file,p.width+' × '+p.height,p.handler,
          'POST '+p.url+' → '+p.status,'GET '+p.url+' → 200',p.pointer+' = '+JSON.stringify(p.value),
          '从 '+p.input+' 输入并点击 '+p.click,p.target+' 由 '+p.beforeText+' 变为 '+p.text,'核对错误响应反例');
        case 'performance': return parts(p.file,p.command,limit(p.maxMs,p.comparison),
          p.samples!==undefined&&('预热 '+p.warmups+' 次，采样 '+p.samples+' 次，取 '+p.statistic),
          p.maxRssMiB!==undefined&&('峰值 RSS ≤ '+p.maxRssMiB+' MiB'),
          p.expectedOutput!==undefined&&('预期输出 '+JSON.stringify(p.expectedOutput)));
        case 'desktop': case 'interaction': case 'viewport':
          return parts(({desktop:'桌面交互',interaction:'页面交互',viewport:'视口'})[p.kind],
            p.file, p.width + ' × ' + p.height, '目标 ' + p.target,
            p.beforeText !== undefined && '初始 ' + JSON.stringify(p.beforeText),p.click && '点击 ' + p.click,
            p.input && '在 ' + p.input + ' 输入 ' + JSON.stringify(p.value),
            p.text !== undefined && '预期 ' + JSON.stringify(p.text),
            p.repeatText !== undefined && '再次操作 ' + JSON.stringify(p.repeatText),
            p.separateFrom && '不重叠 ' + p.separateFrom);
      }
    }
  }
}

export const describeCheck = (check: VerificationCheck) => check.id + '　' + describeTarget(check);
