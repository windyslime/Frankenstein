import {
  ArrowRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Compass,
  Coins,
  Layers,
  Lock,
  Plus,
  Undo2,
  Unlock,
  X,
} from 'lucide-react';
import { useState, type CSSProperties, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { ProviderBrandIcon } from '../../components/ui/ProviderBrandIcon';
import { type CostEstimate, costCoverage, formatCost, priceLabel, rigBasis } from '../../services/pricing';
import { ANATOMICAL_SLOTS, ASSEMBLY_PRESET_ID, availablePresets } from '../../data/anatomicalSlots';
import { useAppStore, useAvailableModels } from '../../store/useAppStore';
import type { AnatomicalSlotId } from '../../types/domain';
import { HumanoidHeroFigure } from './HumanoidOutline';
import { SILHOUETTE_SHOTS, type CameraShotId, type RigStage, type TransitionDir } from './silhouetteMotion';
import { SlotCallout } from './SlotCallout';

const MODEL_DRAG_TYPE = 'application/x-frankenstein-model';
const ROMAN_NUMERALS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII'] as const;

const PRESET_DESCRIPTIONS: Record<string, { tag: string; summary: string; emblem: 'tri' | 'dual' | 'amber' | 'scratch' }> = {
  'frankenstein-octacore': {
    tag: '推荐配置',
    summary: '八部位均衡配置，主控决策与盲审分离，适合日常工程开发与重构。',
    emblem: 'tri',
  },
  'dual-planner-ablation': {
    tag: '交叉审查',
    summary: '双强模型交叉规划与代码审查，强化高风险改动的质量把关。',
    emblem: 'dual',
  },
  'shangyang-desk-research': {
    tag: '商鞅模式',
    summary: '面向资料调研、文案写作与桌面自动化操作的协同分工组合。',
    emblem: 'amber',
  },
  [ASSEMBLY_PRESET_ID]: {
    tag: '空白画布',
    summary: '清空全部部位，从主控决策模型开始逐一自由装配你的专属阵容。',
    emblem: 'scratch',
  },
};

// A different radial seal for each assignment scheme.
function RigSeal({ emblem = 'tri' }: { emblem?: 'tri' | 'dual' | 'amber' | 'scratch' }) {
  const [count, blade] = {
    tri: [3, 'M0 -45 10 -27 4 -16 0 -24 -4 -16 -10 -27Z M-11 -34 -13 -21 -32 -12 -27 -3 -42 -9Z M11 -34 13 -21 32 -12 27 -3 42 -9Z'],
    dual: [2, 'M0 -46 30 -16 19 -16 0 -33 -24 -9 -24 13 -33 4 -33 -13Z M-16 -6 0 -23 10 -13 0 -13 -16 3Z'],
    amber: [6, 'M0 -46 8 -27 0 -13 -8 -27Z M10 -26 16 -20 7 -10Z'],
    scratch: [4, 'M0 -44 26 -18 22 -14 0 -34 -22 -14 -26 -18Z M0 -27 6 -17 0 -8 -6 -17Z'],
  }[emblem] as [number, string];
  return (
    <svg className="du-seal" viewBox="-50 -50 100 100" aria-hidden="true" fill="currentColor">
      <circle r="42" fill="none" stroke="currentColor" strokeOpacity=".42" />
      {Array.from({ length: count }, (_, i) => <path key={i} d={blade} transform={`rotate(${i * 360 / count})`} />)}
      <path d="M0 -14 4 -4 14 0 4 4 0 14 -4 4 -14 0 -4 -4Z" />
    </svg>
  );
}

interface HumanoidPuzzleCanvasProps {
  stage: RigStage;
  previewStep: number | null;
  transitioning: boolean;
  transitionKey: number;
  transitionDir: TransitionDir;
  estimatedCost: CostEstimate;
  onNavigateStage: (next: RigStage, dir?: TransitionDir) => void;
  onTriggerPoseWipe: (dir: TransitionDir) => void;
  onSelectPreset: (presetId: string) => void;
  onChooseModel: () => void;
  onStartChat: () => void;
}

export function HumanoidPuzzleCanvas({
  stage,
  previewStep,
  transitioning,
  transitionKey,
  transitionDir,
  estimatedCost,
  onNavigateStage,
  onTriggerPoseWipe,
  onSelectPreset,
  onChooseModel,
  onStartChat,
}: HumanoidPuzzleCanvasProps) {
  const models = useAvailableModels();
  const presets = availablePresets(models);
  const mode = useAppStore((s) => s.mode);
  const rigSlots = useAppStore((s) => s.rigSlots);
  const activePresetId = useAppStore((s) => s.activePresetId);
  const selectedCandidateModelId = useAppStore((s) => s.selectedCandidateModelId);
  const selectedSlotId = useAppStore((s) => s.selectedSlotId);
  const setSelectedSlotId = useAppStore((s) => s.setSelectedSlotId);
  const assignModelToSlot = useAppStore((s) => s.assignModelToSlot);
  const assignBackupModel = useAppStore((s) => s.assignBackupModel);
  const toggleSlotLock = useAppStore((s) => s.toggleSlotLock);
  const clearSlot = useAppStore((s) => s.clearSlot);
  const swapSlots = useAppStore((s) => s.swapSlots);

  const [hoveredSlotId, setHoveredSlotId] = useState<AnatomicalSlotId | null>(null);
  const [hoveredPresetId, setHoveredPresetId] = useState<string | null>(null);
  const [overDetailDrop, setOverDetailDrop] = useState(false);
  const [mountPulseKey, setMountPulseKey] = useState(0);
  const [parallax, setParallax] = useState({ x: 0, y: 0 });

  const pendingModel = models.find((model) => model.id === selectedCandidateModelId);
  const mountedSlots = ANATOMICAL_SLOTS.filter(slot => models.some(m => m.id === rigSlots[slot.id].modelId));
  const lockedCount = mountedSlots.filter((slot) => rigSlots[slot.id].locked).length;
  const nextSlot = ANATOMICAL_SLOTS.find((slot) => !rigSlots[slot.id].modelId);

  const activeSlotId: AnatomicalSlotId = selectedSlotId ?? nextSlot?.id ?? 'head';
  const activeSlotIdx = Math.max(0, ANATOMICAL_SLOTS.findIndex((s) => s.id === activeSlotId));
  const activeSlot = ANATOMICAL_SLOTS[activeSlotIdx] ?? ANATOMICAL_SLOTS[0];
  const activeAssignment = rigSlots[activeSlot.id];
  const activeModel = models.find((item) => item.id === activeAssignment.modelId);
  const activeRoleTitle = mode === 'shangyang' ? activeSlot.shangyangRoleTitle : activeSlot.roleTitle;

  const flowSlot = previewStep !== null ? mountedSlots[previewStep] : undefined;
  const previewSlotId = flowSlot?.id ?? hoveredSlotId ?? activeSlotId;
  const previewModel = models.find((item) => item.id === rigSlots[previewSlotId]?.modelId) ?? activeModel;

  const currentPresetName =
    activePresetId === ASSEMBLY_PRESET_ID
      ? '从头组装'
      : presets.find((p) => p.id === activePresetId)?.name ?? '自定义分工';

  const stageTitle =
    stage === 'hub' ? '分工中枢' : stage === 'presets' ? '方案选择' : '部位配置';

  const runtimeLabels: Record<string, string> = {
    running: '运行中',
    reviewing: '审查中',
    standby: '待命',
  };
  const activeStatusLabel =
    runtimeLabels[activeAssignment.runtimeStatus] ?? (activeModel ? '已就绪' : '待分配');

  const focusSlot = (slotId: AnatomicalSlotId) => {
    if (slotId !== activeSlot.id) {
      const targetIdx = ANATOMICAL_SLOTS.findIndex((s) => s.id === slotId);
      const dir: TransitionDir = targetIdx >= activeSlotIdx ? 'down' : 'up';
      onTriggerPoseWipe(dir);
    }
    setSelectedSlotId(slotId);
  };

  const assignWithFeedback = (slotId: AnatomicalSlotId, modelId: string) => {
    assignModelToSlot(slotId, modelId);
    setMountPulseKey((k) => k + 1);
    onTriggerPoseWipe('forward');
  };

  const activateSlot = (slotId: AnatomicalSlotId) => {
    if (pendingModel) {
      assignWithFeedback(slotId, pendingModel.id);
    } else {
      focusSlot(slotId);
    }
  };

  const stepSlot = (delta: number) => {
    const nextIdx = (activeSlotIdx + delta + ANATOMICAL_SLOTS.length) % ANATOMICAL_SLOTS.length;
    onTriggerPoseWipe(delta > 0 ? 'down' : 'up');
    setSelectedSlotId(ANATOMICAL_SLOTS[nextIdx].id);
  };

  const handleArcKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    stepSlot(event.key === 'ArrowDown' ? 1 : -1);
  };

  const handleDetailDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setOverDetailDrop(false);
    const sourceSlot = ANATOMICAL_SLOTS.find(
      (item) => item.id === event.dataTransfer.getData('application/x-frankenstein-slot'),
    );
    if (sourceSlot) {
      if (sourceSlot.id !== activeSlot.id) {
        swapSlots(sourceSlot.id, activeSlot.id);
        setMountPulseKey((k) => k + 1);
        onTriggerPoseWipe('forward');
      }
      return;
    }
    const modelId =
      event.dataTransfer.getData(MODEL_DRAG_TYPE) || event.dataTransfer.getData('text/plain');
    if (modelId) {
      assignWithFeedback(activeSlot.id, modelId);
    }
  };

  const handleMouseMove = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = (event.clientX - rect.left) / rect.width - 0.5;
    const ny = (event.clientY - rect.top) / rect.height - 0.5;
    setParallax({ x: Math.round(nx * -18), y: Math.round(ny * -14) });
  };

  const handleReturn = () => {
    if (stage === 'configure') onNavigateStage('presets', 'backward');
    else if (stage === 'presets') onNavigateStage('hub', 'backward');
  };

  const presetCards = [
    ...presets.map((p) => ({
      id: p.id,
      name: p.name,
      mode: p.mode,
      headModelId: p.assignments.head.modelId,
      execModelId: p.assignments.right_arm.modelId,
      reviewModelId: p.assignments.torso.modelId,
    })),
    {
      id: ASSEMBLY_PRESET_ID,
      name: '从头组装',
      mode,
      headModelId: null,
      execModelId: null,
      reviewModelId: null,
    },
  ];

  const hoveredPreset = presets.find((p) => p.id === hoveredPresetId);
  const visualMode = stage === 'presets' && hoveredPreset ? hoveredPreset.mode : mode;
  const currentShotId: CameraShotId = stage === 'configure' ? flowSlot?.id ?? activeSlotId : stage;
  const currentShotLabel = stage === 'hub' ? '托举' : stage === 'presets' ? '伸手' : SILHOUETTE_SHOTS[currentShotId].label;

  const headModel = models.find((item) => item.id === rigSlots.head.modelId);
  const hoveredPresetHeadModel = hoveredPreset
    ? models.find((item) => item.id === hoveredPreset.assignments.head.modelId)
    : undefined;
  const heroModel =
    stage === 'configure'
      ? (flowSlot ? previewModel : pendingModel ?? previewModel)
      : stage === 'presets'
        ? (hoveredPresetHeadModel ?? headModel)
        : headModel;

  return (
    <section
      className="rig-viewport du-stage"
      data-mode={visualMode}
      data-stage={stage}
      data-tinted={Boolean(heroModel)}
      aria-label="角色拓扑"
      onMouseMove={handleMouseMove}
      onMouseLeave={() => setParallax({ x: 0, y: 0 })}
    >
      <div className="du-ambient-bg" aria-hidden="true">
        <div className="du-grid-mesh" />
      </div>

      <HumanoidHeroFigure
        model={heroModel}
        mode={visualMode}
        stage={stage}
        shotId={currentShotId}
        transitionDir={transitionDir}
        transitionKey={transitionKey}
        parallax={parallax}
      />

      {stage !== 'presets' && (
        <div className="du-paper" aria-hidden="true">
          <RigSeal />
        </div>
      )}
      <div className="du-hud-bar">
        <div className="du-hud-crumb">
          <span className="du-hud-emblem" aria-hidden="true">
            <RigSeal />
          </span>
          <div className="du-hud-titles">
            <span className="du-hud-kicker">
              {flowSlot ? '流程预览 · 不调用模型' : currentPresetName}
            </span>
            <span className="du-hud-stage-name">
              {flowSlot && previewStep !== null ? (
                <span role="status">
                  {previewStep + 1} / {mountedSlots.length}　{mode === 'shangyang' ? flowSlot.shangyangRoleTitle : flowSlot.roleTitle}
                </span>
              ) : (
                <>
                  {stageTitle}
                  <span className="du-hud-shot">{currentShotLabel}</span>
                  <span className="du-hud-count tabular-nums">已装配 {mountedSlots.length} / 8</span>
                </>
              )}
            </span>
          </div>
        </div>

        <div className="du-hud-controls">
          <nav className="du-stage-tabs" aria-label="分工界面视图切换">
            {([
              ['hub', '总览'],
              ['presets', '方案选择'],
              ['configure', '部位分工'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className="du-stage-tab"
                aria-pressed={stage === id}
                onClick={() => onNavigateStage(id)}
              >
                {label}
              </button>
            ))}
          </nav>

          {stage !== 'hub' && (
            <button
              type="button"
              className="du-return-btn"
              title={stage === 'configure' ? '返回方案选择' : '返回总览'}
              aria-label={stage === 'configure' ? '返回方案选择' : '返回总览'}
              onClick={handleReturn}
            >
              <Undo2 size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {/* STAGE 1: HUB (总览) */}
      {stage === 'hub' && (
        <div className="du-stage-body du-hub-layout" data-dir={transitionDir} key="stage-hub">
          <div className="du-hub-panel">
            <div className="du-hub-eyebrow">
              <span className="du-hub-dot" aria-hidden="true" />
              <span>{currentPresetName}</span>
            </div>
            <h2 className="du-hub-title">
              {mode === 'shangyang' ? '桌面协同中枢' : '多模型分工中枢'}
            </h2>
            <p className="du-hub-desc">
              将不同擅长的模型分配到决策、规划、执行与盲审部位，按职责协同推进复杂任务。
            </p>

            <div className="du-hub-metrics">
              <div className="du-metric-tile du-metric-main">
                <RigSeal />
                <span className="du-metric-label">已装配角色</span>
                <strong className="du-metric-val tabular-nums">{mountedSlots.length}<small> / 8</small></strong>
              </div>
              <div className="du-metric-tile">
                <Coins aria-hidden="true" /><span className="du-metric-label">预估单轮开销</span>
                <strong className="du-metric-val tabular-nums" title={rigBasis + costCoverage(estimatedCost)}>{formatCost(estimatedCost)}</strong>
              </div>
              <div className="du-metric-tile">
                <Lock aria-hidden="true" /><span className="du-metric-label">锁定保护</span>
                <strong className="du-metric-val tabular-nums">{lockedCount} 部位</strong>
              </div>
              <div className="du-metric-tile du-metric-state">
                <span className="du-metric-label">当前状态</span>
                <strong className="du-metric-val">
                  {headModel ? '可启动对话' : '待分配主控'}
                </strong>
              </div>
            </div>

            <div className="du-hub-actions">
              <button
                type="button"
                className="du-btn-secondary"
                onClick={() => onNavigateStage('presets', 'forward')}
              >
                <Layers size={15} aria-hidden="true" />
                <span>选择预设方案</span>
              </button>
              <button
                type="button"
                className="du-btn-primary"
                onClick={() => onNavigateStage('configure', 'forward')}
              >
                <Compass size={15} aria-hidden="true" />
                <span>进入部位分工</span>
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* STAGE 2: PRESETS / MODE SELECTION (方案选择) */}
      {stage === 'presets' && (
        <div className="du-stage-body du-presets-layout" data-dir={transitionDir} key="stage-presets">
          <div className="du-preset-column">
            <div className="du-preset-heading">
              <h2>选择分工方案</h2>
              <p>{presets.length ? '选择一套预设组合快速进入部位微调，或从空白画布自由组装。' : '当前目录没有匹配的预设，可从空白画布开始组装。'}</p>
            </div>

            <div className="du-preset-list" role="group" aria-label="分工方案">
              {presetCards.map((card, idx) => {
                const meta = PRESET_DESCRIPTIONS[card.id] ?? PRESET_DESCRIPTIONS[ASSEMBLY_PRESET_ID];
                const isCurrent = activePresetId === card.id;
                const previewModels = [card.headModelId, card.execModelId, card.reviewModelId]
                  .map((id) => models.find((m) => m.id === id))
                  .filter((m): m is NonNullable<typeof m> => Boolean(m));

                return (
                  <button
                    key={card.id}
                    type="button"
                    aria-pressed={isCurrent}
                    title={meta.summary}
                    className="du-preset-card"
                    data-active={isCurrent}
                    style={{ '--card-idx': idx } as CSSProperties}
                    onMouseEnter={() => setHoveredPresetId(card.id)}
                    onMouseLeave={() => setHoveredPresetId(null)}
                    onFocus={() => setHoveredPresetId(card.id)}
                    onBlur={() => setHoveredPresetId(null)}
                    onClick={() => onSelectPreset(card.id)}
                  >
                    <span className="du-preset-emblem" aria-hidden="true">
                      <RigSeal emblem={meta.emblem} />
                    </span>

                    <span className="du-preset-content">
                      <span className="du-preset-top">
                        <span className="du-preset-name">{card.name}</span>
                        <span className="du-preset-tag">{meta.tag}</span>
                      </span>
                      <span className="du-preset-summary">{meta.summary}</span>
                      {previewModels.length > 0 && (
                        <span className="du-preset-chips">
                          {previewModels.map((m) => (
                            <span key={m.id} className="du-preset-chip">
                              <span>{m.name}</span>
                            </span>
                          ))}
                        </span>
                      )}
                    </span>

                    <ArrowRight size={15} className="du-preset-arrow" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* STAGE 3: MULTI-STEP ANATOMICAL POSE CONFIG (部位分工) */}
      {stage === 'configure' && (
        <div className="du-stage-body du-configure-layout" data-dir={transitionDir} key="stage-configure">
          {/* Left Curved Arc Rail */}
          <div
            className="du-arc-rail"
            role="group"
            aria-label="八部位分工弧形轨道"
            onKeyDown={handleArcKeyDown}
          >
            <svg className="du-arc-track-svg" viewBox="0 0 90 520" preserveAspectRatio="none" aria-hidden="true">
              <path
                d="M 28 24 Q 76 260 28 496"
                className="du-arc-track-main"
                fill="none"
              />
              <path
                d="M 22 44 Q 66 260 22 476"
                className="du-arc-track-sub"
                fill="none"
              />
            </svg>

            <div className="du-arc-list">
              {ANATOMICAL_SLOTS.map((slot, index) => (
                <div
                  key={slot.id}
                  className="du-arc-item-wrap"
                  style={{ '--node-idx': index } as CSSProperties}
                >
                  <SlotCallout
                    slot={slot}
                    index={index}
                    assignment={rigSlots[slot.id]}
                    model={models.find((model) => model.id === rigSlots[slot.id].modelId)}
                    mode={mode}
                    isSelected={activeSlot.id === slot.id}
                    previewing={flowSlot?.id === slot.id}
                    isNextTarget={nextSlot?.id === slot.id}
                    onActivate={activateSlot}
                    onHover={setHoveredSlotId}
                    onDropModel={assignWithFeedback}
                    onSwap={(from, to) => {
                      swapSlots(from, to);
                      setMountPulseKey((k) => k + 1);
                      onTriggerPoseWipe('forward');
                    }}
                  />
                </div>
              ))}
            </div>
          </div>

          {/* Right Tactical Detail & Binding Panel */}
          <div className="du-detail-column">
            <div
              key={activeSlot.id}
              className="du-detail-panel"
              data-dir={transitionDir}
              data-drag-over={overDetailDrop}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = event.dataTransfer.effectAllowed === 'move' ? 'move' : 'copy';
                setOverDetailDrop(true);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  setOverDetailDrop(false);
                }
              }}
              onDrop={handleDetailDrop}
            >
              <div className="du-detail-header du-stagger-1">
                <div className="du-detail-title-row">
                  <span className="du-detail-numeral">{ROMAN_NUMERALS[activeSlotIdx]}</span>
                  <div>
                    <div className="du-detail-part">{activeSlot.anatomyLabel}</div>
                    <h2 className="du-detail-role">{activeRoleTitle}</h2>
                  </div>
                </div>
                <span
                  className="du-detail-status"
                  data-mounted={Boolean(activeModel)}
                  data-running={
                    activeAssignment.runtimeStatus === 'running' ||
                    activeAssignment.runtimeStatus === 'reviewing'
                  }
                >
                  {activeStatusLabel}
                </span>
              </div>

              <div className="du-detail-io du-stagger-2">
                <div>
                  <span className="du-io-tag">输入</span>
                  <p>{activeSlot.typicalInput}</p>
                </div>
                <div>
                  <span className="du-io-tag">产出</span>
                  <p>{activeSlot.typicalOutput}</p>
                </div>
              </div>

              {/* Assigned Model Card or Empty Dropzone */}
              {activeModel ? (
                <div className="du-model-card du-stagger-3" key={`model-${activeModel.id}-${mountPulseKey}`}>
                  <div className="du-model-card-head">
                    <span className="du-model-icon-wrap">
                      <ProviderBrandIcon
                        providerId={activeModel.providerId}
                        modelId={activeModel.modelId}
                        name={activeModel.name}
                        className="size-5 shrink-0"
                      />
                    </span>
                    <div className="du-model-info">
                      <strong title={activeModel.name}>{activeModel.name}</strong>
                      <span>
                        {activeModel.providerName} · {Math.round(activeModel.effectiveContextTokens / 1000)}K 上下文
                      </span>
                    </div>
                    <button
                      type="button"
                      className="du-inline-btn"
                      onClick={() =>
                        pendingModel ? assignWithFeedback(activeSlot.id, pendingModel.id) : onChooseModel()
                      }
                    >
                      {pendingModel ? `换为 ${pendingModel.name}` : '更换模型'}
                    </button>
                  </div>

                  <div className="du-model-telemetry tabular-nums">
                    <span>
                      {priceLabel(activeModel, true)}
                    </span>
                  </div>

                  <div className="du-model-controls">
                    <label className="du-backup-select">
                      <span>备用模型</span>
                      <select
                        className="select-clean"
                        aria-label={`${activeRoleTitle}面板备用模型`}
                        value={activeAssignment.backupModelId ?? ''}
                        onChange={(event) => assignBackupModel(activeSlot.id, event.target.value || null)}
                      >
                        <option value="">无</option>
                        {models
                          .filter((item) => item.id !== activeModel.id)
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
                      className="du-icon-chip"
                      aria-pressed={activeAssignment.locked}
                      title={activeAssignment.locked ? '已锁定，点击解锁' : '点击锁定模型'}
                      onClick={() => toggleSlotLock(activeSlot.id)}
                    >
                      {activeAssignment.locked ? <Lock size={13} /> : <Unlock size={13} />}
                      <span>{activeAssignment.locked ? '已锁' : '锁定'}</span>
                    </button>

                    <button
                      type="button"
                      className="du-icon-chip du-icon-danger"
                      title="移除此部位模型"
                      onClick={() => clearSlot(activeSlot.id)}
                    >
                      <X size={13} />
                      <span>移除</span>
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="du-empty-dropcard du-stagger-3"
                  data-ready={Boolean(pendingModel)}
                  onClick={() =>
                    pendingModel ? assignWithFeedback(activeSlot.id, pendingModel.id) : onChooseModel()
                  }
                >
                  <span className="du-empty-orb">
                    <Plus size={20} strokeWidth={1.6} aria-hidden="true" />
                  </span>
                  <span className="du-empty-title">
                    {pendingModel
                      ? `点击立即分配 ${pendingModel.name}`
                      : models.length ? `请选择 ${activeRoleTitle} 模型` : '连接模型服务'}
                  </span>
                  <span className="du-empty-sub">
                    {models.length ? '从右侧模型目录拖入此处，或点击打开目录挑选' : '在模型设置中连接服务商，同步或添加模型'}
                  </span>
                </button>
              )}

              {/* Multi-step Prev/Next Body-Part Pose & Camera Navigation */}
              <div className="du-stepper-row du-stagger-4">
                <button
                  type="button"
                  className="du-step-btn"
                  onClick={() => stepSlot(-1)}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                  <span>上一部位</span>
                </button>
                <span className="du-step-progress tabular-nums">
                  步骤 {activeSlotIdx + 1} / {ANATOMICAL_SLOTS.length}
                </span>
                <button
                  type="button"
                  className="du-step-btn"
                  onClick={() => stepSlot(1)}
                >
                  <span>下一部位</span>
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>

              {/* Bottom Mounted Team Strip */}
              <div className="du-team-footer du-stagger-4">
                <div className="du-team-strip">
                  <span className="du-team-label">当前阵容</span>
                  <div className="du-team-avatars">
                    {ANATOMICAL_SLOTS.map((slot, idx) => {
                      const m = models.find((item) => item.id === rigSlots[slot.id].modelId);
                      const role = mode === 'shangyang' ? slot.shangyangRoleTitle : slot.roleTitle;
                      return (
                        <button
                          key={slot.id}
                          type="button"
                          className="du-team-avatar"
                          data-active={activeSlot.id === slot.id}
                          data-mounted={Boolean(m)}
                          style={m ? ({ '--slot-accent': m.accentColor } as CSSProperties) : undefined}
                          title={`${ROMAN_NUMERALS[idx]} · ${role}${m ? `：${m.name}` : '（未分配）'}`}
                          onClick={() => focusSlot(slot.id)}
                        >
                          {m ? (
                            <ProviderBrandIcon
                              providerId={m.providerId}
                              modelId={m.modelId}
                              name={m.name}
                              className="size-3.5 shrink-0"
                            />
                          ) : (
                            <span>{ROMAN_NUMERALS[idx]}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="du-launch-row">
                  <span className="du-cost-badge tabular-nums" title={rigBasis + costCoverage(estimatedCost)}>
                    预估 {formatCost(estimatedCost)}/轮
                  </span>
                  <button
                    type="button"
                    className="du-btn-primary du-launch-btn"
                    disabled={!models.some(m => m.id === rigSlots.head.modelId)}
                    onClick={onStartChat}
                  >
                    <span>启动协同对话</span>
                    <ArrowRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>

            <p className="du-stage-hint" aria-live="polite">
              {pendingModel
                ? `点击左侧任意部位以分配 ${pendingModel.name}`
                : '拖动角色可互换模型'}
            </p>
          </div>
        </div>
      )}

      {transitioning && (
        <div className="du-wipe-overlay" data-dir={transitionDir} key={transitionKey} aria-hidden="true" />
      )}
    </section>
  );
}
