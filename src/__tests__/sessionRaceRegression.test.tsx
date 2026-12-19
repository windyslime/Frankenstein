import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConversationStream } from '../features/workbench/ConversationStream';
import { RightInspectorPane } from '../features/workbench/RightInspectorPane';
import { SessionHistory, initialHistoryFilter } from '../features/workbench/SessionHistory';
import { WorkbenchPage } from '../features/workbench/WorkbenchPage';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { useAppStore } from '../store/useAppStore';
import type { TaskRecord } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

const [first, second] = INITIAL_MODELS;

const makeTask = (overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  ...INITIAL_TASKS[0],
  id: 'race-a',
  title: '会话 A',
  mode: 'frankenstein',
  archived: false,
  running: false,
  paused: false,
  workspacePath: '/work/a',
  workspaceLabel: 'Alpha',
  coordinatorModelId: first.id,
  stream: [],
  roleMemories: {
    'slot:head': {
      roleKey: 'slot:head',
      roleTitle: '主控',
      modelName: first.name,
      rollingSummary: '摘要',
      updatedAt: '10:00:00',
      entries: [
        { id: 'mem-1', turn: 1, timestamp: '10:00:00', kind: 'lesson', content: '保留这段记忆' },
      ],
    },
  },
  ...overrides,
});

beforeEach(() => {
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    backendConnected: true,
    activeNav: 'workbench',
    onboardingCompleted: true,
    models: [first, second],
    providers: INITIAL_PROVIDERS.map((p) => ({ ...p, hasSecret: true, status: 'connected' })),
    tasks: [makeTask(), makeTask({ id: 'race-b', title: '会话 B', workspacePath: '/work/b', workspaceLabel: 'Beta' })],
    activeTaskId: 'race-a',
    activeWorkspacePath: '/work/a',
    inspectorTab: 'roles',
  });
});

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  delete (window as { frankensteinDesktop?: unknown }).frankensteinDesktop;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps role memories and displays an error alert when clearRoleMemory returns HTTP 500', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: '数据库写入失败' }, { status: 500 })));
  const task = useAppStore.getState().tasks[0];
  render(<RightInspectorPane task={task} />);
  fireEvent.click(screen.getByRole('button', { name: '清空' }));

  await waitFor(() => {
    expect(useAppStore.getState().memoryErrors[task.id]).toBe('数据库写入失败');
  });
  expect(useAppStore.getState().tasks[0].roleMemories?.['slot:head']?.entries).toHaveLength(1);
  expect(screen.getByRole('alert')).toHaveTextContent('数据库写入失败');
});

it('disables workspace switcher button while active task is running', () => {
  useAppStore.setState({
    tasks: [makeTask({ running: true })],
    activeTaskId: 'race-a',
  });
  render(<WorkbenchPage />);
  expect(screen.getByRole('button', { name: /切换本地项目目录/ })).toBeDisabled();
});

it('resets workspace edit form on task switch and catches pickDirectory rejection cleanly', async () => {
  const { rerender } = render(<WorkbenchPage />);
  fireEvent.click(screen.getByRole('button', { name: /切换本地项目目录/ }));
  expect(screen.getByLabelText('本地项目目录')).toBeVisible();

  act(() => useAppStore.setState({ activeTaskId: 'race-b', activeWorkspacePath: '/work/b' }));
  rerender(<WorkbenchPage />);
  expect(screen.queryByLabelText('本地项目目录')).toBeNull();

  (window as { frankensteinDesktop?: unknown }).frankensteinDesktop = {
    pickDirectory: vi.fn(async () => {
      throw new Error('取消对话框异常');
    }),
  };
  fireEvent.click(screen.getByRole('button', { name: /切换本地项目目录/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('取消对话框异常');
});

it('ignores stale handleCreate result across mode A -> B -> A ABA switch', async () => {
  let resolveFirst!: (res: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { resolveFirst = resolve; })));

  render(<WorkbenchPage />);
  fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
  fireEvent.change(screen.getByLabelText('新会话标题'), { target: { value: '旧请求会话' } });
  fireEvent.click(screen.getByRole('button', { name: '新建' }));

  // Switch mode A -> B -> A while first create request is still pending.
  act(() => useAppStore.getState().setMode('shangyang'));
  act(() => useAppStore.getState().setMode('frankenstein'));

  fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
  fireEvent.change(screen.getByLabelText('新会话标题'), { target: { value: '新会话标题' } });

  await act(async () => {
    resolveFirst(Response.json({ error: '旧请求失败' }, { status: 500 }));
  });

  // Stale error must NOT leak into the reopened form.
  expect(screen.queryByText(/旧请求失败/)).toBeNull();
  expect(screen.getByLabelText('新会话标题')).toHaveValue('新会话标题');
});

it('keeps only one SessionHistory row menu open, closes on outside mousedown, and locks double-click PATCH', async () => {
  let resolvePatch!: (res: Response) => void;
  const fetchSpy = vi.fn(() => new Promise<Response>((resolve) => { resolvePatch = resolve; }));
  vi.stubGlobal('fetch', fetchSpy);

  const tasks = useAppStore.getState().tasks;
  render(
    <SessionHistory
      tasks={tasks}
      activeId="race-a"
      filter={initialHistoryFilter}
      onFilter={() => {}}
      onOpen={() => {}}
    />,
  );
  const buttons = screen.getAllByRole('button', { name: '管理会话' });
  fireEvent.click(buttons[0]);
  expect(screen.getAllByText('改名')).toHaveLength(1);

  fireEvent.click(buttons[1]);
  expect(screen.getAllByText('改名')).toHaveLength(1);

  fireEvent.mouseDown(document.body);
  expect(screen.queryByText('改名')).toBeNull();

  fireEvent.click(buttons[0]);
  fireEvent.click(screen.getByText('改名'));
  const saveBtn = screen.getByRole('button', { name: '保存' });
  fireEvent.click(saveBtn);
  fireEvent.click(saveBtn);

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolvePatch(Response.json({ ok: true, task: { ...tasks[0], title: '会话 A' } }));
  });
});

it('syncs the latest store snapshot after awaiting catalogWrites in sendUserMessage', async () => {
  let releaseFirstSync!: (res: Response) => void;
  const syncBodies: Array<Record<string, unknown>> = [];
  let syncCallCount = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/state/sync') {
      syncCallCount += 1;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      syncBodies.push(body);
      if (syncCallCount === 1) {
        return new Promise<Response>((resolve) => { releaseFirstSync = resolve; });
      }
      return Response.json({ ok: true });
    }
    return Response.json({ ok: true, accepted: true, turnCount: 1, coordinatorModelId: first.id }, { status: 202 });
  }));

  useAppStore.getState().updateModelEffectiveContext(first.id, 64000);
  await waitFor(() => expect(syncCallCount).toBe(1));
  const sendPromise = useAppStore.getState().sendUserMessage('race-a', '发送消息');
  useAppStore.getState().setActivePermissionTier('auto');
  releaseFirstSync(Response.json({ ok: true }));
  await sendPromise;

  expect(syncBodies.some((body) => body.activePermissionTier === 'auto')).toBe(true);
});

it('flips backendConnected false on EventSource.onerror and does not echo policy_updated back to /api/state/sync', async () => {
  vi.useFakeTimers();
  const events = new EventTarget();
  let createdEs: { onerror?: () => void; onopen?: () => void; close: () => void } | null = null;
  vi.stubGlobal(
    'EventSource',
    class {
      onerror?: () => void;
      onopen?: () => void;
      addEventListener = events.addEventListener.bind(events);
      close() {}
      constructor() {
        createdEs = this;
      }
    },
  );
  const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({
      providers: useAppStore.getState().providers,
      models: useAppStore.getState().models,
      tasks: useAppStore.getState().tasks,
      rigSlots: useAppStore.getState().rigSlots,
      policyRules: useAppStore.getState().policyRules,
      benchmarks: [],
      workspace: null,
      settings: {
        mode: 'frankenstein',
        activePermissionTier: 'sandbox',
        activePresetId: useAppStore.getState().activePresetId,
        activeTaskId: 'race-a',
        workspacePath: '/work/a',
      },
    }),
  );
  vi.stubGlobal('fetch', fetchSpy);

  await useAppStore.getState().hydrateFromBackend();
  expect(useAppStore.getState().backendConnected).toBe(true);
  fetchSpy.mockClear();

  const updatedRules = useAppStore.getState().policyRules.map((r, i) =>
    i === 0 ? { ...r, action: 'deny' as const } : r,
  );
  act(() => {
    events.dispatchEvent(new MessageEvent('policy_updated', { data: JSON.stringify(updatedRules) }));
  });
  await vi.advanceTimersByTimeAsync(400);
  expect(fetchSpy.mock.calls.filter(([url]) => url === '/api/state/sync')).toHaveLength(0);

  act(() => {
    createdEs?.onerror?.();
  });
  expect(useAppStore.getState().backendConnected).toBe(false);
});

it('does not resurrect deleted provider models when syncProviderModels resolves late', async () => {
  const providerA = useAppStore.getState().providers[0];
  const providerB = useAppStore.getState().providers[1];
  const modelA = { ...first, id: 'm-a', providerId: providerA.id, providerName: providerA.name };
  const modelB = { ...second, id: 'm-b', providerId: providerB.id, providerName: providerB.name };
  useAppStore.setState({ models: [modelA, modelB] });

  let resolveSync: ((res: Response) => void) | undefined;
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (String(url).includes('/sync-models')) {
      return new Promise<Response>((resolve) => { resolveSync = resolve; });
    }
    return Promise.resolve(Response.json({ ok: true }));
  }));

  const syncPromise = useAppStore.getState().syncProviderModels(providerA.id);
  await waitFor(() => expect(resolveSync).toBeTypeOf('function'));
  useAppStore.getState().deleteProvider(providerB.id);
  resolveSync!(Response.json({ ok: true, models: [modelA, modelB] }));
  await syncPromise;

  expect(useAppStore.getState().models.some((m) => m.id === modelB.id)).toBe(false);
  expect(useAppStore.getState().models.some((m) => m.id === modelA.id)).toBe(true);
});

it('locks double-click permission resolution, surfaces failure error, and always sends once on reject', async () => {
  const permTask = makeTask({
    stream: [
      {
        id: 'perm-card-1',
        seq: 1,
        kind: 'permission',
        timestamp: '10:05:00',
        permission: {
          id: 'perm-card-1',
          roleTitle: '主执行',
          modelName: first.name,
          commandOrResource: 'pnpm publish',
          matchedRule: 'publish',
          expectedSideEffect: '发布包',
          scope: 'once',
          decision: 'pending',
        },
      },
    ],
  });
  useAppStore.setState({ tasks: [permTask], activeTaskId: permTask.id });

  let resolvePerm!: (res: Response) => void;
  const fetchSpy = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvePerm = resolve; }))
    .mockResolvedValueOnce(Response.json({ ok: true, task: permTask }));
  vi.stubGlobal('fetch', fetchSpy);

  render(<ConversationStream task={permTask} onOpenEvidence={() => {}} />);

  fireEvent.click(screen.getByRole('button', { name: '本次运行内' }));
  expect(screen.getByRole('button', { name: '本次运行内' })).toHaveAttribute('aria-pressed', 'true');

  const rejectBtn = screen.getByRole('button', { name: '拒绝' });
  fireEvent.click(rejectBtn);
  fireEvent.click(rejectBtn);

  expect(fetchSpy).toHaveBeenCalledTimes(1);
  const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
  expect(JSON.parse(String(init.body))).toMatchObject({ decision: 'rejected', scope: 'once' });

  await act(async () => {
    resolvePerm(Response.json({ error: '审批提交失败' }, { status: 500 }));
  });

  const latestTask = useAppStore.getState().tasks[0];
  expect(within(document.body).getByRole('alert')).toHaveTextContent('审批提交失败');
  expect(latestTask.stream[0].permission?.decision).toBe('pending');
});

it('isolates delayed legacy merges by task even for identical message IDs', async () => {
  const a = makeTask(), b = makeTask({ id: 'race-b' });
  useAppStore.setState({ tasks: [a, b] });
  let finish!: (response: Response) => void;
  const fetchSpy = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(Response.json({ ok: true, task: b }));
  vi.stubGlobal('fetch', fetchSpy);
  const merge = useAppStore.getState().mergeVerdictPatch;
  const pending = merge(a.id, 'same');
  expect((await merge(a.id, 'same')).ok).toBe(false);
  expect((await merge(b.id, 'same')).ok).toBe(true);
  expect(fetchSpy).toHaveBeenCalledTimes(2);
  finish(Response.json({ error: '写入失败' }, { status: 500 }));
  expect((await pending).ok).toBe(false);
  expect(useAppStore.getState().mergeRequests['race-a/same']?.error).toBe('写入失败');
  expect(useAppStore.getState().mergeRequests['race-b/same']).toBeUndefined();
});

it('ignores a memory clearance response after the workspace changes', async () => {
  const a = makeTask();
  useAppStore.setState({ tasks: [a] });
  let finish!: (response: Response) => void;
  vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { finish = resolve; }));
  const pending = useAppStore.getState().clearRoleMemory(a.id);
  const moved = makeTask({ workspacePath: '/work/b' });
  useAppStore.setState({ tasks: [moved] });
  finish(Response.json({ ok: true, task: { ...a, roleMemories: {} } }));
  await pending;
  expect(useAppStore.getState().tasks[0]).toBe(moved);
});

function setupSessionBackend() {
  const state = useAppStore.getState();
  const snapshot = {
    providers: state.providers, models: state.models, tasks: state.tasks, rigSlots: state.rigSlots,
    policyRules: state.policyRules, benchmarks: [], workspace: null,
    settings: {
      mode: state.mode, activePermissionTier: state.activePermissionTier,
      activePresetId: state.activePresetId, activeTaskId: state.activeTaskId,
      workspacePath: state.activeWorkspacePath,
    },
  };
  const fetcher = vi.fn(async (_url: string) => Response.json(snapshot));
  vi.stubGlobal('fetch', fetcher);
  const sources: Stream[] = [];
  class Stream extends EventTarget {
    static CLOSED = 2;
    readyState = 1;
    onerror?: () => void;
    onopen?: () => void;
    close = vi.fn();
    constructor() { super(); sources.push(this); }
  }
  vi.stubGlobal('EventSource', Stream);
  return { sources, fetcher };
}

async function connectSessionStore() {
  const { sources, fetcher } = setupSessionBackend();
  await useAppStore.getState().hydrateFromBackend();
  expect(useAppStore.getState().backendConnected).toBe(true);
  sources[0].onopen?.();
  return { source: sources[0], sources, fetcher };
}

it('prevents volatile desktop saves until the first successful bootstrap', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('frankensteinDesktop', { isElectron: true });
  useAppStore.setState({ backendConnected: false });
  const { sources, fetcher } = setupSessionBackend();
  fetcher.mockRejectedValueOnce(new Error('daemon starting'));
  const state = useAppStore.getState();
  const pending = state.hydrateFromBackend();
  expect(await state.createNewTask('连接中')).toMatchObject({ ok: false });
  await pending;
  expect(await state.createNewTask('等待重试')).toMatchObject({ ok: false });
  expect(useAppStore.getState().tasks).toBe(state.tasks);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  sources[0].onopen?.();
  expect(useAppStore.getState()).toMatchObject({ backendConnected: true, backendReconnecting: false });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('keeps the new session form intact instead of accepting a volatile task during a disconnect', async () => {
  const { source, fetcher } = await connectSessionStore();
  render(<WorkbenchPage />);
  fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
  fireEvent.change(screen.getByLabelText('新会话标题'), { target: { value: '重连后保存' } });
  act(() => source.onerror?.());
  const before = useAppStore.getState().tasks;
  await act(async () => {
    expect(await useAppStore.getState().createNewTask('重连后保存')).toMatchObject({ ok: false });
    expect(await useAppStore.getState().createNewTask('重连后保存', true)).toMatchObject({ ok: false });
  });
  expect(useAppStore.getState().tasks).toBe(before);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: '新建' })).toBeDisabled();
  await act(async () => source.onopen?.());
  expect(screen.getByLabelText('新会话标题')).toHaveValue('重连后保存');
  expect(screen.getByRole('button', { name: '新建' })).toBeEnabled();
});

it('retries a failed bootstrap without another open event and stops after recovery', async () => {
  vi.useFakeTimers();
  const { source, sources, fetcher } = await connectSessionStore();
  source.onerror?.();
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockRejectedValueOnce(new Error('daemon starting'));
  source.onopen?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(useAppStore.getState().backendConnected).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(useAppStore.getState().backendConnected).toBe(true);
  expect(sources).toHaveLength(2);
  expect(source.close).toHaveBeenCalledOnce();
  source.onerror?.();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(useAppStore.getState().backendConnected).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it('reopens a permanently closed stream and cancels a scheduled retry on an earlier recovery', async () => {
  vi.useFakeTimers();
  const { source, sources, fetcher } = await connectSessionStore();
  source.readyState = EventSource.CLOSED;
  source.onerror?.();
  await vi.advanceTimersByTimeAsync(1_100);
  expect(sources).toHaveLength(2);
  expect(useAppStore.getState().backendConnected).toBe(true);
  sources[1].onopen?.();
  sources[1].onerror?.();
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  sources[1].onopen?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(useAppStore.getState().backendConnected).toBe(false);
  window.dispatchEvent(new Event('online'));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sources).toHaveLength(3);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(useAppStore.getState().backendConnected).toBe(true);
});
