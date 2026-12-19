import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkbenchPage } from '../features/workbench/WorkbenchPage';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_TASKS } from './initialTasks';

const first = {
  ...INITIAL_TASKS[0], id: 'one', title: '发布报告', workspaceLabel: 'Alpha', workspacePath: '/work/client/alpha', stream: [],
};
const second = { ...first, id: 'two', workspaceLabel: 'Beta', workspacePath: '/work/team/beta' };
const history = () => within(screen.getByRole('region', { name: '会话记录' }));

beforeEach(() => {
  useAppStore.setState({
    ...useAppStore.getInitialState(), tasks: [first, second], activeTaskId: first.id,
    activeWorkspacePath: first.workspacePath, activeNav: 'workbench', onboardingCompleted: true,
  });
});

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

it('filters same-title sessions by project label, path or title without switching the open conversation', () => {
  render(<WorkbenchPage />);
  const input = screen.getByRole('searchbox', { name: '按标题或项目筛选' });
  const filter = (value: string) => fireEvent.change(input, { target: { value } });
  filter(' 报告 ');
  expect(history().getAllByText('发布报告')).toHaveLength(2);
  filter('BETA');
  expect(history().queryByText('Alpha')).toBeNull();
  expect(history().getByText('Beta')).toHaveAttribute('title', second.workspacePath);
  expect(useAppStore.getState().activeTaskId).toBe(first.id);
  filter('not-found');
  expect(history().getByText('没有匹配的会话')).toBeVisible();
  filter('team/');
  fireEvent.click(history().getByText('Beta'));
  expect(useAppStore.getState().activeWorkspacePath).toBe(second.workspacePath);
});

it('renames only the selected record and lets the user retry an unconfirmed save', async () => {
  useAppStore.setState({ backendConnected: true });
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: '保存失败' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ok: true, task: { ...first, title: '新标题' } }));
  vi.stubGlobal('fetch', fetch);
  render(<WorkbenchPage />);
  fireEvent.click(history().getAllByRole('button', { name: '管理会话' })[0]);
  fireEvent.click(history().getByText('改名'));
  const input = history().getByLabelText('修改会话标题');
  fireEvent.change(input, { target: { value: '  ' } });
  expect(history().getByRole('button', { name: '保存' })).toBeDisabled();
  fireEvent.change(input, { target: { value: ' 新标题 ' } });
  fireEvent.click(history().getByRole('button', { name: '保存' }));
  expect(await history().findByRole('alert')).toHaveTextContent('保存失败');
  expect(screen.getByRole('heading', { name: first.title })).toBeVisible();
  fireEvent.click(history().getByRole('button', { name: '保存' }));
  expect(await screen.findByRole('heading', { name: '新标题' })).toBeVisible();
  expect(fetch).toHaveBeenCalledWith('/api/tasks/one', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ title: '新标题' }),
  }));
  expect(useAppStore.getState().tasks[1]).toEqual(second);
});

it('archives the active session, switches project, and restores from an all-archived list', async () => {
  render(<WorkbenchPage />);
  for (const remaining of [second.id, '']) {
    fireEvent.click(history().getAllByRole('button', { name: '管理会话' })[0]);
    fireEvent.click(history().getByText('归档'));
    expect(useAppStore.getState().activeTaskId).toBe(remaining);
    expect(useAppStore.getState().activeWorkspacePath).toBe(second.workspacePath);
  }
  expect(screen.queryByRole('heading', { name: first.title })).toBeNull();
  fireEvent.click(history().getByText('已归档'));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'alpha' } });
  fireEvent.click(history().getByText('恢复'));
  expect(await screen.findByRole('heading', { name: first.title })).toBeVisible();
  expect(useAppStore.getState()).toMatchObject({ activeTaskId: first.id, activeWorkspacePath: first.workspacePath });
  fireEvent.click(history().getByText('未归档'));
  expect(history().getByText('Alpha')).toBeVisible();
});

function mockTaskEvents() {
  const events = new EventTarget();
  vi.stubGlobal('EventSource', class {
    addEventListener = events.addEventListener.bind(events);
    close() {}
  });
  return (task: typeof first, archived: boolean) => events.dispatchEvent(
    new MessageEvent('task_updated', { data: JSON.stringify({ ...task, archived }) }),
  );
}

it('skips archived sessions on startup and mode change, including updates from another window', async () => {
  const state = useAppStore.getState();
  const update = mockTaskEvents();
  vi.stubGlobal('fetch', async () => Response.json({
    ...state, settings: { ...state, activeTaskId: first.id, workspacePath: '/default' },
    tasks: [{ ...first, archived: true, mode: 'shangyang' }, second],
  }));
  await state.hydrateFromBackend();
  expect(useAppStore.getState()).toMatchObject({ activeTaskId: second.id, activeWorkspacePath: second.workspacePath });
  state.setMode('shangyang');
  expect(useAppStore.getState()).toMatchObject({ activeTaskId: '', activeWorkspacePath: '/default' });
  state.setActiveTaskId(first.id);
  expect(useAppStore.getState().activeTaskId).toBe('');
  update(second, true);
  expect(useAppStore.getState().activeTaskId).toBe('');
  update({ ...first, mode: 'shangyang' }, false);
  expect(useAppStore.getState()).toMatchObject({ activeTaskId: first.id, activeWorkspacePath: first.workspacePath });
  update(second, false);
  update({ ...first, mode: 'shangyang' }, true);
  expect(useAppStore.getState().activeTaskId).toBe('');
});

it('keeps a newer restore when an earlier archive response arrives late', async () => {
  const state = useAppStore.getState();
  const update = mockTaskEvents();
  let confirmArchive!: (res: Response) => void;
  const pending = new Promise<Response>(resolve => { confirmArchive = resolve; });
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ ...state, settings: state }))
    .mockReturnValueOnce(pending));
  await state.hydrateFromBackend();
  const request = state.editTaskHistory(first.id, { archived: true });
  update(first, true);
  update(first, false);
  confirmArchive(Response.json({ ok: true, task: { ...first, archived: true } }));
  await request;
  expect(useAppStore.getState().tasks.find(t => t.id === first.id)?.archived).toBe(false);
});

it('keeps the rename draft when Escape dismisses IME candidates', () => {
  useAppStore.setState({ backendConnected: true });
  render(<WorkbenchPage />);
  fireEvent.click(history().getAllByRole('button', { name: '管理会话' })[0]);
  fireEvent.click(history().getByText('改名'));
  const input = history().getByLabelText('修改会话标题');
  fireEvent.change(input, { target: { value: '草稿' } });
  expect(fireEvent.keyDown(input, { key: 'Escape', isComposing: true })).toBe(true);
  expect(input).toBeInTheDocument();
  fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
  expect(history().getByLabelText('修改会话标题')).toHaveValue('草稿');
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(history().queryByLabelText('修改会话标题')).toBeNull();
});
