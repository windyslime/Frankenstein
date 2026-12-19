import { Lock, Plus } from 'lucide-react';
import { useEffect, useState, type CSSProperties, type DragEvent, type Ref } from 'react';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { ANATOMICAL_SLOTS } from '../../data/anatomicalSlots';
import type { AnatomicalSlotId, AnatomicalSlotMeta, ModelConfig, RigSlotAssignment, WorkMode } from '../../types/domain';

const ROMAN_NUMERALS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII'] as const;
const MODEL_DRAG_TYPE = 'application/x-frankenstein-model';
const SLOT_DRAG_TYPE = 'application/x-frankenstein-slot';

export function hasRigDragType(event: DragEvent): boolean {
  const types = Array.from(event.dataTransfer?.types ?? []);
  return types.includes(MODEL_DRAG_TYPE) || types.includes(SLOT_DRAG_TYPE);
}

export function resolveActiveSlotId(
  rigSlots: Record<AnatomicalSlotId, RigSlotAssignment>,
  selectedSlotId: AnatomicalSlotId | null,
): AnatomicalSlotId {
  if (selectedSlotId) return selectedSlotId;
  return ANATOMICAL_SLOTS.find((slot) => !rigSlots[slot.id]?.modelId)?.id ?? 'head';
}

interface SlotCalloutProps {
  slot: AnatomicalSlotMeta;
  index: number;
  assignment: RigSlotAssignment;
  model: ModelConfig | undefined;
  mode: WorkMode;
  isSelected: boolean;
  previewing: boolean;
  isNextTarget?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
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
  buttonRef,
  onActivate,
  onHover,
  onDropModel,
  onSwap,
}: SlotCalloutProps) {
  const [dropTarget, setDropTarget] = useState(false);
  const role = mode === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle;
  const running = assignment.runtimeStatus === 'running' || assignment.runtimeStatus === 'reviewing';
  const unavailable = !model && Boolean(assignment.modelId);
  const numeral = ROMAN_NUMERALS[index] ?? String(index + 1);

  useEffect(() => {
    const clearHighlight = () => setDropTarget(false);
    window.addEventListener('dragend', clearHighlight);
    return () => window.removeEventListener('dragend', clearHighlight);
  }, []);

  // Subtle convex arc indentation echoing Divergent Universe's curved left rail
  const normalized = (index - 3.5) / 3.5; // -1..1
  const arcOffsetPx = Math.round((1 - normalized * normalized) * 28);

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    if (!hasRigDragType(event)) return;
    event.preventDefault();
    setDropTarget(false);
    const source = ANATOMICAL_SLOTS.find(
      (item) => item.id === event.dataTransfer.getData(SLOT_DRAG_TYPE),
    );
    if (source) {
      if (source.id !== slot.id) onSwap(source.id, slot.id);
      return;
    }
    const modelId = event.dataTransfer.getData(MODEL_DRAG_TYPE) ||
      event.dataTransfer.getData('text/plain');
    if (modelId) onDropModel(slot.id, modelId);
  };

  const stateParts = [
    model?.name ?? (unavailable ? '不可用 / 已下线' : '未分配'),
    running ? (assignment.runtimeStatus === 'reviewing' ? '审查中' : '运行中') : null,
    assignment.locked ? '已锁定' : null,
  ].filter(Boolean);

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid={`hud-card-${slot.id}`}
      className="du-arc-node"
      data-role={slot.id}
      data-mounted={Boolean(model)}
      data-unavailable={unavailable}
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
      title={model ? `${role} · ${model.name}` : unavailable ? `${role} · 不可用 / 已下线` : `${role} · 未分配`}
      aria-label={`${role}，${stateParts.join('，')}`}
      aria-pressed={isSelected}
      aria-current={previewing ? 'step' : undefined}
      onClick={() => onActivate(slot.id)}
      onMouseEnter={() => onHover?.(slot.id)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(slot.id)}
      onBlur={() => onHover?.(null)}
      onDragStart={(event) => {
        if (!model) return;
        event.dataTransfer.setData(SLOT_DRAG_TYPE, slot.id);
        event.dataTransfer.setData('text/plain', model.id);
        event.dataTransfer.effectAllowed = 'move';
      }}
      onDragEnd={() => setDropTarget(false)}
      onDragOver={(event) => {
        if (!hasRigDragType(event)) return;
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
        <span className="du-arc-model">{model?.name ?? (unavailable ? '不可用 / 已下线' : '待分配模型')}</span>
      </span>
    </button>
  );
}
