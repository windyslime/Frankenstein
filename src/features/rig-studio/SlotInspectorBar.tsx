import { ChevronDown, Lock, Unlock, X } from 'lucide-react';
import { InfoTooltip } from '../../components/ui/InfoTooltip';
import { type CostEstimate, costCoverage, formatCost, rigBasis } from '../../services/pricing';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { providerReady } from '../../data/availableModels';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import { useAppStore, useAvailableModels } from '../../store/useAppStore';
import { resolveActiveSlotId } from './SlotCallout';

export function SlotInspectorBar({ estimatedCost }: { estimatedCost: CostEstimate }) {
  const mode = useAppStore((s) => s.mode);
  const models = useAvailableModels();
  const providers = useAppStore((s) => s.providers);
  const rigSlots = useAppStore((s) => s.rigSlots);
  const selectedSlotId = useAppStore((s) => s.selectedSlotId);
  const assignBackupModel = useAppStore((s) => s.assignBackupModel);
  const toggleSlotLock = useAppStore((s) => s.toggleSlotLock);
  const clearSlot = useAppStore((s) => s.clearSlot);

  const activeSlotId = resolveActiveSlotId(rigSlots, selectedSlotId);
  const slot = ANATOMICAL_SLOTS.find((item) => item.id === activeSlotId) ?? ANATOMICAL_SLOTS[0];
  const assignment = rigSlots[slot.id];
  const model = models.find((item) => item.id === assignment.modelId);
  const unavailable = !model && Boolean(assignment.modelId);
  const needsRecovery = !model && Boolean(assignment.modelId || assignment.locked);
  const role = mode === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle;

  const runtimeLabels = { running: '运行中', reviewing: '审查中', standby: '待命' };
  const status = assignment.runtimeStatus;
  const state = unavailable
    ? '不可用 / 已下线'
    : status === 'running' || status === 'reviewing' || status === 'standby'
      ? runtimeLabels[status]
      : model ? '就绪' : assignment.locked ? '已锁定（未分配）' : '未分配';

  return (
    <footer className="rig-inspector" aria-label="当前部位设置">
      <div className="inspector-selection">
        <span className="inspector-part">{slot.anatomyLabel}</span>
        <strong>{role}</strong>
        <InfoTooltip label={`${role}职责说明`} content={`输入：${slot.typicalInput}。产出：${slot.typicalOutput}`} align="left" />
        <span className="toolbar-divider" aria-hidden="true" />
        {model && (
          <>
            <ProviderBrandIcon providerId={model.providerId} modelId={model.modelId} name={model.name} className="size-3.5 shrink-0" />
            <span className="inspector-model-name">{model.name}</span>
            <span className="inspector-telemetry tabular-nums">
              {Math.round(model.effectiveContextTokens / 1000)}K / {state}
            </span>
          </>
        )}
        {!model && <span className="inspector-model-name">{state}</span>}
      </div>

      <div className="inspector-actions">
        {model && (
          <>
            <label className="toolbar-select backup-select">
              <span>备用</span>
              <select
                className="select-clean"
                aria-label={`${role}备用模型`}
                value={assignment.backupModelId ?? ''}
                onChange={(event) => assignBackupModel(slot.id, event.target.value || null)}
              >
                <option value="">无</option>
                {[...models]
                  .filter((item) => item.id !== model.id)
                  .sort((a, b) => {
                    const aProvider = providers.find((p) => p.id === a.providerId);
                    const bProvider = providers.find((p) => p.id === b.providerId);
                    const aReady = aProvider && providerReady(aProvider) ? 1 : 0;
                    const bReady = bProvider && providerReady(bProvider) ? 1 : 0;
                    return bReady - aReady;
                  })
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
              </select>
              <ChevronDown size={13} aria-hidden="true" />
            </label>
            <button
              type="button"
              className="chrome-button icon-button"
              aria-label={assignment.locked ? `解锁${role}` : `锁定${role}`}
              aria-pressed={assignment.locked}
              title={assignment.locked ? '已锁定模型' : '允许自动换模型'}
              onClick={() => toggleSlotLock(slot.id)}
            >
              {assignment.locked ? <Lock size={14} /> : <Unlock size={14} />}
            </button>
            <button type="button" className="chrome-button icon-button remove-slot" aria-label={`移除${role}模型`} title="移除模型" onClick={() => clearSlot(slot.id)}>
              <X size={15} aria-hidden="true" />
            </button>
          </>
        )}
        {needsRecovery && (
          <>
            {assignment.locked && (
              <button
                type="button"
                className="chrome-button"
                aria-label={`解锁${role}`}
                onClick={() => toggleSlotLock(slot.id)}
              >
                <Unlock size={13} aria-hidden="true" />
                <span>解锁</span>
              </button>
            )}
            {assignment.modelId && (
              <button
                type="button"
                className="chrome-button remove-slot"
                aria-label={`移除${role}模型`}
                onClick={() => clearSlot(slot.id)}
              >
                <X size={14} aria-hidden="true" />
                <span>移除</span>
              </button>
            )}
          </>
        )}
        <details className="inspector-cost relative tabular-nums">
          <summary className="cursor-pointer" title="查看估算范围与未计价模型">
            预估 {formatCost(estimatedCost)}/轮
            {estimatedCost.excluded.length > 0 && (
              <span className="block text-right text-[var(--tone-warn-text)]">{estimatedCost.excluded.length} 个模型缺价</span>
            )}
          </summary>
          <div className="absolute right-0 bottom-full z-20 mb-2 max-h-[45vh] w-64 overflow-y-auto rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 leading-relaxed whitespace-normal text-[var(--text-primary)] shadow-[var(--shadow-popover)]">
            <p>{rigBasis}</p>
            {estimatedCost.excluded.length > 0 && <p className="mt-2 break-words">{costCoverage(estimatedCost)}</p>}
          </div>
        </details>
      </div>
    </footer>
  );
}
