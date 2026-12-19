import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ActivityRail } from '../components/layout/ActivityRail';
import { ComposerBar } from '../features/workbench/ComposerBar';
import { SessionHistory, initialHistoryFilter } from '../features/workbench/SessionHistory';
import { TaskStateStepper } from '../features/workbench/TaskStateStepper';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { useAppStore } from '../store/useAppStore';
import type { PermissionTierId, TaskRecord } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

const [first] = INITIAL_MODELS;

const baseTask: TaskRecord = {
  ...INITIAL_TASKS[0],
  id: 'ime-task-1',
  title: '输入法回归测试',
  coordinatorModelId: first.id,
  running: false,
  paused: false,
  archived: false,
  stream: [
    {
      id: 'u-1',
      seq: 1,
      kind: 'user',
      timestamp: '10:00:00',
      content: '请检查输入法',
    },
  ],
};

beforeEach(() => {
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    tasks: [baseTask],
    activeTaskId: baseTask.id,
    backendConnected: true,
    models: [first],
    providers: INITIAL_PROVIDERS.map((p) => ({ ...p, hasSecret: true, status: 'connected' })),
  });
});

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

it('guards Cmd/Ctrl+Enter against IME composition, keyCode 229, and key repeat', () => {
  const fetchSpy = vi.fn(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', fetchSpy);
  useAppStore.getState().setDraft(baseTask.id, '你好世界');
  render(<ComposerBar task={baseTask} />);
  const textarea = screen.getByLabelText('输入任务或回复');

  fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true, isComposing: true });
  fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, keyCode: 229 });
  fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, repeat: true });

  expect(fetchSpy).not.toHaveBeenCalled();

  fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
  expect(useAppStore.getState().sends[baseTask.id]?.pending).toBe(true);
});

it('falls back safely when activePermissionTier is unknown', () => {
  useAppStore.setState({
    activePermissionTier: 'legacy-unknown' as PermissionTierId,
  });
  render(<ComposerBar task={baseTask} />);
  expect(screen.getByLabelText(/权限设置，当前为/)).toHaveTextContent('沙箱隔离');
});

it('ignores Escape during IME composition in SessionHistory rename and closes on normal Escape', () => {
  render(
    <SessionHistory
      tasks={[baseTask]}
      activeId={baseTask.id}
      filter={initialHistoryFilter}
      onFilter={() => {}}
      onOpen={() => {}}
    />,
  );
  const history = within(screen.getByRole('region', { name: '会话记录' }));
  fireEvent.click(history.getByRole('button', { name: '管理会话' }));
  fireEvent.click(history.getByText('改名'));
  const renameInput = history.getByLabelText('修改会话标题');

  fireEvent.keyDown(renameInput, { key: 'Escape', isComposing: true });
  expect(history.getByLabelText('修改会话标题')).toBeVisible();

  fireEvent.keyDown(renameInput, { key: 'Escape', keyCode: 229 });
  expect(history.getByLabelText('修改会话标题')).toBeVisible();

  fireEvent.keyDown(renameInput, { key: 'Escape' });
  expect(history.queryByLabelText('修改会话标题')).toBeNull();
});

it('ignores Escape during IME composition when dismissing expanded ActivityRail', () => {
  render(<ActivityRail />);
  const toggle = screen.getByRole('button', { name: '展开导航' });
  fireEvent.click(toggle);
  expect(screen.getByRole('button', { name: '收起导航' })).toHaveAttribute('aria-expanded', 'true');

  fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('button', { name: '收起导航' })).toHaveAttribute('aria-expanded', 'true');

  fireEvent.keyDown(window, { key: 'Escape', keyCode: 229 });
  expect(screen.getByRole('button', { name: '收起导航' })).toHaveAttribute('aria-expanded', 'true');

  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.getByRole('button', { name: '展开导航' })).toHaveAttribute('aria-expanded', 'false');
});

it('skips archived tasks when counting pending approvals badge in ActivityRail', () => {
  const permItem = {
    id: 'perm-1',
    seq: 2,
    kind: 'permission' as const,
    timestamp: '10:01:00',
    permission: {
      id: 'perm-1',
      roleTitle: '主执行',
      modelName: first.name,
      commandOrResource: 'rm -rf dist',
      matchedRule: 'shell',
      expectedSideEffect: '删除构建目录',
      scope: 'once' as const,
      decision: 'pending' as const,
    },
  };
  useAppStore.setState({
    tasks: [
      { ...baseTask, id: 'archived-task', archived: true, stream: [permItem] },
      { ...baseTask, id: 'active-task', archived: false, stream: [{ ...permItem, id: 'perm-2' }] },
    ],
  });
  render(<ActivityRail />);
  expect(screen.getByLabelText('1 项待审批')).toHaveTextContent('1');
});

it('disables rerun button in TaskStateStepper when backend is disconnected or coordinator unavailable', () => {
  useAppStore.setState({ backendConnected: false });
  const { rerender } = render(<TaskStateStepper task={baseTask} />);
  expect(screen.getByRole('button', { name: '重新执行' })).toBeDisabled();

  act(() => useAppStore.setState({ backendConnected: true, models: [] }));
  rerender(<TaskStateStepper task={baseTask} />);
  expect(screen.getByRole('button', { name: '重新执行' })).toBeDisabled();

  act(() => useAppStore.setState({ backendConnected: true, models: [first] }));
  rerender(<TaskStateStepper task={baseTask} />);
  expect(screen.getByRole('button', { name: '重新执行' })).toBeEnabled();
});
