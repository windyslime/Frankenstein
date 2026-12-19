import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { BookOpenText, Check, CodeXml, Ellipsis, Search, X } from 'lucide-react';
import { modeNames } from '../../components/layout/useTaskNavigation';
import { useAppStore } from '../../store/useAppStore';
import type { TaskHistoryEdit, TaskRecord } from '../../types/domain';

export const initialHistoryFilter = { query: '', archived: false };
type HistoryFilter = typeof initialHistoryFilter;

interface SessionHistoryProps {
  tasks: TaskRecord[];
  activeId?: string;
  onOpen: (task: TaskRecord) => void;
  filter: HistoryFilter;
  onFilter: (filter: HistoryFilter) => void;
}

export function SessionHistory({ tasks, activeId, filter, onFilter, onOpen }: SessionHistoryProps) {
  const [openMenuTaskId, setOpenMenuTaskId] = useState<string | null>(null);
  const openItemRef = useRef<HTMLDivElement | null>(null);
  const query = filter.query.trim().toLowerCase();
  const visible = tasks.filter(task => Boolean(task.archived) === filter.archived &&
    (!query || [task.title, task.workspaceLabel, task.workspacePath, modeNames[task.mode]].some(value => value?.toLowerCase().includes(query))));

  useEffect(() => {
    if (!openMenuTaskId) return;
    const onMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Node && openItemRef.current?.contains(event.target)) return;
      setOpenMenuTaskId(null);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [openMenuTaskId]);

  return (
    <section className="session-history" aria-label="会话记录">
      <label className="history-search">
        <Search size={13} aria-hidden="true" />
        <input type="search" aria-label="按标题或项目筛选" placeholder="搜索会话、项目或模式" value={filter.query}
          onChange={event => onFilter({ ...filter, query: event.target.value })} />
      </label>
      <div className="history-tabs" role="group" aria-label="归档状态">
        {[false, true].map(archived => (
          <button type="button" key={String(archived)} aria-pressed={filter.archived === archived}
            onClick={() => onFilter({ ...filter, archived })}>
            {archived ? '已归档' : '未归档'}
          </button>
        ))}
      </div>
      <div className="history-results">
        {visible.map(task => (
          <HistoryRow
            key={task.id}
            task={task}
            active={task.id === activeId}
            open={openMenuTaskId === task.id}
            rowRef={openMenuTaskId === task.id ? openItemRef : undefined}
            onOpenMenu={() => setOpenMenuTaskId(task.id)}
            onCloseMenu={() => setOpenMenuTaskId(curr => curr === task.id ? null : curr)}
            onOpen={onOpen}
          />
        ))}
        {!visible.length && <p role="status">{query ? '没有匹配的会话' : filter.archived ? '暂无已归档会话' : '暂无未归档会话'}</p>}
      </div>
    </section>
  );
}

function HistoryRow({
  task,
  active,
  open,
  rowRef,
  onOpenMenu,
  onCloseMenu,
  onOpen,
}: {
  task: TaskRecord;
  active: boolean;
  open: boolean;
  rowRef?: RefObject<HTMLDivElement | null>;
  onOpenMenu: () => void;
  onCloseMenu: () => void;
  onOpen: (task: TaskRecord) => void;
}) {
  const edit = useAppStore(s => s.editTaskHistory);
  const [title, setTitle] = useState<string>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [error, setError] = useState<string>();
  const labelId = useId();
  const disabled = saving || task.running;
  const ModeIcon = task.mode === 'shangyang' ? BookOpenText : CodeXml;

  function close() {
    setTitle(undefined);
    setError(undefined);
    onCloseMenu();
  }

  async function save(change: TaskHistoryEdit) {
    if (disabled || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const message = await edit(task.id, change);
      if (message) setError(message);
      else close();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const label = (
    <>
      <span className="session-row-title" title={task.title}>{task.title}</span>
      <span className="session-row-meta">
        <span className="session-mode" data-mode={task.mode}>
          <ModeIcon size={13} aria-hidden="true" />{modeNames[task.mode]}
        </span>
        <span className="session-project" title={task.workspacePath || task.workspaceLabel}>{task.workspaceLabel}</span>
        <span className="session-row-state" data-running={task.running && !task.paused}>
          {task.paused ? '已暂停' : task.state}
        </span>
      </span>
    </>
  );

  return (
    <div ref={rowRef} className="history-item" data-active={active} onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (event.key === 'Escape' && (open || title !== undefined) && !saving) {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        close();
      }
    }}>
      {title !== undefined ? (
        <form className="sidebar-form history-rename" onSubmit={event => {
          event.preventDefault();
          void save({ title });
        }}>
          <input autoFocus required aria-label="修改会话标题" disabled={disabled} value={title}
            onChange={event => setTitle(event.target.value)} />
          <button type="submit" disabled={disabled || !title.trim()} title="保存" aria-label="保存"><Check size={14} /></button>
          <button type="button" disabled={saving} onClick={close} title="取消" aria-label="取消"><X size={14} /></button>
        </form>
      ) : task.archived ? (
        <>
          <div id={labelId} className="session-row">{label}</div>
          <button type="button" className="history-action" aria-describedby={labelId}
            disabled={disabled} onClick={() => void save({ archived: false })}>恢复</button>
        </>
      ) : (
        <>
          <button id={labelId} type="button" className="session-row" aria-pressed={active}
            title={`${task.title} · ${modeNames[task.mode]}模式`}
            onClick={() => onOpen(task)}>{label}</button>
          <button type="button" className="history-action" aria-label="管理会话" aria-describedby={labelId}
            title={task.running ? '任务结束后可改名或归档' : '管理会话'} aria-expanded={open}
            disabled={disabled} onClick={() => open ? close() : onOpenMenu()}>
            <Ellipsis size={16} aria-hidden="true" />
          </button>
          {open && <div className="history-actions">
            <button type="button" disabled={disabled} onClick={() => { setTitle(task.title); setError(undefined); }}>改名</button>
            <button type="button" disabled={disabled} onClick={() => void save({ archived: true })}>归档</button>
          </div>}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
