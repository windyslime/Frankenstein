import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelPriceFields, validatePrices } from '../components/ui/ModelPriceFields';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { BenchmarksPage } from '../features/benchmarks/BenchmarksPage';
import { OnboardingPage } from '../features/onboarding/OnboardingPage';
import { ProvidersPage } from '../features/providers/ProvidersPage';
import { formatCny } from '../services/pricing';
import { useAppStore } from '../store/useAppStore';
import type { BenchmarkRow, ModelSkillSummary, ProviderConfig } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

describe('Provider interaction regressions', () => {
  it('assigns unique default apiKeyRef values and blocks blank or duplicate refs', () => {
    const first = { ...INITIAL_PROVIDERS[0], id: 'p1', name: 'P1', apiKeyRef: 'KEYCHAIN://CUSTOM_ONE' };
    useAppStore.setState({ providers: [first], models: [], backendConnected: false });
    render(<ProvidersPage />);

    fireEvent.click(screen.getByRole('button', { name: '添加' }));
    let dialog = within(screen.getByRole('dialog'));
    const refA = (dialog.getByLabelText('钥匙串引用名') as HTMLInputElement).value;
    expect(refA).toMatch(/^KEYCHAIN:\/\/CUSTOM_/);
    fireEvent.click(dialog.getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getByRole('button', { name: '添加' }));
    dialog = within(screen.getByRole('dialog'));
    const keyInput = dialog.getByLabelText('钥匙串引用名') as HTMLInputElement;
    expect(keyInput.value).not.toBe(refA);

    fireEvent.change(dialog.getByLabelText('服务商名称'), { target: { value: 'New Co' } });
    fireEvent.change(keyInput, { target: { value: '   ' } });
    expect(dialog.getByRole('alert')).toHaveTextContent('钥匙串引用名');
    expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();

    // Normalized duplicate (ENV:// + lowercase)
    fireEvent.change(keyInput, { target: { value: 'env://custom_one' } });
    expect(dialog.getByRole('alert')).toHaveTextContent('已被其他服务商使用');
    expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();

    fireEvent.change(keyInput, { target: { value: 'KEYCHAIN://UNIQUE_TWO' } });
    fireEvent.click(dialog.getByRole('button', { name: '保存' }));
    expect(useAppStore.getState().providers.map((p) => p.apiKeyRef)).toEqual([
      'KEYCHAIN://CUSTOM_ONE',
      'KEYCHAIN://UNIQUE_TWO',
    ]);
  });

  it('validates non-WorkBuddy URLs against invalid schemes, credentials, and sensitive query params', () => {
    useAppStore.setState({ providers: [INITIAL_PROVIDERS[0]], models: [], backendConnected: false });
    render(<ProvidersPage />);
    fireEvent.click(screen.getByRole('button', { name: '添加' }));
    const dialog = within(screen.getByRole('dialog'));
    const baseInput = dialog.getByLabelText('Base URL');

    for (const badUrl of [
      'ftp://example.com/v1',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?api_key=secret123',
    ]) {
      fireEvent.change(baseInput, { target: { value: badUrl } });
      expect(dialog.getByRole('alert')).toBeInTheDocument();
      expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
    }

    fireEvent.change(baseInput, { target: { value: 'https://api.example.com/v1' } });
    expect(dialog.queryByRole('alert')).toBeNull();
    expect(dialog.getByRole('button', { name: '保存' })).toBeEnabled();
  });

  it('ignores stale testProviderConnection failure after a newer success', async () => {
    const provider: ProviderConfig = { ...INITIAL_PROVIDERS[0], id: 'p-race', name: 'RaceP', status: 'untested' };
    useAppStore.setState({ providers: [provider], backendConnected: true });

    let rejectFirst!: (res: Response) => void;
    let resolveSecond!: (res: Response) => void;
    let callCount = 0;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((resolve) => {
          callCount += 1;
          if (callCount === 1) rejectFirst = resolve;
          else resolveSecond = resolve;
        }),
    );

    const store = useAppStore.getState();
    const p1 = store.testProviderConnection(provider.id);
    const p2 = store.testProviderConnection(provider.id);

    await waitFor(() => {
      expect(callCount).toBe(2);
    });

    resolveSecond(
      Response.json({
        provider: { ...provider, status: 'connected', lastLatencyMs: 42 },
        result: { ok: true, status: 'connected', detail: '最新检测成功' },
      }),
    );
    await p2;

    rejectFirst(
      Response.json(
        {
          provider: { ...provider, status: 'error' },
          result: { ok: false, status: 'error', detail: '过期检测失败' },
        },
        { status: 500 },
      ),
    );
    await p1;

    expect(useAppStore.getState().providerTestFeedback[provider.id]).toEqual({
      ok: true,
      detail: '最新检测成功',
    });
    expect(useAppStore.getState().providers[0].status).toBe('connected');
  });

  it('protects secret notices across provider switches, avoids deleting on empty submit, and explains env-var fallback after clear', async () => {
    const p1: ProviderConfig = {
      ...INITIAL_PROVIDERS[0],
      id: 'prov-a',
      name: 'Provider A',
      hasSecret: true,
      secretPreview: 'sk-****11',
    };
    const p2: ProviderConfig = {
      ...INITIAL_PROVIDERS[1],
      id: 'prov-b',
      name: 'Provider B',
      hasSecret: false,
    };
    useAppStore.setState({ providers: [p1, p2], models: [], backendConnected: true });

    let resolveClear!: (r: Response) => void;
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (body.secret === '') {
        return new Promise<Response>((resolve) => {
          resolveClear = resolve;
        });
      }
      return Promise.resolve(
        Response.json({ ok: true, storedInKeychain: true, provider: { ...p1, hasSecret: true } }),
      );
    });

    render(<ProvidersPage />);

    // Empty submit must not delete the stored secret
    fireEvent.click(screen.getByRole('button', { name: '更新密钥' }));
    expect(screen.getByText('留空不会修改现有密钥')).toBeVisible();
    const saveBtn = screen.getByRole('button', { name: '保存' });
    expect(saveBtn).toBeDisabled();
    fireEvent.submit(screen.getByLabelText('输入 Provider A API Key').closest('form')!);
    expect(screen.getByRole('status')).toHaveTextContent('留空不会修改现有密钥');

    // Explicit clear via ConfirmDangerDialog when env var keeps hasSecret true
    fireEvent.click(screen.getByRole('button', { name: '清除密钥' }));
    const confirmDialog = within(screen.getByRole('alertdialog'));
    fireEvent.click(confirmDialog.getByRole('button', { name: '确认清除' }));
    await waitFor(() => {
      expect(resolveClear).toBeDefined();
    });
    await act(async () => {
      resolveClear(
        Response.json({ ok: true, storedInKeychain: true, provider: { ...p1, hasSecret: true } }),
      );
    });
    expect(await screen.findByText('已移除本机保存的密钥，当前仍由环境变量提供')).toBeVisible();

    // Switching providers while a save is pending must not misattribute notice to Provider B
    let resolveSave!: () => void;
    const origSave = useAppStore.getState().saveProviderSecret;
    useAppStore.setState({
      saveProviderSecret: vi.fn(
        () =>
          new Promise<{ ok: boolean; storedInKeychain: boolean; detail?: string }>((resolve) => {
            resolveSave = () => resolve({ ok: true, storedInKeychain: true });
          }),
      ),
    });

    fireEvent.click(screen.getByRole('button', { name: '更新密钥' }));
    fireEvent.change(screen.getByLabelText('输入 Provider A API Key'), { target: { value: 'sk-new-secret' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    // Simulate catalog removal switching activeProvider while request is in flight
    act(() => {
      useAppStore.setState({ providers: [p2] });
    });
    await act(async () => {
      resolveSave();
    });
    expect(screen.queryByText('已写入系统钥匙串')).toBeNull();
    useAppStore.setState({ saveProviderSecret: origSave });
  });

  it('clears typed secret in OnboardingPage when resolved provider.id changes due to catalog update', () => {
    const pA: ProviderConfig = { ...INITIAL_PROVIDERS[0], id: 'cloud-a', name: 'Cloud A', protocol: 'openai-compatible' };
    const pB: ProviderConfig = { ...INITIAL_PROVIDERS[1], id: 'cloud-b', name: 'Cloud B', protocol: 'openai-compatible' };
    useAppStore.setState({ providers: [pA, pB], backendConnected: true });

    render(<OnboardingPage onFinish={() => {}} />);
    const input = screen.getByLabelText('API Key') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'sk-provider-a-secret' } });
    expect(input.value).toBe('sk-provider-a-secret');

    act(() => {
      useAppStore.setState({ providers: [pB] });
    });

    expect(input.value).toBe('');
    expect(screen.getByText(/服务商列表已更新/)).toBeVisible();
  });

  it('renders an empty-state CTA when no providers exist', () => {
    useAppStore.setState({ providers: [], models: [], backendConnected: false });
    render(<ProvidersPage />);
    expect(screen.getByText('尚未添加模型服务商')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '添加服务商' }));
    expect(screen.getByRole('dialog')).toBeVisible();
  });

  it('rejects invalid context lengths and prices, clamps cache calculator, and formats negative CNY', () => {
    useAppStore.setState({
      providers: [INITIAL_PROVIDERS[0]],
      models: [{ ...INITIAL_MODELS[0], providerId: INITIAL_PROVIDERS[0].id, inputPricePer1M: 10, cachedInputPricePer1M: 2, outputPricePer1M: 30 }],
      backendConnected: false,
    });
    render(<ProvidersPage />);

    // Invalid context lengths in Add Model dialog
    fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('显示名称'), { target: { value: 'BadCtx' } });
    fireEvent.change(dialog.getByLabelText('Model ID'), { target: { value: 'bad-ctx' } });

    fireEvent.change(dialog.getByLabelText('最大窗口'), { target: { value: '-100' } });
    fireEvent.click(dialog.getByRole('button', { name: '添加模型' }));
    expect(dialog.getByRole('alert')).toHaveTextContent('1000');

    fireEvent.change(dialog.getByLabelText('最大窗口'), { target: { value: '8000' } });
    fireEvent.change(dialog.getByLabelText('角色上下文预算'), { target: { value: '16000' } });
    fireEvent.click(dialog.getByRole('button', { name: '添加模型' }));
    expect(dialog.getByRole('alert')).toHaveTextContent('8000');

    // Escape closes Add Model modal
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Update effective context clamps Infinity/out-of-range
    const targetModel = useAppStore.getState().models[0];
    act(() => {
      useAppStore.getState().updateModelEffectiveContext(targetModel.id, Infinity);
    });
    expect(useAppStore.getState().models[0].effectiveContextTokens).toBe(targetModel.effectiveContextTokens);
    act(() => {
      useAppStore.getState().updateModelEffectiveContext(targetModel.id, targetModel.maxContextTokens + 999999);
    });
    expect(useAppStore.getState().models[0].effectiveContextTokens).toBe(targetModel.maxContextTokens);

    // Cache calculator clamps negative inputs
    const cachePrefix = screen.getByLabelText('复用前缀（K token）') as HTMLInputElement;
    fireEvent.change(cachePrefix, { target: { value: '-50' } });
    expect(cachePrefix.value).toBe('0');
    expect(formatCny(-1.25)).toBe('-¥1.25');

    // validatePrices rejects negative prices and handles whitespace as blank
    const { container } = render(
      <form>
        <ModelPriceFields />
      </form>,
    );
    const form = container.querySelector('form')!;
    const inputEl = form.querySelector<HTMLInputElement>('input[name="inputPricePer1M"]')!;
    const cachedEl = form.querySelector<HTMLInputElement>('input[name="cachedInputPricePer1M"]')!;
    inputEl.value = '-1';
    expect(validatePrices(form).error).toBeTruthy();
    inputEl.value = '   ';
    cachedEl.value = '0';
    expect(validatePrices(form)).toEqual({
      prices: { inputPricePer1M: null, cachedInputPricePer1M: 0, outputPricePer1M: null },
    });
  });

  it('closes Add Provider and Edit Price modals on Escape', () => {
    const model = { ...INITIAL_MODELS[0], providerId: INITIAL_PROVIDERS[0].id };
    useAppStore.setState({ providers: [INITIAL_PROVIDERS[0]], models: [model], backendConnected: false });
    render(<ProvidersPage />);

    fireEvent.click(screen.getByRole('button', { name: '添加' }));
    expect(screen.getByRole('dialog')).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: `编辑${model.name}单价` }));
    expect(screen.getByRole('dialog')).toBeVisible();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('BenchmarksPage regressions', () => {
  it('displays recall when precision is 0, formats sub-cent CNY accurately, shell-escapes cliCommand, and hides 1/1 for empty ledger', () => {
    const emptyTask = {
      ...structuredClone(INITIAL_TASKS[0]),
      id: 'task-empty',
      mode: 'frankenstein' as const,
      title: `it's $(rm -rf /)`,
      ledger: [],
    };
    const row: BenchmarkRow = {
      id: 'b-1',
      strategy: '策略 A',
      passRatePct: 40,
      firstPassPct: 30,
      avgReworkRounds: 2,
      reviewPrecisionPct: 0,
      reviewRecallPct: 50,
      avgDurationSec: 12,
      avgCostCny: 0.004,
      policyApprovalPct: 100,
    };
    useAppStore.setState({
      mode: 'frankenstein',
      tasks: [emptyTask],
      activeTaskId: emptyTask.id,
      benchmarks: [row],
      modelScores: [],
    });

    render(<BenchmarksPage />);
    expect(screen.getByText('0% / 50%')).toBeVisible();
    expect(screen.getByText('¥0.004')).toBeVisible();
    expect(screen.queryByText(/第 1 \/ 1 步/)).toBeNull();
    expect(screen.getByText('该任务暂无执行步骤记录。')).toBeVisible();
    expect(screen.getByText(/'it'\\''s \$\(rm -rf \/\)'/)).toBeInTheDocument();
  });

  it('resets stepIdx when switching modes to a different replay task', () => {
    const frankTask = {
      ...structuredClone(INITIAL_TASKS[0]),
      id: 't-frank',
      mode: 'frankenstein' as const,
      ledger: [
        { seq: 1, time: '10:00:00', type: 'usage' as const, actor: 'A', model: 'm', tokens: 10, costCny: 0, detail: 'step 1' },
        { seq: 2, time: '10:00:01', type: 'usage' as const, actor: 'A', model: 'm', tokens: 10, costCny: 0, detail: 'step 2' },
        { seq: 3, time: '10:00:02', type: 'usage' as const, actor: 'A', model: 'm', tokens: 10, costCny: 0, detail: 'step 3' },
      ],
    };
    const shangyangTask = {
      ...structuredClone(INITIAL_TASKS[0]),
      id: 't-shangyang',
      mode: 'shangyang' as const,
      ledger: [
        { seq: 1, time: '11:00:00', type: 'usage' as const, actor: 'B', model: 'm', tokens: 10, costCny: 0, detail: 'q1' },
        { seq: 2, time: '11:00:01', type: 'usage' as const, actor: 'B', model: 'm', tokens: 10, costCny: 0, detail: 'q2' },
        { seq: 3, time: '11:00:02', type: 'usage' as const, actor: 'B', model: 'm', tokens: 10, costCny: 0, detail: 'q3' },
        { seq: 4, time: '11:00:03', type: 'usage' as const, actor: 'B', model: 'm', tokens: 10, costCny: 0, detail: 'q4' },
      ],
    };
    useAppStore.setState({
      mode: 'frankenstein',
      tasks: [frankTask, shangyangTask],
      activeTaskId: frankTask.id,
      benchmarks: [],
      modelScores: [],
    });

    render(<BenchmarksPage />);
    expect(screen.getByText('第 3 / 3 步')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '上一步' }));
    expect(screen.getByText('第 2 / 3 步')).toBeVisible();

    act(() => {
      useAppStore.getState().setMode('shangyang');
    });
    expect(screen.getByText('第 4 / 4 步')).toBeVisible();
  });

  it('keeps scores and shows inline alert when resetModelScores returns backend 500', async () => {
    const user = userEvent.setup();
    const score: ModelSkillSummary = {
      modelId: 'm1',
      modelName: 'Model One',
      providerName: 'P1',
      characterId: null,
      overallScore: 88,
      totalSamples: 5,
      avgToolSuccess: 0.9,
      skills: {},
      topSkills: [],
    };
    useAppStore.setState({
      backendConnected: true,
      tasks: [],
      benchmarks: [],
      modelScores: [score],
    });
    vi.stubGlobal('fetch', async () => Response.json({ error: '服务器错误' }, { status: 500 }));

    render(<BenchmarksPage />);
    await user.click(screen.getByRole('button', { name: '重置全部评分' }));
    const dialog = within(screen.getByRole('alertdialog'));
    await user.click(dialog.getByRole('button', { name: '确认重置' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('服务器错误');
    });
    expect(useAppStore.getState().modelScores[0].totalSamples).toBe(5);
  });
});
