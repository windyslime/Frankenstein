import type { RoleRequestAudit } from '../../types/runtime';

const isolationLabels: Record<RoleRequestAudit['isolation'], string> = {
  blind: '盲审隔离',
  history: '过程验收',
  regression: '旧缺陷复查',
  shared: '一般请求',
};

const stateLabels: Record<RoleRequestAudit['state'], string> = {
  requested: '请求中',
  returned: '已返回',
  failed: '失败',
  unknown: '待核对',
};

export function isolationLabel(isolation: RoleRequestAudit['isolation']) {
  return isolationLabels[isolation];
}

export function operationLabel(operation: string) {
  if (operation.startsWith('blind/')) return '独立盲审';
  if (operation.startsWith('history/')) return '过程验收';
  if (operation.startsWith('regression/')) return '旧缺陷复查';
  if (/^plan\//.test(operation)) return '主控规划 · 第 ' + (Number(operation.split('/')[1]) + 1) + ' 步';
  if (/^execute\//.test(operation)) return '候选执行';
  if (/^replan\//.test(operation)) return '主控重排';
  if (operation === 'review-plan') return '决策复核';
  if (operation === 'review-after-failure') return '失败后决策复核';
  if (operation === 'plan-correction') return '修订分工';
  if (operation === 'review-correction') return '修订复核';
  if (operation === '独立设计验证') return '验证计划';
  if (operation === '提取需求') return '需求提取';
  if (operation === '独立核对') return '需求独立核对';
  if (operation === '全新盲审') return '独立盲审';
  if (operation === '决策复核') return '决策复核';
  return operation;
}

export function sourceLabel(source: string) {
  if (source === 'request' || source === 'request/current') return '当前需求';
  if (source === 'conversation/foundational') return '会话背景';
  if (source.startsWith('requirement/')) return '冻结需求 v' + source.slice('requirement/'.length);
  if (source.startsWith('acceptance-history/')) return '过程验收清单 v' + source.slice('acceptance-history/'.length);
  if (source.startsWith('acceptance/')) return '验收清单 v' + source.slice('acceptance/'.length);
  if (source.startsWith('evidence/')) return '证据 ' + source.slice('evidence/'.length);
  if (source.startsWith('screenshots/')) return '截图 ×' + source.slice('screenshots/'.length);
  if (source === 'old-defects') return '旧缺陷';
  if (source === 'history/prior-evidence') return '历史验证记录';
  if (source.startsWith('history/')) return '历史过程';
  if (source.startsWith('memory/')) return '记忆 ' + source.slice('memory/'.length).slice(0, 18);
  if (source.startsWith('file/')) return '文件索引 ' + source.slice('file/'.length);
  if (source.startsWith('decision/')) return '确认决策';
  if (source.startsWith('tool/')) {
    const [, name, path] = source.split('/');
    return '工具回执 ' + name + (path && path !== '.' ? ' ' + path : '');
  }
  if (source === 'plan/execution') return '主控计划';
  if (source === 'nodes') return '任务图';
  if (source.startsWith('node/')) return '节点接口 ' + source.slice('node/'.length);
  if (source === 'assignments') return '角色分工';
  if (source === 'budget') return '费用预算';
  if (source === 'permissions') return '权限档位';
  if (source === 'feedback') return '失败反馈';
  if (source === 'prior-failures') return '先前失败';
  if (source === 'review/issues') return '复核问题';
  if (source === 'artifact' || source === 'verification') return '当前版证据';
  return source;
}

export function RoleRequestTrace({ requests, usedTokens }: {
  requests: RoleRequestAudit[];
  usedTokens: number;
}) {
  const latest = requests.at(-1);
  return (
    <div
      className="mt-2.5 rounded-md border border-[var(--border-hairline)] bg-[var(--bg-panel)] px-2.5 py-1.5"
      aria-label="实际请求记录"
    >
      <div className="flex items-center justify-between gap-2 text-[10.5px]">
        <span className="font-medium text-[var(--text-secondary)]">实际请求记录 · {requests.length} 次</span>
        <span className="font-mono-num text-[var(--text-muted)]">
          本轮 {usedTokens.toLocaleString('en-US')} Token
        </span>
      </div>
      {!latest ? (
        <p className="mt-1 text-[10.5px] text-[var(--text-muted)]">本次运行尚未发出模型请求。</p>
      ) : (
        <details className="mt-1.5">
          <summary className="cursor-pointer text-[10.5px] text-[var(--text-muted)]">
            最新：{operationLabel(latest.operation)} · {isolationLabels[latest.isolation]} · {latest.modelName}
          </summary>
          <div className="mt-1.5 space-y-1.5">
            {requests.slice().reverse().map((request) => (
              <div
                key={request.id}
                data-testid="role-request"
                className="rounded border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] leading-relaxed"
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-medium text-[var(--text-primary)]">{operationLabel(request.operation)}</span>
                  <span className="font-mono-num text-[var(--text-muted)]">
                    {request.modelName} · {stateLabels[request.state]}
                    {request.attempts > 1 ? ` · 尝试 ${request.attempts} 次` : ''}
                  </span>
                </div>
                <div className="text-[var(--text-muted)]">
                  {isolationLabels[request.isolation]}
                  {request.candidateId ? ' · 候选 ' + request.candidateId.slice(0, 8) : ''}
                </div>
                {request.isolation === 'blind' && (
                  <div className="text-[var(--text-muted)]">
                    盲审投影：仅当前需求、验收项与本版证据，不含作者、历史审查、其他候选或执行者推理。
                  </div>
                )}
                <div>
                  <span className="text-[var(--text-muted)]">资料　</span>
                  {request.sources.length ? request.sources.map((source) => (
                    <span
                      key={source}
                      data-source={source}
                      title={source}
                      className="mr-1 inline-block rounded bg-[var(--bg-elevated)] px-1 py-0.5 text-[var(--text-secondary)]"
                    >
                      {sourceLabel(source)}
                    </span>
                  )) : <span className="text-[var(--text-muted)]">无</span>}
                </div>
                <div>
                  <span className="text-[var(--text-muted)]">工具　</span>
                  {request.tools.length ? request.tools.join('、') : <span className="text-[var(--text-muted)]">未提供</span>}
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}
