import { ChevronDown, Pause, Play, RotateCcw, Undo2 } from 'lucide-react';
import { coordinatorForTask, useAppStore, useAvailableModels } from '../../store/useAppStore';
import type { TaskRecord, TaskState } from '../../types/domain';
import { ShangyangTakeoverBar } from './ShangyangTakeoverBar';

const PIPELINE_STATES: TaskState[] = [
  '新建', '问清需求', '待规划', '审方案', '执行中', '审代码', '跑测试', '等你拍板', '已完成',
];
const actions = { pause: '暂停', resume: '继续', abort: '停止' };

export function TaskStateStepper({ task }: { task: TaskRecord }) {
  const controlTask = useAppStore(s => s.controlTask);
  const control = useAppStore(s => s.taskControls[task.id]);
  const pending = control && !control.error;
  const pauseTitle = task.paused ? '继续任务' : '暂停任务';
  const setTaskState = useAppStore((s) => s.setTaskState);
  const rerunLastTurn = useAppStore((s) => s.rerunLastTurn);
  const connected = useAppStore((s) => s.backendConnected);
  const send = useAppStore((s) => s.sends[task.id]);
  const models = useAvailableModels();
  const coordinatorModelId = useAppStore((s) => coordinatorForTask(s, task));
  const hasPrompt = task.stream.some(item => item.seq >= (task.projectStartSeq ?? 0) && item.kind === 'user' && item.content?.trim());
  const canSend =
    connected &&
    !task.running &&
    !send?.pending &&
    Boolean(coordinatorModelId) &&
    models.some((m) => m.id === coordinatorModelId);

  return (
    <div className="task-controlbar">
      <div className="task-controls">
        <label className="toolbar-select">
          <span className="task-state-dot" data-running={task.running && !task.paused} aria-hidden="true" />
          <select
            aria-label="任务进度"
            className="select-clean"
            disabled={task.running || !!task.runtime}
            value={task.paused ? '已暂停' : task.state}
            onChange={(event) => setTaskState(task.id, event.target.value as TaskState)}
          >
            {PIPELINE_STATES.map((state) => <option key={state} value={state}>{state}</option>)}
            {task.paused && <option disabled>已暂停</option>}
            {task.state === '已停止' && <option disabled>已停止</option>}
          </select>
          <ChevronDown size={13} aria-hidden="true" />
        </label>
        {task.mode === 'shangyang' ? <ShangyangTakeoverBar task={task} /> :
        <button type="button" className="chrome-button icon-button" aria-label={pauseTitle} title={pauseTitle}
          disabled={!task.running || pending} onClick={() => void controlTask(task.id, task.paused ? 'resume' : 'pause')}>
          {task.paused ? <Play size={14} /> : <Pause size={14} />}
        </button>}
        <button type="button" disabled={task.running || !!task.runtime} className="chrome-button icon-button" aria-label="退回待规划" title="退回待规划" onClick={() => setTaskState(task.id, '待规划')}>
          <Undo2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="chrome-button icon-button"
          aria-label="重新执行"
          disabled={!canSend || task.running || !hasPrompt || !!task.runtime?.recovery || task.runtime?.state === 'AwaitingConfirmation'}
          title="重新执行"
          onClick={() => rerunLastTurn(task.id)}
        >
          <RotateCcw size={14} aria-hidden="true" />
        </button>
      </div>
      {pending && <span className="text-xs" role="status">
        {actions[control.action]}请求中…{control.action === 'pause' && '正在等待当前操作结束'}
      </span>}
      {control?.error && <div role="alert" className="text-xs text-[var(--tone-danger-text)]">
        {actions[control.action]}失败，{control.error}
        <button type="button" className="chrome-button" onClick={() => void controlTask(task.id, control.action)}>
          重试{actions[control.action]}
        </button>
      </div>}
    </div>
  );
}
