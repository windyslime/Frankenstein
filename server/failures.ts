import type { FailureCause } from '../src/types/runtime';

const actions: Record<FailureCause, string> = {
  requirement: '重新确认歧义', context: '补齐项目上下文', planning: '重新拆解任务', implementation: '定向修复并复测',
  environment: '核对环境后重试', tool: '补充验证工具', model: '核对模型配置', conflict: '保留原版本并重新核对',
  permission: '等待权限决定', budget: '等待追加预算', unknown: '核对原始诊断后再决定',
};

// The producer owns the classification. Display text may be redacted,
// translated or replaced without changing control flow.
export class RunFailure extends Error {
  constructor(readonly cause: FailureCause, message: string, readonly retryable = false) {
    super(message);
    this.name = 'RunFailure';
  }
}

/** No request was accepted. Preserve completed sibling operations for
 * explicit recovery rather than spinning through execution or repair. */
export class ProviderUnavailable extends RunFailure {
  constructor(message:string){ super('environment',message,true); }
}

export function failure(error: unknown, display?: string) {
  const cause = error instanceof RunFailure ? error.cause : 'unknown';
  const retryable = error instanceof RunFailure && error.retryable;
  const message = display ?? (error instanceof Error ? error.message : String(error));
  return { cause, retryable, message: message.slice(0,800), action: actions[cause] };
}

export function modelFailure(result: { failureCause?: FailureCause; retryable?: boolean }, message: string) {
  return new RunFailure(result.failureCause ?? 'unknown', message, result.retryable === true);
}

// Infrastructure outcomes are not counterexamples to the candidate's behavior.
// Reuse this interpretation in probes, process checks and learning.
export function commandBlocker(exitCode: number | undefined, denied = false) {
  if (denied || exitCode === 126) return 'permission' as const;
  if (exitCode === undefined || exitCode < 0 || [124, 127, 130].includes(exitCode)) return 'environment' as const;
  return undefined;
}
