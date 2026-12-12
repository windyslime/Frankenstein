import { ChevronDown, Pause, Play, RotateCcw, Undo2 } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import type { TaskRecord, TaskState } from '../../types/domain';

const PIPELINE_STATES: TaskState[] = [
  '新建', '问清需求', '待规划', '审方案', '执行中', '审代码', '跑测试', '等你拍板', '已完成',
];

export function TaskStateStepper({ task }: { task: TaskRecord }) {
  const toggleTaskPause = useAppStore((s) => s.toggleTaskPause);
  const setTaskState = useAppStore((s) => s.setTaskState);
  const rerunLastTurn = useAppStore((s) => s.rerunLastTurn);

  return (
    <div className="task-controlbar">
      <div className="task-controls">
        <label className="toolbar-select">
          <span className="task-state-dot" data-running={task.running} aria-hidden="true" />
          <select
            aria-label="任务进度"
            className="select-clean"
            value={task.state}
            onChange={(event) => setTaskState(task.id, event.target.value as TaskState)}
          >
            {PIPELINE_STATES.map((state) => <option key={state} value={state}>{state}</option>)}
          </select>
          <ChevronDown size={13} aria-hidden="true" />
        </label>
        <button type="button" className="chrome-button icon-button" aria-label={task.paused ? '继续任务' : '暂停任务'} title={task.paused ? '继续任务' : '暂停任务'} onClick={() => toggleTaskPause(task.id)}>
          {task.paused ? <Play size={14} /> : <Pause size={14} />}
        </button>
        <button type="button" className="chrome-button icon-button" aria-label="退回待规划" title="退回待规划" onClick={() => setTaskState(task.id, '待规划')}>
          <Undo2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="chrome-button icon-button"
          aria-label="重新执行"
          title="重新执行"
          onClick={() => {
            if (!task.running && task.stream.some((s) => s.kind === 'user')) {
              rerunLastTurn(task.id);
            } else {
              setTaskState(task.id, '执行中');
            }
          }}
        >
          <RotateCcw size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
