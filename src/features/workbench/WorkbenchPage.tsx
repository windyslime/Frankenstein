import { FolderGit2, PanelRight, Plus, SlidersHorizontal } from 'lucide-react';
import { ActivityRail } from '../../components/layout/ActivityRail';
import { useState } from 'react';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import { useAppStore, useAvailableModels } from '../../store/useAppStore';
import { ComposerBar } from './ComposerBar';
import { ConversationStream } from './ConversationStream';
import { RightInspectorPane } from './RightInspectorPane';
import { ShangyangTakeoverBar } from './ShangyangTakeoverBar';
import { TaskStateStepper } from './TaskStateStepper';

export function WorkbenchPage() {
  const mode = useAppStore((s) => s.mode);
  const tasks = useAppStore((s) => s.tasks);
  const activeTaskId = useAppStore((s) => s.activeTaskId);
  const setActiveTaskId = useAppStore((s) => s.setActiveTaskId);
  const createNewTask = useAppStore((s) => s.createNewTask);
  const rigSlots = useAppStore((s) => s.rigSlots);
  const models = useAvailableModels();
  const setActiveNav = useAppStore((s) => s.setActiveNav);
  const setInspectorTab = useAppStore((s) => s.setInspectorTab);
  const activeWorkspacePath = useAppStore((s) => s.activeWorkspacePath);
  const switchWorkspacePath = useAppStore((s) => s.switchWorkspacePath);
  const createWorkspaceForTask = useAppStore((s) => s.createWorkspaceForTask);

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [createIsolatedDir, setCreateIsolatedDir] = useState(false);
  const [editingWs, setEditingWs] = useState(false);
  const [wsInput, setWsInput] = useState('');
  const [wsError, setWsError] = useState<string | null>(null);

  const activeTask = tasks.find((t) => t.id === activeTaskId) ?? tasks[0];

  const workspaceLabel = activeTask?.workspaceLabel || activeWorkspacePath.split('/').filter(Boolean).at(-1) || '选择工作区';

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    let customPath: string | undefined;
    if (createIsolatedDir) {
      const created = await createWorkspaceForTask(newTitle.trim(), true);
      if (created.ok && created.path) {
        customPath = created.path;
      }
    }
    createNewTask(newTitle, customPath);
    setNewTitle('');
    setCreateIsolatedDir(false);
    setCreating(false);
  };

  const handlePickWorkspace = async () => {
    if (window.frankensteinDesktop?.pickDirectory) {
      const picked = await window.frankensteinDesktop.pickDirectory();
      if (picked) {
        setWsError(null);
        const res = await switchWorkspacePath(picked);
        if (!res.ok) setWsError(res.error ?? '目录不可用');
      }
      return;
    }
    setWsInput(activeTask?.workspacePath || activeWorkspacePath || '');
    setWsError(null);
    setEditingWs((v) => !v);
  };

  const handleSubmitWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wsInput.trim()) return;
    const res = await switchWorkspacePath(wsInput.trim());
    if (res.ok) {
      setEditingWs(false);
      setWsError(null);
    } else {
      setWsError(res.error ?? '目录不可用');
    }
  };

  const handleCreateAndSwitchWorkspace = async () => {
    if (!wsInput.trim()) return;
    const res = await createWorkspaceForTask(wsInput.trim(), false);
    if (res.ok) {
      setEditingWs(false);
      setWsError(null);
    } else {
      setWsError(res.error ?? '无法创建目录');
    }
  };

  const createForm = (
    <form onSubmit={handleCreate} className="sidebar-form session-create-form">
      <input autoFocus required aria-label="新会话标题" value={newTitle} onChange={e => setNewTitle(e.target.value)} placeholder="任务标题" />
      <label>
        <input type="checkbox" checked={createIsolatedDir} onChange={e => setCreateIsolatedDir(e.target.checked)} />
        同时新建独立工作区目录
      </label>
      <button type="submit" className="chrome-button primary-button">新建</button>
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
              onClick={() => setCreating((open) => !open)}
              title="新建会话"
            >
              <Plus size={17} aria-hidden="true" />
            </button>
          </div>
          {activeTask && creating && createForm}
          <div className="session-history" aria-label="会话记录">
            {tasks.map((task) => (
              <button
                key={task.id}
                type="button"
                className="session-row"
                aria-pressed={task.id === activeTask?.id}
                onClick={() => setActiveTaskId(task.id)}
              >
                <span className="session-row-title" title={task.title}>{task.title}</span>
                <span className="session-row-state" data-running={task.running}>{task.state}</span>
              </button>
            ))}
          </div>

          <details className="session-roles">
            <summary>当前分工</summary>
            <dl>
              {ANATOMICAL_SLOTS.map((slot) => {
                const assignment = rigSlots[slot.id];
                const model = models.find((item) => item.id === assignment.modelId);
                const role = (activeTask?.mode ?? mode) === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle;
                return (
                  <div key={slot.id} data-running={assignment.runtimeStatus === 'running' || assignment.runtimeStatus === 'reviewing'}>
                    <dt>{role}</dt>
                    <dd title={model?.name}>
                      {model && <ProviderBrandIcon providerId={model.providerId} modelId={model.modelId} name={model.name} className="size-3 shrink-0" />}
                      <span>{model?.name ?? '未分配'}</span>
                    </dd>
                  </div>
                );
              })}
              {activeTask?.customRoles && activeTask.customRoles.length > 0 && activeTask.customRoles.map((cr) => {
                const model = models.find((item) => item.id === cr.modelId);
                return (
                  <div key={cr.id}>
                    <dt title={cr.reason}>{cr.roleTitle}</dt>
                    <dd title={cr.modelName}>
                      {model && <ProviderBrandIcon providerId={model.providerId} modelId={model.modelId} name={model.name} className="size-3 shrink-0" />}
                      <span>{cr.modelName}</span>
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
              onClick={() => void handlePickWorkspace()}
              title={activeTask?.workspacePath || activeWorkspacePath || '切换本地项目目录'}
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
                <input autoFocus aria-label="本地项目目录" value={wsInput} onChange={(event) => setWsInput(event.target.value)} placeholder="/path/to/repo" />
                <div className="flex items-center gap-1.5">
                  <button type="submit" className="chrome-button primary-button">切换</button>
                  <button
                    type="button"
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
          <h1>还没有会话</h1>
          {creating ? (
            createForm
          ) : models.length ? (
            <button type="button" className="chrome-button primary-button" onClick={() => setCreating(true)}>创建第一条会话</button>
          ) : (
            <>
              <p>先连接模型服务商，再开始第一条会话。</p>
              <button type="button" className="chrome-button primary-button" onClick={() => setActiveNav('providers')}>前往模型设置</button>
            </>
          )}
        </main>
      ) : (
        <div className="app-content conversation-workspace">
          <header className="workspace-toolbar conversation-toolbar">
            <h1 title={activeTask.title}>{activeTask.title}</h1>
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
          <div className="conversation-editor">
            <main className="conversation-document">
              <TaskStateStepper task={activeTask} />
              {(mode === 'shangyang' || activeTask.mode === 'shangyang') && <ShangyangTakeoverBar />}
              <ConversationStream task={activeTask} onOpenEvidence={() => {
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
