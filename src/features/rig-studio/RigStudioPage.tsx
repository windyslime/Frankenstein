import { ArrowRight, ChevronDown, PanelRight, Play, RotateCcw, Square } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { ConfirmDangerDialog } from '../../components/ui/ConfirmDangerDialog';
import { ANATOMICAL_SLOTS, ASSEMBLY_PRESET_ID, availablePresets } from '../../data/anatomicalSlots';
import { useAppStore, useAvailableModels } from '../../store/useAppStore';
import { CandidateModelSidebar } from './CandidateModelSidebar';
import type { RigStage, TransitionDir } from './silhouetteMotion';
import { HumanoidPuzzleCanvas } from './HumanoidPuzzleCanvas';
import { SlotInspectorBar } from './SlotInspectorBar';

function isCatalogDocked() {
  return window.matchMedia?.('(min-width: 1000px)').matches ?? window.innerWidth >= 1000;
}

const STAGE_ORDER: Record<RigStage, number> = { hub: 0, presets: 1, configure: 2 };

export function RigStudioPage() {
  const models = useAvailableModels();
  const presets = availablePresets(models);
  const rigSlots = useAppStore((s) => s.rigSlots);
  const activePresetId = useAppStore((s) => s.activePresetId);
  const diagnosticsRunning = useAppStore((s) => s.diagnosticsRunning);
  const applyRigPreset = useAppStore((s) => s.applyRigPreset);
  const clearAllSlots = useAppStore((s) => s.clearAllSlots);
  const setDiagnosticsState = useAppStore((s) => s.setDiagnosticsState);
  const stepDiagnosticsTick = useAppStore((s) => s.stepDiagnosticsTick);
  const setActiveNav = useAppStore((s) => s.setActiveNav);

  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(isCatalogDocked);
  const [stage, setStage] = useState<RigStage>('configure');
  const [transitioning, setTransitioning] = useState(false);
  const [transitionKey, setTransitionKey] = useState(0);
  const [transitionDir, setTransitionDir] = useState<TransitionDir>('forward');

  const [click, setClick] = useState<{ x: number; y: number; id: number } | null>(null);
  const flash = (event: MouseEvent<HTMLElement>) => {
    const button = (event.target as Element).closest('button');
    if (!button || button.disabled || !event.currentTarget.contains(button)) return;
    const area = event.currentTarget.getBoundingClientRect();
    const key = button.getBoundingClientRect();
    const x = (event.detail ? event.clientX : key.left + key.width / 2) - area.left;
    const y = (event.detail ? event.clientY : key.top + key.height / 2) - area.top;
    setClick((last) => ({ x, y, id: (last?.id ?? 0) + 1 }));
  };

  const catalogTrigger = useRef<HTMLButtonElement>(null);
  const catalogSearch = useRef<HTMLInputElement>(null);
  const transitionTimer = useRef<number | null>(null);

  useEffect(() => {
    if (!diagnosticsRunning) return;
    const timer = window.setInterval(stepDiagnosticsTick, 480);
    return () => window.clearInterval(timer);
  }, [diagnosticsRunning, stepDiagnosticsTick]);

  useEffect(() => {
    return () => {
      if (transitionTimer.current !== null) {
        window.clearTimeout(transitionTimer.current);
      }
    };
  }, []);

  const triggerWipe = useCallback((dir: TransitionDir = 'forward') => {
    setTransitionDir(dir);
    setTransitionKey((k) => k + 1);
    setTransitioning(true);
    if (transitionTimer.current !== null) {
      window.clearTimeout(transitionTimer.current);
    }
    transitionTimer.current = window.setTimeout(() => {
      setTransitioning(false);
      transitionTimer.current = null;
    }, 520);
  }, []);

  const handleNavigateStage = useCallback(
    (next: RigStage, explicitDir?: TransitionDir) => {
      if (next === stage) return;
      const dir =
        explicitDir ?? (STAGE_ORDER[next] >= STAGE_ORDER[stage] ? 'forward' : 'backward');
      triggerWipe(dir);
      setStage(next);
    },
    [stage, triggerWipe],
  );

  const mounted = ANATOMICAL_SLOTS.filter(slot => models.some(m => m.id === rigSlots[slot.id].modelId));
  const estTurnCny = mounted.reduce((cost, slot) => {
    const model = models.find((item) => item.id === rigSlots[slot.id].modelId);
    return cost + (model ? (model.inputPricePer1M * 0.008 + model.outputPricePer1M * 0.0015) / 10 : 0);
  }, 0);

  const handleSelectPreset = useCallback(
    (presetId: string) => {
      if (presetId === ASSEMBLY_PRESET_ID && mounted.length > 0) {
        setClearDialogOpen(true);
        return;
      }
      applyRigPreset(presetId);
      triggerWipe('forward');
      setStage('configure');
    },
    [applyRigPreset, mounted.length, triggerWipe],
  );

  return (
    <main className="rig-workspace" onClickCapture={flash}>
      {click && (
        <span
          aria-hidden="true"
          className="du-click"
          key={click.id}
          style={{ left: click.x, top: click.y }}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setClick(null);
          }}
        >
          <i />
        </span>
      )}
      <header className="workspace-toolbar rig-toolbar">
        <div className="toolbar-title">
          <h1>分工</h1>
          {presets.length > 0 && <label className="toolbar-select">
            <select
              className="select-clean"
              aria-label="选择预设分工"
              value={activePresetId}
              onChange={(event) => handleSelectPreset(event.target.value)}
            >
              <option value={ASSEMBLY_PRESET_ID}>从头组装</option>
              {presets.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </select>
            <ChevronDown size={14} aria-hidden="true" />
          </label>}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="chrome-button"
            disabled={!mounted.length}
            aria-pressed={diagnosticsRunning}
            onClick={() => {
              if (!diagnosticsRunning && stage !== 'configure') {
                handleNavigateStage('configure', 'forward');
              }
              setDiagnosticsState(!diagnosticsRunning, diagnosticsRunning ? 0 : 1);
            }}
          >
            {diagnosticsRunning ? <Square size={14} /> : <Play size={14} />}
            <span>{diagnosticsRunning ? '停止试运行' : '试运行'}</span>
          </button>
          <button
            type="button"
            className="chrome-button clear-rig-button"
            disabled={!mounted.length}
            title="清空分工"
            onClick={() => setClearDialogOpen(true)}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>清空</span>
          </button>
          <button
            type="button"
            className="chrome-button primary-button"
            disabled={!models.some(m => m.id === rigSlots.head.modelId)}
            onClick={() => setActiveNav('workbench')}
          >
            去对话 <ArrowRight size={15} aria-hidden="true" />
          </button>
          <span className="toolbar-divider" aria-hidden="true" />
          <button
            type="button"
            className="chrome-button icon-button"
            ref={catalogTrigger}
            aria-label="可用模型目录"
            aria-controls="rig-model-catalog"
            aria-expanded={catalogOpen}
            title={catalogOpen ? '收起模型目录' : '打开模型目录'}
            onClick={() => setCatalogOpen((open) => !open)}
          >
            <PanelRight size={17} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="rig-editor">
        <HumanoidPuzzleCanvas
          stage={stage}
          transitioning={transitioning}
          transitionKey={transitionKey}
          transitionDir={transitionDir}
          estimatedCost={estTurnCny}
          onNavigateStage={handleNavigateStage}
          onTriggerPoseWipe={triggerWipe}
          onSelectPreset={handleSelectPreset}
          onChooseModel={() => {
            if (!models.length) {
              setActiveNav('providers');
              return;
            }
            setCatalogOpen(true);
            requestAnimationFrame(() => catalogSearch.current?.focus());
          }}
          onStartChat={() => setActiveNav('workbench')}
        />
        <CandidateModelSidebar
          searchRef={catalogSearch}
          open={catalogOpen}
          onSelectModel={() => {
            if (stage !== 'configure') {
              handleNavigateStage('configure', 'forward');
            }
            if (isCatalogDocked()) return;
            setCatalogOpen(false);
            catalogTrigger.current?.focus();
          }}
        />
      </div>
      {mounted.length > 0 && <SlotInspectorBar estimatedCost={estTurnCny} />}
      <ConfirmDangerDialog
        open={clearDialogOpen}
        title="清空当前全部分工？"
        consequence="清空已组装的部位后，将从决策模型开始重新组装。模型目录中的配置仍可继续使用。"
        confirmLabel="清空"
        onConfirm={() => {
          clearAllSlots();
          setClearDialogOpen(false);
          triggerWipe('backward');
          setStage('configure');
        }}
        onCancel={() => setClearDialogOpen(false)}
      />
    </main>
  );
}
