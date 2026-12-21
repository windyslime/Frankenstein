import { freeBilling } from '../../services/freeBilling';
import { ExecutionOptions, RecoveryControls } from './ExecutionControls';
import { Archive, ArrowUp, Check, ChevronDown, FolderGit2, Shield, Square } from 'lucide-react';
import { KeyboardEvent, useMemo, useRef, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { PERMISSION_TIERS } from '../../data/initialPolicies';
import { coordinatorForTask, draftKey, useAppStore, useAvailableModels } from '../../store/useAppStore';
import { PermissionTierId, TaskRecord } from '../../types/domain';
import { costCoverage, formatCost, taskCosts } from '../../services/pricing';

interface ComposerBarProps {
  task: TaskRecord;
}

export function ComposerBar({ task }: ComposerBarProps) {
  const mode = useAppStore((s) => s.mode);
  const estimate = useMemo(() => taskCosts([task]), [task.ledger, task.spentCny]);
  const activePermissionTier = useAppStore((s) => s.activePermissionTier);
  const setActivePermissionTier = useAppStore((s) => s.setActivePermissionTier);
  const sendUserMessage = useAppStore((s) => s.sendUserMessage);
  const send = useAppStore(s => s.sends[task.id]);
  const controlTask = useAppStore(s => s.controlTask);
  const control = useAppStore(s => s.taskControls[task.id]);
  const summarizeTask = useAppStore(s => s.summarizeTask);
  const summary = useAppStore(s => s.summaryRequests[task.id]);
  const hasMessages = task.stream.some(item => item.seq >= (task.projectStartSeq ?? 0) && item.kind === 'user' && item.content?.trim());
  const models = useAvailableModels();
  const selectedId = useAppStore(s => coordinatorForTask(s, task));
  const currentId = useAppStore(s => task.coordinatorModelId || s.rigSlots.head.modelId);
  const selectNextCoordinatorModel = useAppStore((s) => s.selectNextCoordinatorModel);

  const input = useAppStore(s => s.drafts[draftKey(task)]?.text ?? '');
  const setDraft = useAppStore(s => s.setDraft);
  const [pendingTurboConfirm, setPendingTurboConfirm] = useState(false);
  const permissionMenuRef = useRef<HTMLDetailsElement>(null);
  const runTier = PERMISSION_TIERS.find(tier => tier.id === task.runtime?.tier);
  const activeTier =
    PERMISSION_TIERS.find((tier) => tier.id === activePermissionTier) ??
    PERMISSION_TIERS[1];

  const connected = useAppStore(s => s.backendConnected);
  const setActiveNav = useAppStore(s => s.setActiveNav);
  const coordinator = models.find(m => m.id === selectedId);
  const pinned = useAppStore(s=>s.executionChannel==='hy4-free');
  const switching = !pinned && coordinator && selectedId !== currentId;
  const changing = useAppStore(s => s.changingRun[task.id]);
  const canSend = connected && !changing && !task.runtime?.recovery && !send?.pending &&
    (task.running ? task.runtime && !task.runtime.publishedRevision && control?.action !== 'abort' : coordinator);

  const handleSend = () => {
    if (!input.trim() || !canSend) return;
    void sendUserMessage(task.id);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || e.repeat) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      handleSend();
    }
  };

  const handleTierChange = (nextTier: PermissionTierId) => {
    if (permissionMenuRef.current) {
      permissionMenuRef.current.querySelector('summary')?.focus();
      permissionMenuRef.current.open = false;
    }
    if (nextTier === 'turbo') {
      setPendingTurboConfirm(true);
      return;
    }
    setActivePermissionTier(nextTier);
  };

  return (
    <div className="composer-dock">
      <div className="composer-width">
        {/* Top Utility Strip */}
        <div className="composer-context">
          <div className="flex items-center gap-1.5">
            <span
              className="composer-project"
              title={
                task.workspaceLabel === 'Frankenstein'
                  ? '当前绑定在 Frankenstein 自身源码目录，新建外部项目建议先在左侧切换或新建独立目录'
                  : task.workspacePath || task.workspaceLabel
              }
            >
              <FolderGit2 className="h-3 w-3 text-[var(--text-muted)]" aria-hidden="true" />
              {task.workspaceLabel}
              {task.workspaceLabel === 'Frankenstein' && task.turnCount === 0 && (
                <span className="ml-1 text-[10px] text-[var(--tone-warn-text)]">
                  （宿主目录）
                </span>
              )}
            </span>

            <button
              type="button"
              disabled={!connected || !hasMessages || task.running || send?.pending || summary?.pending}
              title="保存任务简报中的目标、决策和待办，不调用模型，也不压缩上下文"
              onClick={() => void summarizeTask(task.id)}
              className="chrome-button compress-button"
            >
              <Archive
                className="h-3 w-3"
                aria-hidden="true"
              />
              {summary?.pending ? '正在生成摘要…' : '生成本地摘要'}
            </button>
          </div>

          <span className="tabular-nums text-[11px] text-[var(--text-muted)]" title={pinned?'费用条件无法核实时暂停，禁止转入付费服务':costCoverage(estimate)}>
            {pinned?(freeBilling(task)?.detail??'仅免费，逐次核费'):<>{formatCost(estimate)}　/　预算 ¥{task.budgetCny.toFixed(2)}</>}
          </span>
        </div>

        {task.runtime?.recovery && <RecoveryControls key={task.runtime.runId + '/' + task.runtime.seq} task={task} />}
        {summary?.error && <p className="composer-notice" role="alert">生成摘要失败，{summary.error}</p>}
        {(!connected || !coordinator) && (
          <p className="composer-notice" role="status">
            {!connected ? '本地引擎未连接，暂时无法发送。' : selectedId ? '所选主控模型不可用，请重新选择。' : models.length ? '请选择主控模型。' : '暂无可用模型。'}
            {!models.length && <button type="button" onClick={() => setActiveNav('providers')}>前往模型设置</button>}
          </p>
        )}
        {switching && !send && <p className="composer-notice" role="status">已选 {coordinator.name}，下一条消息起生效</p>}
        {changing && <p className="composer-notice" role="status">正在等待执行设置确认…</p>}
        {send?.queued && task.running && task.runtime && send.queued > task.runtime.requirementVersion &&
          <p className="composer-notice" role="status">补充已接收，将在安全检查点切换到需求 v{send.queued}</p>}
        {send?.error && <p className="composer-notice" role="alert">发送失败，{send.error}</p>}
        <div className="composer-input">
          {runTier && runTier.id !== activeTier.id && (task.running || task.runtime?.recovery ||
            (task.runtime?.policyOverride && task.runtime.state==='AwaitingConfirmation')) && (
            <p className="px-3.5 pt-2 text-xs text-[var(--text-secondary)]" role="status">
              本次任务使用{runTier.cnLabel}权限{task.running ? '，新设置仅用于后续任务' : '，确认或恢复前请核对权限设置'}
            </p>
          )}
          <textarea
            rows={2}
            aria-label="输入任务或回复"
            value={input}
            onChange={(e) => setDraft(task.id, e.target.value,task.workspacePath)}
            onKeyDown={handleKeyDown}
            placeholder={
              task.running ? '补充要求或调整方向，保留未受影响的工作…' : mode === 'frankenstein'
                ? '输入任务或追问…'
                : '描述要调研或整理的内容…'
            }
            className="w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1.5 text-[14px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none select-text"
          />

          <div className="composer-actions">
            <details
              className="composer-permissions"
              ref={permissionMenuRef}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
              }}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.currentTarget.open = false;
                  event.currentTarget.querySelector('summary')?.focus();
                }
              }}
            >
              <summary className="composer-permission-trigger" aria-label={`权限设置，当前为${activeTier.cnLabel}`}>
                <Shield size={15} aria-hidden="true" />
                <span>{activeTier.cnLabel}</span>
                <ChevronDown size={12} aria-hidden="true" />
              </summary>
              <div className="composer-permission-menu" role="group" aria-label="快捷权限档位">
                {PERMISSION_TIERS.map((tier) => {
                  const active = activePermissionTier === tier.id;
                  return (
                    <button
                      key={tier.id}
                      type="button"
                      onClick={() => handleTierChange(tier.id)}
                      className="composer-permission-option"
                      aria-pressed={active}
                    >
                      <span>
                        <span className="composer-permission-name">{tier.cnLabel} <small>{tier.name}</small></span>
                        <span className="composer-permission-description">{tier.summary}</span>
                      </span>
                      {active && <Check size={15} aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </details>

            <ExecutionOptions task={task} key={task.id} />
            <div className="composer-send-controls">
              {send?.pending ? <span className="pending-switch">等待发送确认</span>
                : switching && <span className="pending-switch">下轮生效</span>}
              <label className="toolbar-select coordinator-select" title={pinned?'全角色固定 HY4 Flash，请求前核对免费条件，禁用回退':'切换主控模型，下一条消息起生效'}>
                <select
                  aria-label="切换主控模型"
                  className="select-clean"
                  value={coordinator?.id ?? ''}
                  disabled={pinned || !models.length || send?.pending}
                  onChange={(event) => selectNextCoordinatorModel(task.id, event.target.value)}
                >
                  {!coordinator && <option value="" disabled>{models.length ? '选择主控' : '暂无模型'}</option>}
                  {models.map((model) => <option key={model.id} value={model.id}>{pinned?'HY4 Flash · 仅免费':model.name}</option>)}
                </select>
                <ChevronDown size={13} aria-hidden="true" />
              </label>
              {task.running && input.trim() && (
                <button type="button" disabled={!canSend} onClick={handleSend} className="toolbar-select"
                  title="在下一次安全检查点更新需求（⌘ / Ctrl + Enter）">补充要求</button>
              )}
              {task.running ? (
                <button
                  type="button"
                  disabled={control?.action === 'abort' && !control.error}
                  onClick={() => void controlTask(task.id, 'abort')}
                  className="composer-send-button"
                  aria-label="停止"
                  title="停止"
                >
                  <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSend}
                  disabled={!input.trim() || !canSend}
                  className="composer-send-button"
                  aria-label="发送"
                  title="发送（⌘ / Ctrl + Enter）"
                >
                  <ArrowUp size={18} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <ConfirmDangerDialog
        open={pendingTurboConfirm}
        title="确认开启全权放行（Turbo）？"
        consequence="开启后，命令执行和文件修改将按当前系统账号权限直接运行，不再逐条弹窗确认，请仅在可信项目中开启。"
        confirmLabel="确认开启"
        onConfirm={() => {
          setActivePermissionTier('turbo');
          setPendingTurboConfirm(false);
        }}
        onCancel={() => setPendingTurboConfirm(false)}
      />
    </div>
  );
}
