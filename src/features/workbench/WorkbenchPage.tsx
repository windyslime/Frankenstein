import { FolderGit2, PanelRight, Plus, SlidersHorizontal } from 'lucide-react';
import { ActivityRail } from '../../components/layout/ActivityRail';
import { useEffect, useRef, useState } from 'react';
import { modeNames, useTaskNavigation } from '../../components/layout/useTaskNavigation';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import { type SessionReservation, coordinatorForTask, findActiveTask, useAppStore, useAvailableModels } from '../../store/useAppStore';
import { ComposerBar } from './ComposerBar';
import { ConversationStream } from './ConversationStream';
import { RightInspectorPane } from './RightInspectorPane';
import { initialHistoryFilter, SessionHistory } from './SessionHistory';
import { TaskStateStepper } from './TaskStateStepper';

export function WorkbenchPage() {
  const mode = useAppStore((s) => s.mode);
  const tasks = useAppStore(s => s.tasks);
  const activeTaskId = useAppStore((s) => s.activeTaskId);
  const { openTask, notice } = useTaskNavigation();
  const [historyFilter, setHistoryFilter] = useState(initialHistoryFilter);
  const createNewTask = useAppStore((s) => s.createNewTask);
  const rigSlots = useAppStore((s) => s.rigSlots);
  const models = useAvailableModels();
  const setActiveNav = useAppStore((s) => s.setActiveNav);
  const setInspectorTab = useAppStore((s) => s.setInspectorTab);
  const activeWorkspacePath = useAppStore((s) => s.activeWorkspacePath);
  const switchWorkspacePath = useAppStore((s) => s.switchWorkspacePath);
  const createAndSwitchWorkspace = useAppStore((s) => s.createAndSwitchWorkspace);
  const syncError = useAppStore((s) => s.syncError);
  const reconnecting = useAppStore((s) => s.backendReconnecting);
  const clearSyncError = useAppStore((s) => s.clearSyncError);
  const resolvedHeadModelId = useAppStore((s) => {
    const t = findActiveTask(s.tasks, s.activeTaskId, s.mode);
    return t ? coordinatorForTask(s, t) : s.rigSlots.head.modelId;
  });

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [createIsolatedDir, setCreateIsolatedDir] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [reservation, setReservation] = useState<SessionReservation>();
  const [editingWs, setEditingWs] = useState(false);
  const [wsInput, setWsInput] = useState('');
  const [wsError, setWsError] = useState<string | null>(null);
  const [wsSubmitting, setWsSubmitting] = useState(false);
  const wsRequestIdRef = useRef(0);
  const wsSubmittingRef = useRef(false);
  const createSeqRef = useRef(0);

  const activeTask = findActiveTask(tasks, activeTaskId, mode);
  const hasModeTasks = tasks.some(t => t.mode === mode);
  const confirmedHeadModelId = activeTask
    ? (activeTask.coordinatorModelId || rigSlots.head.modelId)
    : rigSlots.head.modelId;

  const closeCreateForm = () => {
    createSeqRef.current += 1;
    setCreating(false);
    setSubmitting(false);
    setNewTitle('');
    setCreateIsolatedDir(false);
    setReservation(undefined);
    setCreateError(null);
  };

  // Keep the shared list mounted so keyboard focus, scroll and search survive.
  useEffect(() => {
    closeCreateForm();
  }, [mode]);

  useEffect(() => {
    wsRequestIdRef.current += 1;
    wsSubmittingRef.current = false;
    setEditingWs(false);
    setWsInput('');
    setWsError(null);
    setWsSubmitting(false);
  }, [activeTaskId, mode]);

  useEffect(() => {
    if (!inspectorOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (window.innerWidth > 1100) return;
      if (document.querySelector('[role="alertdialog"], [role="dialog"]')) return;
      setInspectorOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [inspectorOpen]);

  const workspaceLabel = activeTask?.workspaceLabel || activeWorkspacePath.split('/').filter(Boolean).at(-1) || '选择工作区';

  const isWsStale = (reqId: number, startTaskId: string, startMode: typeof mode) =>
    wsRequestIdRef.current !== reqId ||
    useAppStore.getState().activeTaskId !== startTaskId ||
    useAppStore.getState().mode !== startMode;

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reconnecting || submitting || !newTitle.trim()) return;
    const seq = ++createSeqRef.current;
    const startMode = mode;
    setSubmitting(true);
    const result = await createNewTask(newTitle, createIsolatedDir, reservation);
    if (createSeqRef.current !== seq || useAppStore.getState().mode !== startMode) return;
    setSubmitting(false);
    if (!result.ok) {
      setCreateError(result.error);
      setReservation(result.retry);
      return;
    }
    setCreateError(null);
    setReservation(undefined);
    setHistoryFilter(initialHistoryFilter);
    setNewTitle('');
    setCreateIsolatedDir(false);
    setCreating(false);
  };

  const handlePickWorkspace = async () => {
    if (activeTask?.running || wsSubmittingRef.current) return;
    if (window.frankensteinDesktop?.pickDirectory) {
      const reqId = ++wsRequestIdRef.current;
      const startTaskId = activeTaskId;
      const startMode = mode;
      wsSubmittingRef.current = true;
      setWsSubmitting(true);
      try {
        const picked = await window.frankensteinDesktop.pickDirectory();
        if (isWsStale(reqId, startTaskId, startMode)) return;
        if (picked) {
          setWsError(null);
          const res = await switchWorkspacePath(picked);
          if (isWsStale(reqId, startTaskId, startMode)) return;
          if (!res.ok) setWsError(res.error ?? '目录不可用');
        }
      } catch (err) {
        if (isWsStale(reqId, startTaskId, startMode)) return;
        setWsError(err instanceof Error ? err.message : '选择目录失败');
      } finally {
        if (wsRequestIdRef.current === reqId) {
          wsSubmittingRef.current = false;
          setWsSubmitting(false);
        }
      }
      return;
    }
    setWsInput(activeTask?.workspacePath || activeWorkspacePath || '');
    setWsError(null);
    setEditingWs((v) => !v);
  };

  const handleSubmitWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (activeTask?.running || wsSubmittingRef.current || !wsInput.trim()) return;
    const reqId = ++wsRequestIdRef.current;
    const startTaskId = activeTaskId;
    const startMode = mode;
    wsSubmittingRef.current = true;
    setWsSubmitting(true);
    try {
      const res = await switchWorkspacePath(wsInput.trim());
      if (isWsStale(reqId, startTaskId, startMode)) return;
      if (res.ok) {
        setEditingWs(false);
        setWsError(null);
      } else {
        setWsError(res.error ?? '目录不可用');
      }
    } catch (err) {
      if (isWsStale(reqId, startTaskId, startMode)) return;
      setWsError(err instanceof Error ? err.message : '目录不可用');
    } finally {
      if (wsRequestIdRef.current === reqId) {
        wsSubmittingRef.current = false;
        setWsSubmitting(false);
      }
    }
  };

  const handleCreateAndSwitchWorkspace = async () => {
    if (activeTask?.running || wsSubmittingRef.current || !wsInput.trim()) return;
    const reqId = ++wsRequestIdRef.current;
    const startTaskId = activeTaskId;
    const startMode = mode;
    wsSubmittingRef.current = true;
    setWsSubmitting(true);
    try {
      const res = await createAndSwitchWorkspace(wsInput.trim());
      if (isWsStale(reqId, startTaskId, startMode)) return;
      if (res.ok) {
        setEditingWs(false);
        setWsError(null);
      } else {
        setWsError(res.error ?? '无法创建目录');
      }
    } catch (err) {
      if (isWsStale(reqId, startTaskId, startMode)) return;
      setWsError(err instanceof Error ? err.message : '无法创建目录');
    } finally {
      if (wsRequestIdRef.current === reqId) {
        wsSubmittingRef.current = false;
        setWsSubmitting(false);
      }
    }
  };

  const syncBanner = syncError && (
    <div
      role="alert"
      className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--tone-danger-bg)] px-4 py-2 text-xs text-[var(--tone-danger-text)]"
    >
      <span className="min-w-0 break-words">同步失败：{syncError}</span>
      <button type="button" onClick={clearSyncError} className="chrome-button shrink-0">
        关闭
      </button>
    </div>
  );

  const createForm = (
    <form onSubmit={handleCreate} className="sidebar-form session-create-form">
      <input autoFocus required disabled={submitting} aria-label="新会话标题" value={newTitle} onChange={e => {
        setNewTitle(e.target.value);
        setReservation(undefined);
      }} placeholder="任务标题" />
      <label>
        <input type="checkbox" disabled={submitting} checked={createIsolatedDir} onChange={e => {
          setCreateIsolatedDir(e.target.checked);
          setReservation(undefined);
        }} />
        同时新建独立工作区目录
      </label>
      {createError && <p role="alert" className="text-xs text-[var(--tone-danger-text)] [overflow-wrap:anywhere]">
        {createError}。{reservation?.workspacePath ? `重试将使用目录 ${reservation.workspacePath}`
          : createIsolatedDir ? '请修改标题或重试。' : `确认使用当前目录 ${activeWorkspacePath || '（尚未选择）'}？`}
      </p>}
      {reconnecting && <p role="status">本地引擎正在重连，连接恢复后可新建会话。</p>}
      <button type="submit" className="chrome-button primary-button"
        disabled={reconnecting || submitting || !newTitle.trim() || Boolean(createError && !reservation && !createIsolatedDir && !activeWorkspacePath)}>
        {submitting ? '创建中…' : !createError ? '新建' : reservation ? '重试保存会话'
          : createIsolatedDir ? '重试创建独立目录' : '确认使用当前目录并新建'}
      </button>
    </form>
  );

  return (
    <>
      <ActivityRail>
        <div className="session-sidebar">
          <div className="session-sidebar-heading">
            <h2>会话记录</h2>
            <button
              type="button"
              className="chrome-button icon-button"
              aria-label="新建会话"
              aria-expanded={creating}
              onClick={() => (creating ? closeCreateForm() : setCreating(true))}
              title="新建会话"
            >
              <Plus size={17} aria-hidden="true" />
            </button>
          </div>
          {activeTask && creating && createForm}
          {tasks.length > 0 && <SessionHistory tasks={tasks} activeId={activeTask?.id} onOpen={openTask}
            filter={historyFilter} onFilter={setHistoryFilter} />}

          <details className="session-roles">
            <summary>当前分工</summary>
            <dl>
              {ANATOMICAL_SLOTS.map((slot) => {
                const assignment = rigSlots[slot.id];
                const modelId = activeTask?.runtime?.assignments[slot.id] ?? (slot.id === "head" ? resolvedHeadModelId : (activeTask?.slotAssignments?.[slot.id]?.modelId ?? assignment.modelId));
                const model = models.find((item) => item.id === modelId);
                const role = (activeTask?.mode ?? mode) === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle;
                const headPending = Boolean(
                  activeTask && slot.id === 'head' && resolvedHeadModelId !== confirmedHeadModelId,
                );
                return (
                  <div key={slot.id} data-running={activeTask?.running && !activeTask.paused && (assignment.runtimeStatus === 'running' || assignment.runtimeStatus === 'reviewing')}>
                    <dt>{role}</dt>
                    <dd title={model?.name}>
                      {model && <ProviderBrandIcon providerId={model.providerId} modelId={model.modelId} name={model.name} className="size-3 shrink-0" />}
                      <span>{model?.name ?? '未分配'}</span>
                      {headPending && (
                        <span className="ml-1 text-[10px] text-[var(--tone-warn-text)]">待切换</span>
                      )}
                    </dd>
                  </div>
                );
              })}
              {activeTask?.customRoles && activeTask.customRoles.length > 0 && activeTask.customRoles.map((cr) => {
                const model = models.find((item) => item.id === cr.modelId);
                return (
                  <div key={cr.id}>
                    <dt title={cr.reason}>{cr.roleTitle}</dt>
                    <dd
                      title={model ? model.name : `${cr.modelName}（不可用）`}
                      className={model ? undefined : 'text-[var(--text-muted)]'}
                    >
                      {model && <ProviderBrandIcon providerId={model.providerId} modelId={model.modelId} name={model.name} className="size-3 shrink-0" />}
                      <span>{model ? model.name : `${cr.modelName}（不可用）`}</span>
                    </dd>
                  </div>
                );
              })}
            </dl>
            <button type="button" className="chrome-button" onClick={() => setActiveNav('rig')}>
              <SlidersHorizontal size={13} aria-hidden="true" /> 调整分工
            </button>
          </details>

          <div className="sidebar-workspace">
            <button
              type="button"
              className="workspace-folder chrome-button"
              disabled={Boolean(activeTask?.running) || wsSubmitting}
              onClick={() => void handlePickWorkspace()}
              title={activeTask?.running ? '任务运行中，暂不可切换工作区' : activeTask?.workspacePath || activeWorkspacePath || '切换本地项目目录'}
              aria-label={`切换本地项目目录，当前为 ${workspaceLabel}`}
            >
              <FolderGit2 size={15} aria-hidden="true" />
              <span>{workspaceLabel}</span>
            </button>
            {activeTask && <p className="tabular-nums">
              {activeTask.branchOrCollection}
              {activeTask.worktreeCount > 0 && ` / ${activeTask.worktreeCount} 个工作区`}
            </p>}
            {editingWs && (
              <form onSubmit={handleSubmitWorkspace} className="sidebar-form">
                <input autoFocus disabled={wsSubmitting} aria-label="本地项目目录" value={wsInput} onChange={(event) => setWsInput(event.target.value)} placeholder="/path/to/repo" />
                <div className="flex items-center gap-1.5">
                  <button type="submit" disabled={wsSubmitting || !wsInput.trim()} className="chrome-button primary-button">切换</button>
                  <button
                    type="button"
                    disabled={wsSubmitting || !wsInput.trim()}
                    className="chrome-button"
                    onClick={() => void handleCreateAndSwitchWorkspace()}
                  >
                    创建并切换
                  </button>
                </div>
              </form>
            )}
            {wsError && <p className="workspace-error" role="alert">{wsError}</p>}
          </div>
        </div>
      </ActivityRail>

      {!activeTask ? (
        <main className="app-content empty-workspace">
          {syncBanner}
          <h1>{hasModeTasks ? `${modeNames[mode]}会话均已归档` : '还没有会话'}</h1>
          {hasModeTasks ? <p>在会话记录中选择「已归档」即可恢复会话。</p>
            : tasks.length > 0 && <p>在{modeNames[mode]}模式中新建会话，或从左侧打开其他模式的任务。</p>}
          {creating ? (
            createForm
          ) : models.length || tasks.length ? (
            <button type="button" className="chrome-button primary-button" onClick={() => setCreating(true)}>新建{modeNames[mode]}会话</button>
          ) : (
            <>
              {!tasks.length && <p>先连接模型服务商，再开始第一条会话。</p>}
              <button type="button" className="chrome-button primary-button" onClick={() => setActiveNav('providers')}>前往模型设置</button>
            </>
          )}
        </main>
      ) : (
        <div className="app-content conversation-workspace">
          <header className="workspace-toolbar conversation-toolbar">
            <h1 title={activeTask.title}>{activeTask.title}</h1>
            <TaskStateStepper task={activeTask} />
            <button
              type="button"
              className="chrome-button"
              aria-label="任务详情与记录"
              aria-controls="task-inspector"
              aria-expanded={inspectorOpen}
              onClick={() => setInspectorOpen((open) => !open)}
            >
              <PanelRight size={17} aria-hidden="true" /> <span>任务详情</span>
            </button>
          </header>
          {syncBanner}
          <div className="conversation-editor" key={activeTask.id}>
            <main className="conversation-document">
              <ConversationStream task={activeTask} modeNotice={notice} onOpenEvidence={() => {
                setInspectorTab('evidence');
                setInspectorOpen(true);
              }} />
              <ComposerBar task={activeTask} />
            </main>
            {inspectorOpen && <RightInspectorPane task={activeTask} />}
          </div>
        </div>
      )}
    </>
  );
}
