import { INITIAL_MODELS } from './models';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ProvidersPage } from '../features/providers/ProvidersPage';
import { CandidateModelSidebar } from '../features/rig-studio/CandidateModelSidebar';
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

it.each(['providers', 'rig'])('only offers allowed upstream IDs when adding a WorkBuddy model in %s', page => {
  const provider = { ...workbuddy, hasSecret: true, allowedModelIds: ['model-a', 'model-b'] };
  useAppStore.setState({ providers: [provider], models: [], backendConnected: false });
  render(page === 'providers' ? <ProvidersPage /> :
    <CandidateModelSidebar open onSelectModel={() => {}} searchRef={null} />);
  fireEvent.click(screen.getByRole('button', { name: page === 'providers' ? '添加模型' : '添加可用模型' }));
  const dialog = within(screen.getByRole('dialog'));
  const select = dialog.getByRole('combobox', { name: 'Model ID' });
  expect(Array.from((select as HTMLSelectElement).options, o => o.value)).toEqual(['', 'model-a', 'model-b']);
  fireEvent.change(dialog.getByLabelText(page === 'providers' ? '显示名称' : '模型名称'), { target: { value: 'A' } });
  fireEvent.change(select, { target: { value: 'model-a' } });
  fireEvent.click(dialog.getByRole('button', { name: page === 'providers' ? '添加模型' : '保存' }));
  expect(useAppStore.getState().models).toMatchObject([{ modelId: 'model-a' }]);
});

it('applies the local list to a newly added WorkBuddy gateway before the first connection check', async () => {
  const state = useAppStore.getState();
  vi.stubGlobal('fetch', async () => Response.json({
    ...state, settings: state, providers: [], workBuddyModelIds: ['model-a'],
  }));
  await state.hydrateFromBackend();
  const created = state.addProvider({...workbuddy,name:'团队模型',gateway:'workbuddy'});
  expect(created.allowedModelIds).toEqual(['model-a']);
  expect(state.addProvider({...workbuddy,name:'WorkBuddy'}).allowedModelIds).toBeUndefined();
  expect(state.addProvider(INITIAL_PROVIDERS[2]).allowedModelIds).toBeUndefined();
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
  expect(dialog.queryByRole('alert')).toBeNull();
  fireEvent.click(dialog.getByRole('checkbox', {name:'WorkBuddy 网关'}));
  fireEvent.change(dialog.getByLabelText('服务商名称'), { target: { value: '团队模型' } });
  expect(dialog.getByRole('alert')).toHaveTextContent('管理页');
  expect(dialog.getByRole('button', { name: '保存' })).toBeDisabled();
  fireEvent.change(base, { target: { value: workbuddy.baseUrl } });
  const protocol = dialog.getByLabelText('接入协议');
  fireEvent.change(protocol, { target: { value: 'responses-api' } });
  expect(dialog.getByRole('alert')).toHaveTextContent('openai-compatible');
  fireEvent.change(protocol, { target: { value: 'openai-compatible' } });
  fireEvent.click(dialog.getByRole('button', { name: '保存' }));
  expect(useAppStore.getState().providers.at(-1)?.gateway).toBe('workbuddy');
  fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
  expect(await screen.findByText('目录已连接')).toBeInTheDocument();
  expect(writes).toEqual(['/api/state/sync', expect.stringMatching(/^\/api\/providers\/custom-\d+\/test$/)]);
});

it('verifies the DeepSeek key before syncing its catalog', async () => {
  const provider = INITIAL_PROVIDERS.find(p => p.id === 'deepseek')!;
  useAppStore.setState({ providers: [provider], models: [], backendConnected: true });
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, storedInKeychain: true, provider }))
    .mockResolvedValueOnce(Response.json({ ok: true, models: [], detail: '已同步官方目录' }));
  vi.stubGlobal('fetch', request);
  render(<ProvidersPage />);
  fireEvent.click(screen.getByText('设置密钥'));
  fireEvent.change(screen.getByLabelText('输入 DeepSeek API Key'), { target: { value: 'fixture' } });
  fireEvent.click(screen.getByText('保存'));
  await screen.findByText('已同步官方目录');
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ secret: 'fixture', verify: true });
  expect(request.mock.calls[1][0]).toBe('/api/providers/deepseek/sync-models');
});

it('lets a clean HY4 desktop profile provision the exact locked provider and model without a paid alias',()=>{
  useAppStore.setState({providers:[],models:[],backendConnected:false,executionChannel:'hy4-free'});
  const {addProvider,addModel}=useAppStore.getState();
  const draft={...workbuddy,gateway:'workbuddy' as const};
  expect(()=>addProvider({...draft,baseUrl:'https://example.org/v1'})).toThrow(/本机/);
  const provider=addProvider(draft);
  expect(provider).toMatchObject({id:'workbuddy-gateway',allowedModelIds:['hy4flash-free']});
  expect(()=>addProvider(draft)).toThrow(/已有/);
  const model={providerId:provider.id,modelId:'hy4flash-free',name:'free',maxContextTokens:960000,
    effectiveContextTokens:300000,toolCalls:true,reasoning:false,localCli:false};
  expect(()=>addModel({...model,modelId:'hy4flash'})).toThrow();
  expect(addModel(model).id).toBe('workbuddy-gateway:hy4flash-free');
  expect(()=>addModel(model)).toThrow(/已有/);
  expect(useAppStore.getState().models).toHaveLength(1);
});

it('does not widen a missing gateway model allowlist on a fresh free-only profile',()=>{
  useAppStore.setState({providers:[],models:[],backendConnected:false,executionChannel:'hy4-free',
    workBuddyModelIds:['other-free']});
  const provider=useAppStore.getState().addProvider({...workbuddy,gateway:'workbuddy'});
  expect(provider.allowedModelIds).toEqual([]);
});

it('shows the usable role ceiling separately from the upstream maximum',()=>{
  const m={...INITIAL_MODELS[0],id:'workbuddy-gateway:hy4flash-free',providerId:workbuddy.id,modelId:'hy4flash-free',
    name:'Free',maxContextTokens:960000,defaultContextTokens:300000,effectiveContextTokens:300000};
  useAppStore.setState({backendConnected:false,executionChannel:'hy4-free',providers:[workbuddy],models:[m]});
  render(<ProvidersPage/>);
  const budget=screen.getByRole('spinbutton',{name:'Free角色上下文预算'});
  expect(budget).toHaveAttribute('max','300000');
  expect((budget as HTMLInputElement).validity.valid).toBe(true);
  fireEvent.change(budget,{target:{value:'580000'}});
  fireEvent.blur(budget);
  expect(budget).toHaveValue(300000);
  expect(screen.getByText((960000).toLocaleString())).toBeInTheDocument();
});
