import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkbenchPage } from '../features/workbench/WorkbenchPage';
import { BenchmarksPage } from '../features/benchmarks/BenchmarksPage';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

const [first, next] = INITIAL_MODELS;
const task = { ...INITIAL_TASKS[0], id: 'a', title: '会话 A', stream: [], turnCount: 2, coordinatorModelId: first.id };
const input = () => screen.getByLabelText('输入任务或回复');
const edit = (value: string) => fireEvent.change(input(), { target: { value } });
const open = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  useAppStore.setState({
    tasks: [task, { ...task, id: 'b', title: '会话 B' }], activeTaskId: 'a', backendConnected: true,
    models: [first, next], providers: INITIAL_PROVIDERS.map(p => ({ ...p, hasSecret: true, status: 'connected' })),
  });
});
afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

it.each(['deepseek:deepseek-flash', null])('never defaults a new session to a gateway when the head is %s', async modelId => {
  const { rigSlots } = useAppStore.getState();
  const gateway = { ...first, id: 'gateway:deepseek-flash', providerId: 'gateway', modelId: 'deepseek-flash' };
  useAppStore.setState({
    backendConnected: false, models: [gateway],
    providers: [{ ...useAppStore.getState().providers[0], id: 'gateway' }],
    rigSlots: { ...rigSlots, head: { ...rigSlots.head, modelId } },
  });
  expect(await useAppStore.getState().createNewTask('新项目')).toMatchObject({ ok: true });
  expect(useAppStore.getState().tasks[0].coordinatorModelId).toBe('');
  useAppStore.setState({ backendConnected: true });
  render(<WorkbenchPage />);
  edit('保留草稿');
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('切换主控模型'), { target: { value: gateway.id } });
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
  expect(input()).toHaveValue('保留草稿');
});

it('uses the active session’s confirmed coordinator for current roles and replay', () => {
  const { tasks, rigSlots } = useAppStore.getState();
  const event = { ...task.ledger[0], actor: '主控', model: next.name, detail: '本轮完成' };
  const switched = { ...tasks[1], coordinatorModelId: next.id, ledger: [event] };
  useAppStore.setState({
    activeTaskId: switched.id, tasks: [tasks[0], switched],
    rigSlots: { ...rigSlots, head: { ...rigSlots.head, modelId: first.id } },
  });
  const view = render(<WorkbenchPage />);
  fireEvent.click(screen.getByText('当前分工'));
  expect(screen.getByText('主控', { selector: 'dt' }).nextElementSibling).toHaveTextContent(next.name);
  view.rerender(<BenchmarksPage />);
  expect(screen.getByLabelText('选择回放任务')).toHaveValue(switched.id);
  expect(screen.getByText(/本轮完成/)).toBeVisible();
});

it('locks a manually selected main executor until the user unlocks or removes it', () => {
  const store = useAppStore.getState();
  store.assignModelToSlot('right_arm', first.id);
  expect(useAppStore.getState().rigSlots.right_arm).toMatchObject({ locked: true, modelId: first.id });
  store.toggleSlotLock('right_arm');
  expect(useAppStore.getState().rigSlots.right_arm.locked).toBe(false);
  store.assignModelToSlot('right_arm', next.id);
  store.clearSlot('right_arm');
  expect(useAppStore.getState().rigSlots.right_arm.locked).toBe(false);
});

it('shows request failure details after the same card recovers', () => {
  useAppStore.setState({ tasks: [{ ...task, stream: [{
    id: 'attempt', seq: 1, kind: 'agent', slotId: 'legs', timestamp: '11:00',
    roleTitle: '跑测试', content: '验证已恢复', requestIssues: ['空响应 · 400ms 后重试', 'HTTP 503 · 800ms 后重试'],
  }] }] });
  render(<WorkbenchPage />);
  expect(screen.getByText(/空响应 · 400ms/)).toBeVisible();
  expect(screen.getByText(/HTTP 503/)).toBeVisible();
  expect(screen.getByText('验证已恢复')).toBeVisible();
});

it('keeps drafts separate through task changes and remounts', () => {
  const page = render(<WorkbenchPage />);
  edit('留给 A');
  open(/会话 B/);
  expect(input()).toHaveValue('');
  edit('留给 B');
  page.unmount();
  render(<WorkbenchPage />);
  expect(input()).toHaveValue('留给 B');
  open(/会话 A/);
  expect(input()).toHaveValue('留给 A');
});

function delayMessages() {
  const messages: { url: string; body: Record<string, unknown>; reply: (value: Response) => void }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url === '/api/state/sync') return Response.json({ ok: true, configuration:'a'.repeat(64) });
    expect(new Headers(init.headers).get('x-frankenstein-configuration')).toBe('a'.repeat(64));
    return new Promise<Response>(reply => messages.push({ url, body, reply }));
  });
  return messages;
}

const accepted = () => Response.json({ ok: true, accepted: true, turnCount: 3, coordinatorModelId: first.id }, { status: 202 });

it('clears only the submitted draft after acknowledgement and locks out repeat sends', async () => {
  const messages = delayMessages();
  render(<WorkbenchPage />);
  edit('A');
  open(/^发送$/);
  fireEvent.keyDown(input(), { ctrlKey: true, key: 'Enter' });
  expect(input()).toHaveValue('A');
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  open(/会话 B/);
  edit('B');
  open(/^发送$/);
  edit('新内容');
  await act(async () => {});
  expect(messages.map(m => m.url)).toEqual(['/api/tasks/a/messages', '/api/tasks/b/messages']);
  await act(async () => messages[0].reply(accepted()));
  expect(input()).toHaveValue('新内容');
  await act(async () => messages[1].reply(accepted()));
  expect(input()).toHaveValue('新内容');
  open(/会话 A/);
  expect(input()).toHaveValue('');
});

it.each([0, 2])('sends only the selected coordinator and turn, preserving input on rejection at turn %i', async turnCount => {
  useAppStore.setState({ tasks: [{ ...task, turnCount }] });
  const messages = delayMessages();
  render(<WorkbenchPage />);
  const select = screen.getByLabelText('切换主控模型');
  edit('切换后发送');
  fireEvent.change(select, { target: { value: next.id } });
  // A task snapshot (e.g. SSE or an updated summary) must not discard the local selection.
  act(() => useAppStore.setState({ tasks: [{ ...task, turnCount }] }));
  expect(select).toHaveValue(next.id);
  open(/^发送$/);
  await act(async () => {});
  expect(messages[0].body).toEqual({ content: '切换后发送', coordinatorModelId: next.id, turnCount });
  await act(async () => messages[0].reply(Response.json({ error: '模型已停用' }, { status: 422 })));
  expect(screen.getByRole('alert')).toHaveTextContent('模型已停用');
  expect(input()).toHaveValue('切换后发送');
  expect(select).toHaveValue(next.id);
  open(/^发送$/);
  await act(async () => {});
  await act(async () => messages[1].reply(Response.json({ ok: true, accepted: true, coordinatorModelId: first.id, turnCount: turnCount + 1 })));
  expect(input()).toHaveValue('切换后发送');
  expect(screen.getByRole('alert')).toHaveTextContent('主控');
  open(/^发送$/);
  await act(async () => {});
  await act(async () => messages[2].reply(Response.json({ ok: true, accepted: true, coordinatorModelId: next.id, turnCount: turnCount + 1 })));
  expect(input()).toHaveValue('');
  expect(select).toHaveValue(next.id);
  expect(screen.queryByText('下轮生效')).toBeNull();
});

it('sends a plan choice with the selected coordinator without saving task snapshots or consuming a typed draft', async () => {
  const writes: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    writes.push(body);
    return url.endsWith('messages') ? accepted() : Response.json({ ok: true, configuration:'d'.repeat(64) });
  });
  const plan = INITIAL_TASKS[0].stream.find(i => i.plans)!;
  useAppStore.setState({ tasks: [{ ...task, coordinatorModelId: next.id, stream: [plan] }] });
  render(<WorkbenchPage />);
  edit('另一条草稿');
  fireEvent.change(screen.getByLabelText('切换主控模型'), { target: { value: first.id } });
  open(/^选用 方案 B/);
  await act(async () => {});
  expect(writes.some(w => 'tasks' in w)).toBe(false);
  expect(writes).toContainEqual({
    coordinatorModelId: first.id, turnCount: 2, decision: { itemId: plan.id, planId: 'plan-b' },
  });
  expect(input()).toHaveValue('另一条草稿');
});

it('never silently falls back if a selected model disappears', () => {
  render(<WorkbenchPage />);
  edit('保留输入');
  fireEvent.change(screen.getByLabelText('切换主控模型'), { target: { value: next.id } });
  act(() => useAppStore.setState({ models: [first] }));
  expect(screen.getByText(/所选主控模型不可用/)).toBeVisible();
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  expect(input()).toHaveValue('保留输入');
  fireEvent.change(screen.getByLabelText('切换主控模型'), { target: { value: first.id } });
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
});

it('preserves a draft on sync errors, missing acknowledgements and network failures', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: '同步被拒绝' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ok: true, configuration:'b'.repeat(64) }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: true, configuration:'c'.repeat(64) }))
    .mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', fetcher);
  render(<WorkbenchPage />);
  edit('保留输入');
  for (const msg of ['同步被拒绝', '未确认发送', '未收到发送确认']) {
    open(/^发送$/);
    await act(async () => {});
    expect(screen.getByRole('alert')).toHaveTextContent(msg);
    expect(input()).toHaveValue('保留输入');
  }
});

it('keeps a newer studio selection while the previous send is awaiting confirmation', async () => {
  const messages = delayMessages();
  render(<WorkbenchPage />);
  edit('第一条');
  open(/^发送$/);
  await act(async () => {});
  act(() => useAppStore.getState().assignModelToSlot('head', next.id));
  expect(useAppStore.getState().tasks[0].coordinatorModelId).toBe(first.id);
  await act(async () => messages[0].reply(accepted()));
  expect(screen.getByLabelText('切换主控模型')).toHaveValue(next.id);
  expect(screen.getByText('下轮生效')).toBeVisible();
});

it('leaves send shortcuts to the IME during composition', () => {
  delayMessages();
  render(<WorkbenchPage />);
  edit('拼音');
  expect(fireEvent.keyDown(input(), { key: 'Enter', ctrlKey: true, isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(input(), { key: 'Enter', metaKey: true, keyCode: 229 })).toBe(true);
  expect(input()).toHaveValue('拼音');
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
});

it('isolates unfinished drafts by workspace through same-session updates and acknowledgements',async()=>{
  const store=useAppStore.getState();
  const a={...task,workspacePath:'/repo/A'};
  const b={...task,workspacePath:'/repo/B'};
  useAppStore.setState({tasks:[a]});
  const messages=delayMessages();
  render(<WorkbenchPage/>);
  edit('only for A');
  act(()=>store.acceptServerTask(b));
  expect(input()).toHaveValue('');
  await store.sendUserMessage('a');
  expect(messages).toHaveLength(0);
  edit('only for B');
  act(()=>store.acceptServerTask(a));
  expect(input()).toHaveValue('only for A');
  let sent!:Promise<void>;
  await act(async()=>{sent=store.sendUserMessage('a');});
  expect(messages[0].body.content).toBe('only for A');
  act(()=>store.acceptServerTask(b));
  await act(async()=>{messages[0].reply(accepted());await sent;});
  expect(input()).toHaveValue('only for B');
  act(()=>store.acceptServerTask(a));
  expect(input()).toHaveValue('');
});

it('keeps the draft and does not submit without a receipt for the current rules',async()=>{
  const fetcher=vi.fn().mockResolvedValue(Response.json({ok:true}));
  vi.stubGlobal('fetch',fetcher);
  render(<WorkbenchPage/>);
  edit('尚未核对权限');
  open(/^发送$/);
  await act(async()=>{});
  expect(fetcher.mock.calls.every(([url])=>url==='/api/state/sync')).toBe(true);
  expect(input()).toHaveValue('尚未核对权限');
  expect(screen.getByRole('alert')).toHaveTextContent('未确认权限与角色版本');
});

it.each(['model', 'provider', 'catalog'])('blocks fallback after removing the chosen coordinator via %s', async (via) => {
  const original = { ...first, id: 'anthropic:original' };
  useAppStore.setState({ tasks: [{ ...task, coordinatorModelId: original.id }], models: [original, next] });
  const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith('/sync-models')
    ? { ok: true, models: [original] }
    : { ok: true, configuration: 'a'.repeat(64) }));
  vi.stubGlobal('fetch', fetcher);
  render(<WorkbenchPage />);
  edit('保留输入');
  fireEvent.change(screen.getByLabelText('切换主控模型'), { target: { value: next.id } });
  await act(async () => {
    const state = useAppStore.getState();
    if (via === 'model') state.deleteModel(next.id);
    else if (via === 'provider') state.deleteProvider(next.providerId);
    else await state.syncProviderModels(next.providerId);
    await useAppStore.getState().sendUserMessage(task.id);
  });
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/messages'))).toHaveLength(0);
  expect(screen.getByText(/所选主控模型不可用/)).toBeVisible();
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
  expect(input()).toHaveValue('保留输入');
  fireEvent.change(screen.getByLabelText('切换主控模型'), { target: { value: original.id } });
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
});

it('routes a running draft to the exact live version and retries a lost receipt idempotently', async () => {
  const {newBoard}=await import('../../server/lifecycle');
  const runtime=newBoard(task,'请改两个页面','/project','rev');
  runtime.state='Executing';
  useAppStore.setState({tasks:[{...task,running:true,runtime}]});
  const sent:{key:string;version:number;runId:string;content:string}[]=[];
  vi.stubGlobal('fetch',async (url:string,init:RequestInit)=>{
    expect(url).toBe('/api/tasks/a/steer');
    const change=JSON.parse(String(init.body));
    sent.push(change);
    if(sent.length===1)throw new Error('lost');
    return Response.json({ok:true,accepted:true,key:change.key,runId:change.runId,version:change.version+1});
  });
  render(<WorkbenchPage/>);
  edit('列表页还要支持键盘操作');
  await act(async()=>open(/^补充要求$/));
  expect(input()).toHaveValue('列表页还要支持键盘操作');
  expect(screen.getByRole('button',{name:'停止'})).toBeEnabled();
  await act(async()=>fireEvent.keyDown(input(),{metaKey:true,key:'Enter'}));
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(sent[0]).toMatchObject({runId:runtime.runId,version:runtime.requirementVersion,content:'列表页还要支持键盘操作'});
  expect(input()).toHaveValue('');
  expect(screen.getByText(/补充已接收/)).toBeVisible();
});
