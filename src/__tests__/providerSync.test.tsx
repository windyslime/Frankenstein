import { INITIAL_MODELS } from './models';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ProvidersPage } from '../features/providers/ProvidersPage';
import { afterEach, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_PROVIDERS } from '../data/initialProviders';

const workbuddy = {
  ...INITIAL_PROVIDERS[2], id: 'workbuddy-gateway', name: 'WorkBuddy',
  baseUrl: 'http://127.0.0.1:8317/v1', apiKeyRef: 'KEYCHAIN://WORKBUDDY_GATEWAY_API_KEY',
};

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('never writes a stale model list back after a connection check or permission update', async () => {
  vi.useFakeTimers();
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state/sync') writes.push(JSON.parse(String(init?.body)));
    return Response.json({
      provider: workbuddy,
      result: { ok: true, status: 'connected', detail: '模型目录可用' },
    });
  });
  useAppStore.setState({ backendConnected: true, providers: [workbuddy], models: [] });
  const store = useAppStore.getState();
  store.testProviderConnection(workbuddy.id);
  store.setActivePermissionTier('review');
  await vi.advanceTimersByTimeAsync(500);
  expect(useAppStore.getState().providerTestFeedback[workbuddy.id].ok).toBe(true);
  expect(writes).toContainEqual(expect.objectContaining({ activePermissionTier: 'review' }));
  for (const write of writes) {
    expect(write).not.toHaveProperty('models');
    expect(write).not.toHaveProperty('providers');
  }
});

it('reports a failed test and sync while the local engine is offline', async () => {
  useAppStore.setState({ backendConnected: false, providers: [{ ...workbuddy, status: 'untested' }] });
  const store = useAppStore.getState();
  store.testProviderConnection(workbuddy.id);
  expect(useAppStore.getState().providers[0].status).not.toBe('connected');
  expect(useAppStore.getState().providerTestFeedback[workbuddy.id]).toMatchObject({ ok: false });
  await store.syncProviderModels(workbuddy.id);
  expect(useAppStore.getState().providerTestFeedback[workbuddy.id].detail).toContain('无法同步');
});

it('updates an open window from model sync events without re-saving the catalog', async () => {
  vi.useFakeTimers();
  const events = Object.assign(new EventTarget(), { close() {} });
  vi.stubGlobal('EventSource', class { constructor() { return events; } });
  useAppStore.setState({ models: INITIAL_MODELS });
  const state = useAppStore.getState();
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state/sync') writes.push(JSON.parse(String(init?.body)));
    return Response.json({ ...state, providers: [workbuddy], models: [], settings: state });
  });
  await state.hydrateFromBackend();
  const models = [{ ...INITIAL_MODELS[0], providerId: workbuddy.id, modelId: 'minimax-m4' }];
  events.dispatchEvent(new MessageEvent('models_updated', { data: JSON.stringify(models) }));
  expect(useAppStore.getState().models).toEqual(models);
  await vi.advanceTimersByTimeAsync(500);
  expect(writes.some(write => 'models' in write)).toBe(false);
});

it('keeps a threshold edited during sync and only writes the edited model', async () => {
  const [first, second, next] = INITIAL_MODELS.map(m => ({ ...m, providerId: workbuddy.id }));
  useAppStore.setState({ backendConnected: true, supportsModelEdits: true, providers: [workbuddy], models: [first, second] });
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('sync-models')) {
      useAppStore.getState().updateModelEffectiveContext(first.id, 42000);
      return Response.json({ ok: true, models: [first, second, next] });
    }
    writes.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  });
  await useAppStore.getState().syncProviderModels(workbuddy.id);
  const edited = { ...first, effectiveContextTokens: 42000 };
  expect(useAppStore.getState().models).toEqual([edited, second, next]);
  expect(writes).toEqual([{ modelEdits: [edited] }]);
});

it('shows the configuration conflict returned by the daemon', async () => {
  useAppStore.setState({ backendConnected: true, providers: [workbuddy] });
  vi.stubGlobal('fetch', async () => Response.json({ detail: '配置已更改，请刷新' }, { status: 409 }));
  await useAppStore.getState().testProviderConnection(workbuddy.id);
  expect(useAppStore.getState().providerTestFeedback[workbuddy.id].detail).toContain('请刷新');
});

it('continues saving explicit edits to a daemon without incremental model support', async () => {
  vi.useFakeTimers();
  const events = Object.assign(new EventTarget(), { close() {} });
  vi.stubGlobal('EventSource', class { constructor() { return events; } });
  useAppStore.setState({ models: INITIAL_MODELS });
  const state = useAppStore.getState();
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url === '/api/state/sync') writes.push(JSON.parse(String(init?.body)));
    return Response.json({ ...state, settings: state, supportsModelEdits: undefined });
  });
  await state.hydrateFromBackend();
  state.updateModelEffectiveContext(state.models[0].id, 42000);
  await vi.advanceTimersByTimeAsync(0);
  expect(writes).toEqual([{ models: useAppStore.getState().models }]);
});

it('guides WorkBuddy setup away from the web console, and tests the new provider only after saving', async () => {
  const writes: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    writes.push(url);
    return Response.json({ result: { ok: true, detail: '目录已连接' }, provider: useAppStore.getState().providers.at(-1) });
  });
  render(<ProvidersPage />);
  expect(screen.queryByText(/已连接 ·/)).not.toBeInTheDocument();
  act(() => useAppStore.setState({ backendConnected: true }));
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('服务商名称'), { target: { value: 'Workbuddy' } });
  const base = dialog.getByLabelText('Base URL');
  fireEvent.change(base, { target: { value: 'http://127.0.0.1:8316/ui/' } });
  expect(dialog.getByRole('alert')).toHaveTextContent('管理页');
  expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
  fireEvent.change(base, { target: { value: workbuddy.baseUrl } });
  const protocol = dialog.getByLabelText('接入协议');
  fireEvent.change(protocol, { target: { value: 'responses-api' } });
  expect(dialog.getByRole('alert')).toHaveTextContent('openai-compatible');
  fireEvent.change(protocol, { target: { value: 'openai-compatible' } });
  fireEvent.click(dialog.getByRole('button', { name: '保存' }));
  fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
  expect(await screen.findByText('目录已连接')).toBeInTheDocument();
  expect(writes).toEqual(['/api/state/sync', expect.stringMatching(/^\/api\/providers\/custom-\d+\/test$/)]);
});
