import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_TASKS } from './initialTasks';

const code = {
  ...INITIAL_TASKS[1], id: 'code', title: '代码任务', workspacePath: '/code',
  state: '执行中' as const, running: true,
};
const research = {
  ...INITIAL_TASKS[2], id: 'research', title: '资料任务', workspacePath: '/research', stream: [],
};
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  useAppStore.setState({
    ...useAppStore.getInitialState(), onboardingCompleted: true, activeNav: 'workbench',
    tasks: [code], activeTaskId: code.id, activeWorkspacePath: code.workspacePath,
  });
});

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

it('keeps shared history in an empty mode without using the other task for controls or creation', async () => {
  render(<App />);
  expect(screen.getByLabelText('1 项待审批')).toBeVisible();
  fireEvent.change(screen.getByLabelText('输入任务或回复'), { target: { value: '代码草稿' } });
  click('商鞅');
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('还没有会话');
  expect(screen.getByRole('button', { name: /代码任务.*弗兰肯斯坦/ })).toBeVisible();
  expect(screen.getByLabelText('1 项待审批')).toBeVisible();
  expect(screen.queryByLabelText('停止')).toBeNull();
  expect(screen.queryByText('电脑与浏览器操作')).toBeNull();
  click('新建会话');
  fireEvent.change(screen.getByLabelText('新会话标题'), { target: { value: research.title } });
  click('新建');
  expect(await screen.findByRole('heading', { name: research.title })).toBeVisible();
  expect(screen.getByLabelText('输入任务或回复')).toHaveValue('');
  expect(useAppStore.getState().tasks[0]).toMatchObject({ mode: 'shangyang', workspacePath: undefined });
  click('弗兰肯斯坦');
  expect(screen.getByRole('button', { name: /资料任务.*商鞅/ })).toBeVisible();
  expect(screen.getByLabelText('输入任务或回复')).toHaveValue('代码草稿');
  expect(screen.getByLabelText('停止')).toBeEnabled();
  expect(useAppStore.getState().tasks[1]).toEqual(code);
});

it('remembers each selection and workspace, with shared archives and separate creation forms', () => {
  const otherCode = { ...code, id: 'code2', title: '第二份代码', workspacePath: '/code2' };
  const otherResearch = { ...research, id: 'research2', title: '第二份资料', workspacePath: '/research2' };
  useAppStore.setState({ tasks: [code, research, otherCode, otherResearch, { ...code, id: 'old', archived: true }] });
  render(<App />);
  click(/第二份代码/);
  click('新建会话');
  click('商鞅');
  expect(screen.queryByLabelText('新会话标题')).toBeNull();
  click('已归档');
  expect(screen.getByText('恢复')).toBeVisible();
  click('未归档');
  click(/第二份资料/);
  click('弗兰肯斯坦');
  expect(screen.getByRole('heading', { name: otherCode.title })).toBeVisible();
  expect(useAppStore.getState().activeWorkspacePath).toBe('/code2');
  click('商鞅');
  expect(screen.getByRole('heading', { name: otherResearch.title })).toBeVisible();
  expect(useAppStore.getState().activeWorkspacePath).toBe('/research2');
});

it('opens the exact history row in its own mode with feedback in both directions and without losing search', () => {
  const second = { ...research, id: 'r2', title: '调研任务', workspacePath: '/r2' };
  useAppStore.setState({ tasks: [code, research, second] });
  render(<App />);
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: '任务' } });
  const row = screen.getByRole('button', { name: /调研任务.*商鞅/ });
  row.focus();
  fireEvent.click(row);
  expect(screen.getByRole('button', { name: '商鞅' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('heading', { name: second.title })).toBeVisible();
  expect(screen.getByText('此任务属于商鞅模式，已自动切换')).toHaveAttribute('role', 'status');
  expect(useAppStore.getState().activeWorkspacePath).toBe('/r2');
  expect(screen.getByRole('searchbox')).toHaveValue('任务');
  expect(row).toHaveFocus();
  click(/资料任务/);
  expect(screen.queryByText(/已自动切换/)).toBeNull();
  click(/代码任务/);
  expect(screen.getByText('此任务属于弗兰肯斯坦模式，已自动切换')).toBeVisible();
  expect(screen.getByRole('heading', { name: code.title })).toBeVisible();
  expect(screen.getByRole('button', { name: '停止' })).toBeEnabled();
  expect(useAppStore.getState().tasks).toEqual([code, research, second]);
  click('商鞅');
  expect(screen.queryByText(/已自动切换/)).toBeNull();
  expect(screen.getByRole('heading', { name: research.title })).toBeVisible();
});

it('keeps an in-flight creation in its original mode without switching back on acknowledgement', async () => {
  useAppStore.setState({ tasks: [code, research], backendConnected: true });
  let finish!: () => void;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url !== '/api/tasks') return Promise.resolve(Response.json({ ok: true }));
    const { task } = JSON.parse(String(init.body));
    return new Promise<Response>(resolve => {
      finish = () => resolve(Response.json({ ok: true, task }));
    });
  });
  const store = useAppStore.getState();
  const request = store.createNewTask('新代码');
  store.setMode('shangyang');
  finish();
  await request;
  expect(useAppStore.getState()).toMatchObject({
    mode: 'shangyang', activeTaskId: research.id, activeWorkspacePath: '/research',
  });
  store.setMode('frankenstein');
  const { tasks, activeTaskId } = useAppStore.getState();
  expect(tasks.find(t => t.id === activeTaskId)).toMatchObject({ mode: 'frankenstein', title: '新代码' });
});

it.each(['frankenstein', 'shangyang'] as const)('restores the %s conversation after a reload even with an older engine selection', async mode => {
  const second = { ...code, id: 'second', workspacePath: '/second' };
  const tasks = [code, research, second];
  useAppStore.setState({ tasks });
  const store = useAppStore.getState();
  store.setActiveTaskId(second.id);
  store.setMode('shangyang');
  store.setMode(mode);
  const stale = { ...store, mode: mode === 'frankenstein' ? 'shangyang' : 'frankenstein', activeTaskId: code.id };
  vi.stubGlobal('fetch', async () => Response.json({ ...store, settings: stale }));
  vi.resetModules();
  const reloaded = (await import('../store/useAppStore')).useAppStore;
  expect(reloaded.getState().activeNav).toEqual('workbench');
  expect(reloaded.getState().tasks).toEqual([]);
  await reloaded.getState().hydrateFromBackend();
  expect(reloaded.getState()).toMatchObject({
    activeNav: 'workbench', mode, activeTaskId: mode === 'shangyang' ? research.id : second.id,
  });
  reloaded.getState().setMode('frankenstein');
  expect(reloaded.getState().activeWorkspacePath).toBe('/second');
  reloaded.setState(reloaded.getInitialState(), true);
});

it('uses a single set of controls for Shangyang without claiming the computer or browser is being controlled', () => {
  useAppStore.setState({ tasks: [code, { ...research, running: true, state: '执行中' }] });
  render(<App />);
  click('商鞅');
  expect(screen.getByLabelText('任务进度')).toHaveValue('执行中');
  expect(screen.queryByText('电脑与浏览器操作')).toBeNull();
  expect(screen.getByRole('button', { name: /暂停/ })).toBeEnabled();
});

it('labels both modes in replay and follows the replayed task while keeping totals per mode', () => {
  useAppStore.setState({ tasks: [code, research] });
  render(<App />);
  click('回放');
  const replay = () => within(screen.getByLabelText('选择回放任务')).getAllByRole('option');
  expect(replay().map(o => o.textContent)).toEqual(['代码任务 · 弗兰肯斯坦', '资料任务 · 商鞅']);
  expect(screen.getByText('共 1 个任务会话')).toBeVisible();
  fireEvent.change(screen.getByLabelText('选择回放任务'), { target: { value: research.id } });
  expect(screen.getByText('此任务属于商鞅模式，已自动切换')).toBeVisible();
  expect(screen.getByRole('button', { name: '商鞅' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText(`${research.turnCount} 轮`)).toBeVisible();
});
