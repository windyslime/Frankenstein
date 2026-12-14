import { Lock, Plus } from 'lucide-react';
import { useState, type CSSProperties, type DragEvent } from 'react';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import type { AnatomicalSlotId, AnatomicalSlotMeta, ModelConfig, RigSlotAssignment, WorkMode } from '../../types/domain';

const ROMAN_NUMERALS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII'] as const;

interface SlotCalloutProps {
  slot: AnatomicalSlotMeta;
  index: number;
  assignment: RigSlotAssignment;
  model: ModelConfig | undefined;
  mode: WorkMode;
  isSelected: boolean;
  previewing: boolean;
  isNextTarget?: boolean;
  onActivate: (slotId: AnatomicalSlotId) => void;
  onHover?: (slotId: AnatomicalSlotId | null) => void;
  onDropModel: (slotId: AnatomicalSlotId, modelId: string) => void;
  onSwap: (from: AnatomicalSlotId, to: AnatomicalSlotId) => void;
}

export function SlotCallout({
  slot,
  index,
  assignment,
  model,
  mode,
  isSelected,
  previewing,
  isNextTarget = false,
  onActivate,
  onHover,
  onDropModel,
  onSwap,
}: SlotCalloutProps) {
  const [dropTarget, setDropTarget] = useState(false);
  const role = mode === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle;
  const running = assignment.runtimeStatus === 'running' || assignment.runtimeStatus === 'reviewing';
  const numeral = ROMAN_NUMERALS[index] ?? String(index + 1);

  // Subtle convex arc indentation echoing Divergent Universe's curved left rail
  const normalized = (index - 3.5) / 3.5; // -1..1
  const arcOffsetPx = Math.round((1 - normalized * normalized) * 28);

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setDropTarget(false);
    const source = ANATOMICAL_SLOTS.find(
      (item) => item.id === event.dataTransfer.getData('application/x-frankenstein-slot'),
    );
    if (source) {
      if (source.id !== slot.id) onSwap(source.id, slot.id);
      return;
    }
    const modelId = event.dataTransfer.getData('application/x-frankenstein-model') ||
      event.dataTransfer.getData('text/plain');
    if (modelId) onDropModel(slot.id, modelId);
  };

  return (
    <button
      type="button"
      data-testid={`hud-card-${slot.id}`}
      className="du-arc-node"
      data-role={slot.id}
      data-mounted={Boolean(model)}
      data-next={isNextTarget}
      data-drop-target={dropTarget}
      data-running={running}
      style={
        {
          '--arc-offset': `${arcOffsetPx}px`,
          ...(model ? { '--slot-accent': model.accentColor } : {}),
        } as CSSProperties
      }
      draggable={Boolean(model)}
      title={model ? `${role} · ${model.name}` : `${role} · 未分配`}
      aria-label={`${role}，${model?.name ?? '未分配'}`}
      aria-pressed={isSelected}
      aria-current={previewing ? 'step' : undefined}
      onClick={() => onActivate(slot.id)}
      onMouseEnter={() => onHover?.(slot.id)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(slot.id)}
      onBlur={() => onHover?.(null)}
      onDragStart={(event) => {
        if (!model) return;
        event.dataTransfer.setData('application/x-frankenstein-slot', slot.id);
        event.dataTransfer.setData('text/plain', model.id);
        event.dataTransfer.effectAllowed = 'move';
      }}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = event.dataTransfer.effectAllowed === 'move' ? 'move' : 'copy';
        setDropTarget(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(false);
      }}
      onDrop={handleDrop}
    >
      <span className="du-arc-numeral" aria-hidden="true">{numeral}</span>
      <span className="du-arc-orb" data-testid={`puzzle-slot-${slot.id}`}>
        {model ? (
          <ProviderBrandIcon
            providerId={model.providerId}
            modelId={model.modelId}
            name={model.name}
            className="size-4 shrink-0"
          />
        ) : (
          <Plus size={14} strokeWidth={1.8} aria-hidden="true" />
        )}
      </span>
      <span className="du-arc-meta">
        <span className="du-arc-label">
          <span>{role}</span>
          {assignment.locked && <Lock size={10} aria-hidden="true" />}
        </span>
        <span className="du-arc-model">{model?.name ?? '待分配模型'}</span>
      </span>
    </button>
  );
}
