import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkbenchPage } from '../features/workbench/WorkbenchPage';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_TASKS } from './initialTasks';

const task = { ...INITIAL_TASKS[0], id: 'local', stream: INITIAL_TASKS[0].stream.slice(0, 1), ledger: [] };

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

it('shows the summary only after confirmation, reports failure and lets the user retry without a model', async () => {
  useAppStore.setState({ tasks: [task], activeTaskId: task.id, backendConnected: true, models: [] });
  let acknowledge!: (response: Response) => void;
  const request = vi.fn(() => new Promise<Response>(resolve => { acknowledge = resolve; }));
  vi.stubGlobal('fetch', request);
  render(<WorkbenchPage />);
  const create = screen.getByRole('button', { name: '生成本地摘要' });
  fireEvent.click(create);
  expect(create).toBeDisabled();
  expect(request).toHaveBeenCalledWith('/api/tasks/local/summary', expect.objectContaining({ method: 'POST' }));
  expect(screen.queryByText('查看摘要')).toBeNull();
  await act(async () => acknowledge(Response.json({ ok: false, error: '会话正在执行' }, { status: 409 })));
  expect(screen.getByRole('alert')).toHaveTextContent('会话正在执行');
  expect(screen.queryByText('查看摘要')).toBeNull();
  fireEvent.click(create);
  const summary = {
    id: 'snapshot', kind: 'task_summary', seq: 2, timestamp: '12:34:56',
    summary: { preservedRequirements: ['目标'], preservedDecisions: ['决策'], pendingItems: ['待办'] },
  };
  await act(async () => acknowledge(Response.json({
    ok: true, task: { ...task, stream: [...task.stream, summary] },
  })));
  expect(screen.queryByRole('alert')).toBeNull();
  const banner = within(screen.getByTestId('summary-banner'));
  expect(banner.getByText(/未压缩上下文/)).toBeVisible();
  fireEvent.click(banner.getByRole('button', { name: '查看摘要' }));
  expect(banner.getByText('决策')).toBeVisible();
  expect(banner.getByText('待办')).toBeVisible();
});

it('does not present old fabricated estimates or a model attribution as a compression result', () => {
  const old = INITIAL_TASKS[0].stream[3];
  useAppStore.setState({
    tasks: [{ ...task, stream: [...task.stream, old] }], activeTaskId: task.id, backendConnected: true,
  });
  render(<WorkbenchPage />);
  const banner = screen.getByTestId('summary-banner');
  fireEvent.click(within(banner).getByRole('button', { name: '查看摘要' }));
  expect(banner).toHaveTextContent(old.compression!.preservedRequirements[0]);
  expect(banner).not.toHaveTextContent(/68\.4K|19\.2K|已自动压缩|整理模型/);
});
