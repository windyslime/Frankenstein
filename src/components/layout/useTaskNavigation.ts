import { useEffect, useState } from 'react';
import { useAppStore } from '../../store/useAppStore';
import type { TaskRecord, WorkMode } from '../../types/domain';

export const modeNames: Record<WorkMode, string> = {
  frankenstein: '弗兰肯斯坦',
  shangyang: '商鞅',
};

// Only an explicit selection announces a switch. Startup and background
// events can restore a selection without interrupting the reader.
export function useTaskNavigation() {
  const mode = useAppStore(s => s.mode);
  const select = useAppStore(s => s.setActiveTaskId);
  const setMode = useAppStore(s => s.setMode);
  const [switchedTo, setSwitchedTo] = useState<WorkMode>();

  useEffect(() => {
    if (!switchedTo) return;
    if (switchedTo !== mode) {
      setSwitchedTo(undefined);
      return;
    }
    const timer = window.setTimeout(() => setSwitchedTo(undefined), 3000);
    return () => window.clearTimeout(timer);
  }, [mode, switchedTo]);

  function openTask(task: TaskRecord) {
    setSwitchedTo(task.mode === mode ? undefined : task.mode);
    if (task.archived) setMode(task.mode); // Replay never unarchives a task.
    else select(task.id);
  }

  return {
    openTask,
    notice: switchedTo === mode ? `此任务属于${modeNames[mode]}模式，已自动切换` : '',
  };
}
