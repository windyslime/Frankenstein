import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASSEMBLY_PRESET_ID,
  CUSTOM_PRESET_ID,
  availablePresets,
  buildAssignmentsFromPreset,
  createEmptyRig,
  RIG_PRESETS,
} from '../data/anatomicalSlots';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { cleanSlots } from '../data/legacyData';
import { CandidateModelSidebar } from '../features/rig-studio/CandidateModelSidebar';
import { RigStudioPage } from '../features/rig-studio/RigStudioPage';
import { IdleLayer, createPose, type ClipData } from '../features/rig-studio/character/pose';
import { MODEL_CHARACTERS } from '../features/rig-studio/modelCharacters';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_MODELS } from './models';

const connectedProviders = () =>
  INITIAL_PROVIDERS.map((p) => ({ ...p, status: 'connected' as const, hasSecret: true }));

function resetRigState() {
  localStorage.clear();
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    activeNav: 'rig',
    mode: 'frankenstein',
    theme: 'light',
    onboardingCompleted: true,
    providers: connectedProviders(),
    models: INITIAL_MODELS,
    activePresetId: RIG_PRESETS[0].id,
    rigSlots: buildAssignmentsFromPreset(RIG_PRESETS[0]),
    selectedCandidateModelId: null,
    selectedSlotId: 'head',
    activeTaskId: 'task-1',
    nextCoordinators: {},
  });
}

describe('Rig Studio store and data regressions', () => {
  beforeEach(resetRigState);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('deleteProvider clears dangling modelId, backupModelId, locked, candidate selection, coordinators, and preset', () => {
    const slots = buildAssignmentsFromPreset(RIG_PRESETS[0]);
    slots.head.locked = true;
    slots.eyes.backupModelId = 'claude-opus-4-6';
    useAppStore.setState({
      rigSlots: slots,
      selectedCandidateModelId: 'claude-opus-4-6',
      nextCoordinators: { 'task-1': 'claude-opus-4-6', 'task-2': 'deepseek-chat' },
    });

    act(() => useAppStore.getState().deleteProvider('anthropic'));
    const next = useAppStore.getState();

    expect(next.rigSlots.head.modelId).toBeNull();
    expect(next.rigSlots.head.locked).toBe(false);
    expect(next.rigSlots.head.backupModelId).toBeNull();
    expect(next.rigSlots.eyes.backupModelId).toBeNull();
    expect(next.selectedCandidateModelId).toBeNull();
    expect(next.nextCoordinators['task-1']).toBeUndefined();
    expect(next.nextCoordinators['task-2']).toBe('deepseek-chat');
    expect(next.activePresetId).toBe(CUSTOM_PRESET_ID);
  });

  it('mode switch preserves customized/locked rigSlots and RigStudioPage displays 自定义分工', async () => {
    const user = userEvent.setup();
    act(() => {
      useAppStore.getState().assignModelToSlot('head', 'deepseek-chat');
      useAppStore.getState().toggleSlotLock('eyes');
    });
    const before = structuredClone(useAppStore.getState().rigSlots);

    render(<RigStudioPage />);
    const select = screen.getByRole('combobox', { name: '选择预设分工' }) as HTMLSelectElement;
    expect(select.value).toBe(CUSTOM_PRESET_ID);
    expect(screen.getByRole('option', { name: '自定义分工' })).toBeDisabled();

    act(() => useAppStore.getState().setMode('shangyang'));
    expect(useAppStore.getState().rigSlots).toEqual(before);
    expect(useAppStore.getState().activePresetId).toBe(CUSTOM_PRESET_ID);
    expect((screen.getByRole('combobox', { name: '选择预设分工' }) as HTMLSelectElement).value).toBe(CUSTOM_PRESET_ID);
    await user.click(screen.getByRole('button', { name: '总览' }));
    expect(screen.getAllByText('自定义分工').length).toBeGreaterThanOrEqual(2);
  });

  it('swapSlots swaps runtimeStatus and usedContextTokens', () => {
    const slots = buildAssignmentsFromPreset(RIG_PRESETS[0]);
    slots.head = { ...slots.head, runtimeStatus: 'running', usedContextTokens: 12345 };
    slots.eyes = { ...slots.eyes, runtimeStatus: 'reviewing', usedContextTokens: 6789 };
    useAppStore.setState({ rigSlots: slots });

    act(() => useAppStore.getState().swapSlots('head', 'eyes'));
    const next = useAppStore.getState().rigSlots;
    expect(next.head.runtimeStatus).toBe('reviewing');
    expect(next.head.usedContextTokens).toBe(6789);
    expect(next.eyes.runtimeStatus).toBe('running');
    expect(next.eyes.usedContextTokens).toBe(12345);
  });

  it('cleanSlots survives missing slot keys', () => {
    const partial = createEmptyRig() as Partial<ReturnType<typeof createEmptyRig>>;
    delete partial.legs;
    delete partial.torso;
    const cleaned = cleanSlots(partial as ReturnType<typeof createEmptyRig>);
    expect(cleaned.legs.modelId).toBeNull();
    expect(cleaned.torso.locked).toBe(false);
  });

  it('availablePresets resolves provider-prefixed model IDs', () => {
    const prefixed = INITIAL_MODELS.map((m) => ({
      ...m,
      id: `${m.providerId}:prefixed-${m.id}`,
      modelId: `vendor/${m.id === 'codex-local-cli' ? 'codex-local-cli' : m.modelId}`,
    }));
    const presets = availablePresets(prefixed);
    expect(presets.length).toBeGreaterThan(0);
    expect(presets[0].assignments.head.modelId).toBe('anthropic:prefixed-claude-opus-4-6');
    expect(presets[0].assignments.right_arm.modelId).toBe('openai:prefixed-gpt-5-2-codex');
  });
});

describe('Rig Studio UI interaction regressions', () => {
  beforeEach(resetRigState);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('shows unavailable recovery controls with unlock and remove buttons', async () => {
    const user = userEvent.setup();
    const slots = createEmptyRig();
    slots.head = {
      ...slots.head,
      modelId: 'removed-model-id',
      locked: true,
    };
    useAppStore.setState({
      rigSlots: slots,
      activePresetId: CUSTOM_PRESET_ID,
      selectedSlotId: 'head',
    });

    render(<RigStudioPage />);
    expect(screen.getAllByText('不可用 / 已下线').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('button', { name: '清空' })).toBeEnabled();

    const inspector = screen.getByRole('contentinfo', { name: '当前部位设置' });
    await user.click(inspector.querySelector('button[aria-label="解锁主控"]')!);
    expect(useAppStore.getState().rigSlots.head.locked).toBe(false);

    await user.click(inspector.querySelector('button[aria-label="移除主控模型"]')!);
    expect(useAppStore.getState().rigSlots.head.modelId).toBeNull();
  });

  it('CandidateModelSidebar catches addModel errors inline, keeps locked slot, and resets modal when hidden', async () => {
    const user = userEvent.setup();
    const addModelSpy = vi.fn(() => {
      throw new Error('模型 ID 重复');
    });
    const slots = buildAssignmentsFromPreset(RIG_PRESETS[0]);
    slots.head.locked = true;
    const initialHead = slots.head.modelId;
    useAppStore.setState({ rigSlots: slots, selectedSlotId: 'head', addModel: addModelSpy });

    const { rerender } = render(
      <CandidateModelSidebar open searchRef={{ current: null }} onSelectModel={() => {}} />,
    );

    await user.click(screen.getByRole('button', { name: '添加可用模型' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.closest('aside')).toBeNull();

    // Whitespace-only input reports validation error inline.
    await user.type(screen.getByLabelText('模型名称'), '   ');
    await user.type(screen.getByLabelText('Model ID'), '   ');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByRole('alert')).toHaveTextContent('请输入模型名称');

    await user.clear(screen.getByLabelText('模型名称'));
    await user.type(screen.getByLabelText('模型名称'), 'Test Model');
    await user.clear(screen.getByLabelText('Model ID'));
    await user.type(screen.getByLabelText('Model ID'), 'test-model');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByRole('alert')).toHaveTextContent('模型 ID 重复');

    // Closing the sidebar closes and resets the modal.
    rerender(<CandidateModelSidebar open={false} searchRef={{ current: null }} onSelectModel={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    // Switching provider clears Model ID; valid submit never overwrites a locked slot.
    const createdModel = {
      ...INITIAL_MODELS[0],
      id: 'new-model-id',
      name: 'Fresh Model',
      modelId: 'fresh-model',
    };
    act(() => {
      useAppStore.setState({ addModel: vi.fn(() => createdModel) });
    });
    rerender(<CandidateModelSidebar open searchRef={{ current: null }} onSelectModel={() => {}} />);
    await user.click(screen.getByRole('button', { name: '添加可用模型' }));
    await user.type(screen.getByLabelText('Model ID'), 'stale-id');
    await user.selectOptions(screen.getByLabelText('服务商'), 'openai');
    expect((screen.getByLabelText('Model ID') as HTMLInputElement).value).toBe('');
    await user.type(screen.getByLabelText('模型名称'), 'Fresh Model');
    await user.type(screen.getByLabelText('Model ID'), 'fresh-model');
    await user.click(screen.getByRole('button', { name: '保存' }));
    expect(useAppStore.getState().rigSlots.head.modelId).toBe(initialHead);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('clears hoveredPresetId on stage transition, avoids stale hover preview, clears drag highlights, and keeps focus', async () => {
    const user = userEvent.setup();
    const slots = buildAssignmentsFromPreset(RIG_PRESETS[0]);
    slots.eyes = { ...slots.eyes, modelId: null };
    useAppStore.setState({ rigSlots: slots, selectedSlotId: 'head', activePresetId: RIG_PRESETS[0].id });

    render(<RigStudioPage />);
    const hero = screen.getByTestId('rig-hero-figure');

    // Hovering an unassigned slot must NOT keep the previous slot's model character.
    fireEvent.mouseEnter(screen.getByTestId('hud-card-eyes'));
    expect(hero).toHaveAttribute('data-character', 'none');
    fireEvent.mouseLeave(screen.getByTestId('hud-card-eyes'));
    expect(hero).toHaveAttribute('data-character', 'claude');

    // dragEnd clears drop target highlight.
    const chestCard = screen.getByTestId('hud-card-chest');
    const dataTransfer = {
      types: ['application/x-frankenstein-model'],
      effectAllowed: 'copy',
      dropEffect: 'copy',
      getData: () => 'claude-opus-4-6',
    };
    fireEvent.dragOver(chestCard, { dataTransfer });
    expect(chestCard).toHaveAttribute('data-drop-target', 'true');
    fireEvent.dragEnd(chestCard);
    expect(chestCard).toHaveAttribute('data-drop-target', 'false');

    // ArrowDown moves DOM focus to the next arc node.
    const headCard = screen.getByTestId('hud-card-head');
    headCard.focus();
    fireEvent.keyDown(headCard, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('hud-card-eyes'));

    // Next button remains focused after advancing slots.
    const nextBtn = screen.getByRole('button', { name: '下一部位' });
    nextBtn.focus();
    await user.click(nextBtn);
    expect(document.activeElement).toBe(nextBtn);

    // Leaving presets clears hoveredPresetId so mode preview doesn't stick.
    await user.click(screen.getByRole('button', { name: '方案选择' }));
    const shangyangPreset = screen.getByRole('button', { name: /商鞅/ });
    fireEvent.mouseEnter(shangyangPreset);
    expect(hero.closest('.du-stage')).toHaveAttribute('data-mode', 'shangyang');
    await user.click(screen.getByRole('button', { name: '部位分工' }));
    expect(hero.closest('.du-stage')).toHaveAttribute('data-mode', 'frankenstein');
  });

  it('keeps clear button disabled only when no primary or backup exists', () => {
    const slots = createEmptyRig();
    slots.eyes.backupModelId = 'deepseek-chat';
    useAppStore.setState({ rigSlots: slots, activePresetId: ASSEMBLY_PRESET_ID });
    render(<RigStudioPage />);
    expect(screen.getByRole('button', { name: '清空' })).toBeEnabled();
  });
});

describe('IdleLayer and ModelCharacterRenderer regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('IdleLayer.apply(t, pose, 0) preserves bone rotations unchanged', () => {
    const clip: ClipData = {
      name: 'idle',
      duration: 1,
      loop: true,
      fps: 1,
      frames: 2,
      bones: 2,
      rotations: new Float32Array([
        0, 0, 0, 1, 0, 0.5, 0, Math.sqrt(0.75),
        0, 0.70710677, 0, 0.70710677, 0, -0.5, 0, Math.sqrt(0.75),
      ]),
      hips: new Float32Array([0, 0, 0, 0, 0.05, 0]),
    };
    const base = createPose(2);
    base.rotations.set([0, 0, 0, 1, 0, 0, 0, 1]);

    const pose = createPose(2);
    const original = [0.1, -0.2, 0.3, Math.sqrt(1 - 0.14), 0, 0, 0, -1];
    pose.rotations.set(original);
    pose.hips.set([1, 2, 3]);

    const layer = new IdleLayer(clip, base);
    layer.apply(0.5, pose, 0);

    for (let i = 0; i < original.length; i++) {
      expect(pose.rotations[i]).toBeCloseTo(original[i], 6);
    }
    expect(Array.from(pose.hips)).toEqual([1, 2, 3]);
  });

  it('ModelCharacterRenderer retries after a failed fetch instead of sticking on this.character', async () => {
    vi.resetModules();
    vi.doMock('three', async (importOriginal) => ({
      ...(await importOriginal<typeof import('three')>()),
      WebGLRenderer: class {
        shadowMap = { enabled: false };
        setClearColor() {}
        clearDepth() {}
        setPixelRatio() {}
        setRenderTarget() {}
        setSize() {}
        getContext() { return { isContextLost: () => false }; }
        render() {}
        dispose() {}
        forceContextLoss() {}
      },
    }));
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) });
    vi.stubGlobal('fetch', fetchMock);

    const { ModelCharacterRenderer } = await import('../features/rig-studio/modelCharacterRenderer');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const canvas = document.createElement('canvas');
    Object.defineProperties(canvas, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
    const onReady = vi.fn();
    const renderer = new ModelCharacterRenderer(canvas, onReady);

    await renderer.setCharacter('claude');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(MODEL_CHARACTERS.claude.url, expect.any(Object));

    // Second call with the same ID must retry because the first failed.
    await renderer.setCharacter('claude');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    renderer.dispose();
    warnSpy.mockRestore();
  });
});
