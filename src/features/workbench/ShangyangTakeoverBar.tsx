import { Pause, Play } from 'lucide-react';
import { useAppStore } from '../../store/useAppStore';
import type { TaskRecord } from '../../types/domain';

export function ShangyangTakeoverBar({ task }: { task: TaskRecord }) {
  const control = useAppStore(s => s.taskControls[task.id]);
  const controlTask = useAppStore(s => s.controlTask);
  const Icon = task.paused ? Play : Pause;

  return (
    <button
      type="button"
      title={task.paused ? '继续任务' : '暂停会等待当前操作结束，看到已暂停后再接管电脑'}
      aria-label={task.paused ? '继续任务' : '暂停'}
      disabled={!task.running || Boolean(control && !control.error)}
      onClick={() => void controlTask(task.id, task.paused ? 'resume' : 'pause')}
      className="chrome-button"
    >
      <Icon size={14} aria-hidden="true" />
      {task.paused ? '继续' : '暂停'}
    </button>
  );
}
