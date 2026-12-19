import { qualifies } from './evidence';
import { randomUUID } from 'node:crypto';
import type { TaskRecord, TaskState } from '../src/types/domain';
import type { FailureCause, RunBoard, RunState } from '../src/types/runtime';

export const activeStates: readonly RunState[] = ['Understanding', 'Planning', 'Executing', 'Verifying', 'Reviewing', 'Reworking', 'Replanning'];
const end: RunState[] = ['Failed', 'Cancelled'];
const interrupt: RunState[] = ['Paused', 'AwaitingPermission', ...end];
export const transitions: Record<RunState, readonly RunState[]> = {
  Created: ['Understanding', ...end],
  Understanding: ['AwaitingConfirmation', ...interrupt],
  AwaitingConfirmation: ['Planning', ...end],
  Planning: ['Executing', 'Replanning', ...interrupt],
  Executing: ['Verifying', 'Replanning', 'PartiallyCompleted', ...interrupt],
  // Verification belongs to one lane. A rival lane may still start executing
  // after this lane's verification failed (the failure is recorded, not fatal),
  // so re-entering Executing mirrors Reviewing -> Executing.
  Verifying: ['Reviewing', 'Replanning', 'Executing', 'PartiallyCompleted', ...interrupt],
  Reviewing: ['Completed', 'PartiallyCompleted', 'Replanning', 'Executing', ...interrupt],
  Reworking: ['Executing', 'Verifying', 'Replanning', 'PartiallyCompleted', ...interrupt],
  Replanning: ['Reworking', 'Executing', 'PartiallyCompleted', ...interrupt],
  AwaitingPermission: ['Paused', ...activeStates, ...end],
  Paused: ['Recovering', 'AwaitingPermission', ...activeStates, ...end],
  Recovering: ['AwaitingConfirmation', ...activeStates, 'Paused', 'PartiallyCompleted', ...end],
  Completed: [], PartiallyCompleted: [], Failed: [], Cancelled: [],
};

const labels: Record<RunState, TaskState> = {
  Created: '新建', Understanding: '问清需求', AwaitingConfirmation: '问清需求', Planning: '待规划',
  Executing: '执行中', Verifying: '跑测试', Reviewing: '审代码', Reworking: '执行中', Replanning: '待规划',
  AwaitingPermission: '等你拍板', Paused: '等你拍板', Recovering: '待规划', Completed: '已完成',
  PartiallyCompleted: '等你拍板', Failed: '等你拍板', Cancelled: '已停止',
};

export function newBoard(task: TaskRecord, request: string, workspace: string, revision: string): RunBoard {
  const now = new Date().toISOString();
  return {
    runId: randomUUID(), state: 'Created', seq: task.runtime?.seq ?? 0,
    requirementVersion: (task.runtime?.requirementVersion ?? 0) + 1,
    originalRequest: request, workspace, workspaceRevision: revision, startedAt: now, updatedAt: now,
    nodes: [], assignments: {}, errors: [], checkpoints: [], usedMemories: [], sources: [], warnings: [],
    roleRequests: [],
  };
}

export function isTerminal(state: RunState) { return transitions[state].length === 0; }

export function assertCompletion(task: TaskRecord) {
  const board = task.runtime;
  const chosen = task.delivery?.candidates.find(c => c.id === task.delivery?.selected);
  const criteria = board?.requirement?.acceptance;
  if (!board || !task.alignment?.confirmed || !chosen || !criteria ||
      board.publishedRevision !== chosen.workspaceRevision || board.bestCandidateId !== chosen.id ||
      !qualifies(chosen, criteria, board.requirementVersion)) {
    throw new Error('交付缺少与本版需求及产物一致的逐项证据');
  }
}

export function advance(task: TaskRecord, next: RunState) {
  const board = task.runtime;
  if (!board) throw new Error('没有活动运行');
  const from = board.state;
  if (!transitions[from].includes(next)) throw new Error('非法状态转换 ' + from + ' → ' + next);
  if (from === 'Paused' && next !== 'Recovering' && !end.includes(next) && next !== board.resumeState)
    throw new Error('只能回到暂停前的状态');
  if (from === 'AwaitingPermission' && next !== 'Paused' && !end.includes(next) && next !== board.permissionState)
    throw new Error('审批不得跳过执行阶段');
  if (next === 'Planning' && (!board.requirement || !task.alignment?.confirmed ||
      board.requirement.version !== board.requirementVersion)) throw new Error('需求版本尚未确认');
  if (next === 'Completed') assertCompletion(task);
  if (next === 'Paused') board.resumeState = from;
  if (next === 'AwaitingPermission' && from !== 'Paused') board.permissionState = from;
  board.state = next;
  task.state = labels[next];
  task.running = !isTerminal(next) && next !== 'AwaitingConfirmation' && !(next === 'Paused' && board.recovery);
  task.paused = next === 'Paused';
  board.ownerPid = task.running ? process.pid : undefined;
}

const actions: Record<FailureCause, string> = {
  requirement: '重新确认歧义', context: '补齐项目上下文', planning: '重新拆解任务', implementation: '定向修复并复测',
  environment: '核对环境后重试', tool: '补充验证工具', model: '切换可用模型或暂停', conflict: '保留原版本并重新核对',
  permission: '等待权限决定', budget: '等待追加预算',
};
export function failure(message: string) {
  const cause: FailureCause = /费用|预算|budget|token 上限/i.test(message) ? 'budget'
    : /权限|拒绝|拦截|禁止访问/.test(message) ? 'permission'
    : /冲突|工作区已变更|版本不一致/.test(message) ? 'conflict'
    : /上下文|窗口|context[_ ]length|context window/i.test(message) ? 'context'
    : /歧义|需求|未确认/.test(message) ? 'requirement'
    : /计划|规划|依赖图/.test(message) ? 'planning'
    : /找不到命令|command not found|工具缺失|没有可用工具/i.test(message) ? 'tool'
    : /网络|连接|超时|环境|容器|ECONN|timeout|隔离/i.test(message) ? 'environment'
    : /模型|API|响应|服务商|HTTP|请求失败|model[_ ]|未获得有效结果/i.test(message) ? 'model' : 'implementation';
  return { cause, message: message.slice(0, 800), action: actions[cause] };
}

export function closePending(task: TaskRecord, message: string) {
  for (const item of task.stream) {
    if (item.streaming) item.streaming = false;
    if (item.permission?.decision === 'pending') item.permission.decision = 'rejected';
    for (const tool of item.toolCalls ?? []) {
      if (tool.status === 'running') Object.assign(tool, { status: 'blocked', detail: message });
    }
  }
}
