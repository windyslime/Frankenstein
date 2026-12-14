import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkbenchPage } from '../features/workbench/WorkbenchPage';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_TASKS } from './initialTasks';

const original = {
  ...INITIAL_TASKS[0], id: 'a', title: '会话 A', workspacePath: '/repo/a', workspaceLabel: 'a',
  stream: [],
};

beforeEach(() => {
  useAppStore.setState({
    tasks: [original], activeTaskId: original.id, activeWorkspacePath: original.workspacePath,
    activeNav: 'workbench', backendConnected: true,
  });
});

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

function submitIsolatedSession() {
  render(<WorkbenchPage />);
  fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
  fireEvent.change(screen.getByLabelText('新会话标题'), { target: { value: '会话 B' } });
  fireEvent.click(screen.getByLabelText('同时新建独立工作区目录'));
  fireEvent.click(screen.getByRole('button', { name: '新建' }));
}

it('creates an isolated directory for B without rebinding A, including when switching back', async () => {
  const requests: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url === '/api/workspace/create') {
      requests.push(body);
      return Response.json({ ok: true, workspace: { path: '/repo/b', label: 'b' } });
    }
    return Response.json({ ok: true, task: body.task });
  });
  submitIsolatedSession();
  expect(await screen.findByRole('heading', { name: '会话 B' })).toBeVisible();
  expect(requests).toEqual([{ name: '会话 B' }]);
  expect(useAppStore.getState().tasks[0].workspacePath).toBe('/repo/b');
  fireEvent.click(screen.getByRole('button', { name: /会话 A/ }));
  expect(screen.getByRole('button', { name: /切换本地项目目录/ })).toHaveAttribute('title', '/repo/a');
  expect(useAppStore.getState().activeWorkspacePath).toBe('/repo/a');
  expect(useAppStore.getState().tasks[1]).toEqual(original);
});

it('keeps a legacy session on its original default workspace when switching back from B', async () => {
  const state = useAppStore.getState();
  vi.stubGlobal('fetch', async () => Response.json({
    ...state,
    tasks: [{ ...original, workspacePath: undefined }, { ...original, id: 'b', workspacePath: '/repo/b' }],
    settings: { ...state, workspacePath: '/repo/a' },
  }));
  await state.hydrateFromBackend();
  state.setActiveTaskId('b');
  state.setActiveTaskId('a');
  expect(useAppStore.getState().activeWorkspacePath).toBe('/repo/a');
});

it('retains title and isolation choice on directory failure until the user explicitly retries', async () => {
  let attempts = 0;
  const saved: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/workspace/create') {
      if (++attempts === 1) return Response.json({ error: '目录不可写' }, { status: 403 });
      return Response.json({ ok: true, workspace: { path: '/new/b', label: 'b' } });
    }
    const { task } = JSON.parse(String(init.body));
    if (task) saved.push(task.workspacePath);
    return Response.json({ ok: true, task });
  });
  submitIsolatedSession();
  await act(async () => {});
  expect(useAppStore.getState().tasks).toHaveLength(1);
  expect(saved).toEqual([]);
  expect(screen.getByRole('alert')).toHaveTextContent('目录不可写');
  expect(screen.getByLabelText('新会话标题')).toHaveValue('会话 B');
  expect(screen.getByLabelText('同时新建独立工作区目录')).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: /重试/ }));
  expect(await screen.findByRole('heading', { name: '会话 B' })).toBeVisible();
  expect(saved).toEqual(['/new/b']);
});

it('only reuses A’s directory after an explicit confirmation following a failed reservation', async () => {
  const saved: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/workspace/create') return Response.json({ error: '目录重名' }, { status: 409 });
    const { task } = JSON.parse(String(init.body));
    saved.push(task.workspacePath);
    return Response.json({ ok: true, task });
  });
  submitIsolatedSession();
  expect(await screen.findByRole('alert')).toHaveTextContent('目录重名');
  fireEvent.click(screen.getByLabelText('同时新建独立工作区目录'));
  expect(screen.getByRole('alert')).toHaveTextContent('/repo/a');
  expect(saved).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: '确认使用当前目录并新建' }));
  expect(await screen.findByRole('heading', { name: '会话 B' })).toBeVisible();
  expect(saved).toEqual(['/repo/a']);
});

it('does not let an empty session appear to run without a request', () => {
  render(<WorkbenchPage />);
  expect(screen.getByRole('button', { name: '重新执行' })).toBeDisabled();
});

it('waits for session creation and reuses the reserved directory when saving B needs a retry', async () => {
  const ids: string[] = [];
  let directories = 0;
  let fail!: () => void;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/workspace/create') {
      directories++;
      return Response.json({ ok: true, workspace: { path: '/repo/b', label: 'b' } });
    }
    const { task } = JSON.parse(String(init.body));
    ids.push(task.id);
    if (ids.length === 1) return new Promise<Response>(resolve => {
      fail = () => resolve(Response.json({ error: '无法保存会话' }, { status: 500 }));
    });
    return Response.json({ ok: true, task });
  });
  submitIsolatedSession();
  await act(async () => {});
  expect(useAppStore.getState().tasks).toEqual([original]);
  expect(screen.getByRole('button', { name: /创建中/ })).toBeDisabled();
  await act(async () => fail());
  expect(screen.getByRole('alert')).toHaveTextContent('无法保存会话');
  expect(screen.getByRole('alert')).toHaveTextContent('/repo/b');
  fireEvent.click(screen.getByRole('button', { name: /重试/ }));
  expect(await screen.findByRole('heading', { name: '会话 B' })).toBeVisible();
  expect(directories).toBe(1);
  expect(ids).toEqual([ids[0], ids[0]]);
  expect(useAppStore.getState().tasks[0].workspacePath).toBe('/repo/b');
});

it.each(['frankenstein', 'shangyang'] as const)('waits for executor acknowledgement for pause and resume in %s', async mode => {
  const task = { ...original, running: true, state: '执行中' as const, mode };
  useAppStore.setState({ tasks: [task], mode });
  let acknowledge!: (res: Response) => void;
  const requests: string[] = [];
  vi.stubGlobal('fetch', (url: string) => {
    requests.push(url);
    return new Promise<Response>(resolve => { acknowledge = resolve; });
  });
  render(<WorkbenchPage />);
  fireEvent.click(screen.getByRole('button', { name: mode === 'shangyang' ? '暂停' : '暂停任务' }));
  expect(requests).toEqual(['/api/tasks/a/pause']);
  expect(useAppStore.getState().tasks[0].paused).toBe(false);
  expect(screen.getByText(/暂停请求中/)).toBeVisible();
  expect(screen.queryByText(/已暂停/)).toBeNull();
  expect(screen.queryByText('模拟人工操作')).toBeNull();
  await act(async () => acknowledge(Response.json({ ok: true, task: { ...task, paused: true } })));
  expect(screen.getAllByText(/已暂停/)[0]).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '继续任务' }));
  expect(requests.at(-1)).toBe('/api/tasks/a/resume');
  expect(useAppStore.getState().tasks[0].paused).toBe(true);
  await act(async () => acknowledge(Response.json({ ok: true, task })));
  expect(useAppStore.getState().tasks[0].paused).toBe(false);
});

it('keeps a rejected stop retryable and never marks the task stopped without confirmation', async () => {
  const task = { ...original, running: true, state: '执行中' as const };
  useAppStore.setState({ tasks: [task] });
  let reply!: (res: Response) => void;
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { reply = resolve; }));
  render(<WorkbenchPage />);
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  expect(screen.getByText(/停止请求中/)).toBeVisible();
  expect(screen.getByRole('button', { name: '停止' })).toBeDisabled();
  await act(async () => reply(Response.json({ ok: true, aborted: false })));
  expect(screen.getByRole('alert')).toHaveTextContent('停止失败');
  expect(screen.queryByText('已停止')).toBeNull();
  expect(useAppStore.getState().tasks[0]).toEqual(task);
  fireEvent.click(screen.getByRole('button', { name: '重试停止' }));
  await act(async () => reply(Response.json({
    ok: true, aborted: true, task: { ...task, running: false, state: '已停止' },
  })));
  expect(screen.getByLabelText('任务进度')).toHaveValue('已停止');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: '暂停任务' })).toBeDisabled();
});

it('reports a disconnected pause and keeps control requests scoped to the selected session', async () => {
  const task = { ...original, running: true };
  useAppStore.setState({ tasks: [task, { ...task, id: 'b', title: '会话 B' }] });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  render(<WorkbenchPage />);
  fireEvent.click(screen.getByRole('button', { name: '暂停任务' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('暂停失败');
  fireEvent.click(screen.getByRole('button', { name: /会话 B/ }));
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /会话 A/ }));
  expect(screen.getByRole('button', { name: '重试暂停' })).toBeEnabled();
});

it('suspends the message and pending tool indicators when the executor has paused', () => {
  useAppStore.setState({ tasks: [{
    ...original, state: '执行中', running: true, paused: true,
    stream: [{
      id: 'reply', seq: 1, kind: 'agent', timestamp: '10:30:30', streaming: true,
      toolCalls: [{ id: 'writing', label: '写入文件', detail: '执行中…', status: 'running' }],
    }],
  }] });
  render(<WorkbenchPage />);
  expect(screen.getByLabelText('任务进度')).toHaveValue('已暂停');
  expect(screen.queryByText('执行中', { selector: 'span' })).toBeNull();
  expect(screen.queryByText('执行中…')).toBeNull();
  expect(screen.getByText('写入文件')).toBeVisible();
});
