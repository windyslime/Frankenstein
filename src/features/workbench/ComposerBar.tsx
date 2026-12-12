import { Archive, ArrowUp, Check, ChevronDown, FolderGit2, Shield, Square } from 'lucide-react';
import { KeyboardEvent, useRef, useState } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { PERMISSION_TIERS } from '../../data/initialPolicies';
import { useAppStore, useAvailableModels } from '../../store/useAppStore';
import { PermissionTierId, TaskRecord } from '../../types/domain';

interface ComposerBarProps {
  task: TaskRecord;
}

export function ComposerBar({ task }: ComposerBarProps) {
  const mode = useAppStore((s) => s.mode);
  const activePermissionTier = useAppStore((s) => s.activePermissionTier);
  const setActivePermissionTier = useAppStore((s) => s.setActivePermissionTier);
  const sendUserMessage = useAppStore((s) => s.sendUserMessage);
  const abortActiveTask = useAppStore((s) => s.abortActiveTask);
  const compressTaskHistory = useAppStore((s) => s.compressTaskHistory);
  const models = useAvailableModels();
  const configuredCoordinatorModelId = useAppStore((s) => s.rigSlots.head.modelId);
  const selectNextCoordinatorModel = useAppStore((s) => s.selectNextCoordinatorModel);

  const [input, setInput] = useState('');
  const [pendingTurboConfirm, setPendingTurboConfirm] = useState(false);
  const permissionMenuRef = useRef<HTMLDetailsElement>(null);
  const activeTier = PERMISSION_TIERS.find((tier) => tier.id === activePermissionTier)!;

  const connected = useAppStore(s => s.backendConnected);
  const setActiveNav = useAppStore(s => s.setActiveNav);
  const coordinatorId = [task.pendingCoordinatorModelId, configuredCoordinatorModelId, task.coordinatorModelId]
    .find(id => models.some(m => m.id === id));
  const canSend = connected && Boolean(coordinatorId) && !task.running;

  const handleSend = () => {
    if (!input.trim() || !canSend) return;
    sendUserMessage(task.id, input);
    setInput('');
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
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
              disabled={!connected || !models.length}
              onClick={() => compressTaskHistory(task.id)}
              className="chrome-button compress-button"
            >
              <Archive
                className="h-3 w-3"
                aria-hidden="true"
              />
              压缩上下文
            </button>
          </div>

          <span className="font-mono-num text-[11px] text-[var(--text-muted)]">
            花费 ¥{task.spentCny.toFixed(2)} / ¥{task.budgetCny.toFixed(2)}
          </span>
        </div>

        {(!connected || !coordinatorId) && (
          <p className="composer-notice" role="status">
            {!connected ? '本地引擎未连接，暂时无法发送。' : models.length ? '请选择主控模型。' : '暂无可用模型。'}
            {!models.length && <button type="button" onClick={() => setActiveNav('providers')}>前往模型设置</button>}
          </p>
        )}
        <div className="composer-input">
          <textarea
            rows={3}
            aria-label="输入任务或回复"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              mode === 'frankenstein'
                ? '描述任务或继续追问（⌘ + Enter 发送）'
                : '描述调研、整理或电脑操作任务（⌘ + Enter 发送）'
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

            <div className="composer-send-controls">
              {task.pendingCoordinatorModelId && <span className="pending-switch">下轮生效</span>}
              <label className="toolbar-select coordinator-select" title="切换主控模型，下一条消息起生效">
                <select
                  aria-label="切换主控模型"
                  className="select-clean"
                  value={coordinatorId ?? ''}
                  disabled={!models.length}
                  onChange={(event) => selectNextCoordinatorModel(task.id, event.target.value)}
                >
                  {!coordinatorId && <option value="" disabled>{models.length ? '选择主控' : '暂无模型'}</option>}
                  {models.map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
                </select>
                <ChevronDown size={13} aria-hidden="true" />
              </label>
              {task.running ? (
                <button
                  type="button"
                  onClick={() => void abortActiveTask(task.id)}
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
                  title="发送"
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
