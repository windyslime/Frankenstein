import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MarkdownContent } from '../components/ui/MarkdownContent';
import { ConversationStream } from '../features/workbench/ConversationStream';
import { DeliveryDetails } from '../features/workbench/DeliveryDetails';
import { RightInspectorPane } from '../features/workbench/RightInspectorPane';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { draftKey, useAppStore } from '../store/useAppStore';
import type { TaskRecord } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

const [first] = INITIAL_MODELS;

const baseTask: TaskRecord = {
  ...INITIAL_TASKS[0],
  id: 'render-1',
  title: '渲染回归测试',
  coordinatorModelId: first.id,
  running: false,
  paused: false,
  stream: [],
  diffFiles: [
    { path: 'a.ts', additions: 1, deletions: 0, hunks: [{ type: 'add', line: 'const a = 1;' }] },
    { path: 'b.ts', additions: 2, deletions: 0, hunks: [{ type: 'add', line: 'const b = 2;' }] },
  ],
  roleProfiles: [
    {
      ...INITIAL_TASKS[0].roleProfiles[0],
      usedTokens: 500,
      budgetTokens: 0,
    },
  ],
};

beforeEach(() => {
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    backendConnected: true,
    models: [first],
    providers: INITIAL_PROVIDERS.map((p) => ({ ...p, hasSecret: true, status: 'connected' })),
    tasks: [baseTask],
    activeTaskId: baseTask.id,
    inspectorTab: 'evidence',
    selectedDiffFileIdx: 0,
  });
});

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('preserves prose and foo---bar rows when rendering Shangyang deliverableMarkdown', () => {
  const shangyangTask: TaskRecord = {
    ...baseTask,
    mode: 'shangyang',
    deliverableMarkdown: [
      '前置说明段落必须保留。',
      '',
      '| 项目 | 说明 |',
      '| --- | --- |',
      '| foo---bar | 含三连横线的行 |',
      '',
      '后置总结段落。',
    ].join('\n'),
  };
  render(<RightInspectorPane task={shangyangTask} />);
  expect(screen.getByText('前置说明段落必须保留。')).toBeVisible();
  expect(screen.getByText('foo---bar')).toBeVisible();
  expect(screen.getByText('后置总结段落。')).toBeVisible();
});

it('styles legacy verdict with exitCode 0, passedCases 0, and blockers 1 as danger', () => {
  const verdictTask: TaskRecord = {
    ...baseTask,
    stream: [
      {
        id: 'v-1',
        seq: 1,
        kind: 'verdict',
        timestamp: '10:00:00',
        verdict: {
          reviewFindings: { blockers: 1, suggestions: 0 },
          verificationCommand: 'pnpm test',
          exitCode: 0,
          passedCases: 0,
          totalCases: 2,
          recommendation: '存在阻塞问题',
          merged: false,
        },
      },
    ],
  };
  render(<ConversationStream task={verdictTask} onOpenEvidence={() => {}} />);
  const badge = screen.getByText(/退出码 0（0\/2 通过）/);
  expect(badge.getAttribute('style')).toContain('var(--tone-danger-bg)');
  expect(badge.getAttribute('style')).not.toContain('var(--tone-ok-bg)');
});

it('renders a span instead of an anchor for sanitized javascript links in MarkdownContent', () => {
  const { container } = render(<MarkdownContent content="[危险链接](javascript:alert(1))" />);
  expect(container.querySelector('a')).toBeNull();
  expect(screen.getByText('危险链接').tagName).toBe('SPAN');
});

it('guards context budget percentage against budgetTokens 0', () => {
  useAppStore.setState({ inspectorTab: 'roles' });
  render(<RightInspectorPane task={baseTask} />);
  expect(screen.queryByText(/NaN|Infinity/)).toBeNull();
  expect(screen.getByText(/\(0%\)/)).toBeVisible();
});

it('clamps out-of-range selectedDiffFileIdx to 0 so tab highlight matches displayed diff', () => {
  useAppStore.setState({ inspectorTab: 'evidence', selectedDiffFileIdx: 99 });
  render(<RightInspectorPane task={baseTask} />);
  const tabA = screen.getByRole('button', { name: /a\.ts/ });
  const tabB = screen.getByRole('button', { name: /b\.ts/ });
  expect(tabA.className).toContain('bg-[var(--bg-elevated)]');
  expect(tabB.className).not.toContain('bg-[var(--bg-elevated)]');
  expect(screen.getByText('const a = 1;')).toBeVisible();
});

it('defers URL.revokeObjectURL in RightInspectorPane handleExportReport', () => {
  vi.useFakeTimers();
  const createObjectURL = vi.fn(() => 'blob:mock-report');
  const revokeObjectURL = vi.fn();
  const prevCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const prevRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
  Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true, writable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true, writable: true });
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

  try {
    useAppStore.setState({ inspectorTab: 'ledger' });
    render(<RightInspectorPane task={baseTask} />);
    fireEvent.click(screen.getByRole('button', { name: '导出 Markdown' }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-report');
  } finally {
    clickSpy.mockRestore();
    if (prevCreate) Object.defineProperty(URL, 'createObjectURL', prevCreate);
    else delete (URL as { createObjectURL?: unknown }).createObjectURL;
    if (prevRevoke) Object.defineProperty(URL, 'revokeObjectURL', prevRevoke);
    else delete (URL as { revokeObjectURL?: unknown }).revokeObjectURL;
  }
});

it('shows fallback message when DeliveryDetails screenshot image fails to load', () => {
  render(
    <DeliveryDetails
      delivery={{
        mode: 'standard',
        tier: 'sandbox',
        maxWaves: 2,
        selected: 'A',
        candidates: [
          {
            id: 'A',
            wave: 1,
            passed: true,
            score: 90,
            blockers: [],
            checks: [],
            evidence: [
              {
                id: 'E-img',
                kind: 'browser',
                label: '首页截图',
                log: 'ok',
                ok: true,
                screenshot: '/tmp/ev/home.png',
              },
            ],
          },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByText(/首页截图/));
  fireEvent.error(screen.getByAltText('首页截图'));
  expect(screen.getByRole('status')).toHaveTextContent('截图加载失败，无法预览（首页截图）');
});

it('preserves followingLatest = false when filter switch clamps scroll height', () => {
  const streamTask: TaskRecord = {
    ...baseTask,
    stream: [
      { id: 'u1', seq: 1, kind: 'user', timestamp: '10:00', content: '需求' },
      { id: 'a1', seq: 2, kind: 'agent', timestamp: '10:01', content: '响应' },
      {
        id: 'p1',
        seq: 3,
        kind: 'patch',
        timestamp: '10:02',
        patch: { worktree: 'wt', branch: 'main', files: [], summary: '修改' },
      },
    ],
  };
  const { container } = render(<ConversationStream task={streamTask} onOpenEvidence={() => {}} />);
  const scroller = container.querySelector('.stream-scroll') as HTMLDivElement;
  Object.defineProperty(scroller, 'clientHeight', { value: 200, configurable: true });
  Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(scroller, 'scrollTop', { value: 120, writable: true, configurable: true });

  // User scrolls up on 'all'
  fireEvent.scroll(scroller);

  // Switch to shorter governance filter and simulate browser scroll clamp
  fireEvent.click(screen.getByRole('button', { name: '权限与改动' }));
  Object.defineProperty(scroller, 'scrollHeight', { value: 200, configurable: true });
  scroller.scrollTop = 0;
  fireEvent.scroll(scroller);

  // Return to 'all' where full scrollHeight is restored
  Object.defineProperty(scroller, 'scrollHeight', { value: 1000, configurable: true });
  fireEvent.click(screen.getByRole('button', { name: '全部' }));

  expect(scroller.scrollTop).toBe(120);
});

it('disables empty custom interview confirm button and prevents fetch', () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal('fetch', fetchSpy);
  const interviewTask: TaskRecord = {
    ...baseTask,
    stream: [
      {
        id: 'iv-1',
        seq: 1,
        kind: 'interview',
        timestamp: '10:00:00',
        interview: {
          question: '请选择目标',
          options: [{ id: 'opt-1', label: '选项一' }],
        },
      },
    ],
  };
  render(<ConversationStream task={interviewTask} onOpenEvidence={() => {}} />);
  const confirmBtn = screen.getByRole('button', { name: '确定' });
  expect(confirmBtn).toBeDisabled();
  fireEvent.click(confirmBtn);
  expect(fetchSpy).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('补充其他要求'), { target: { value: '   ' } });
  expect(confirmBtn).toBeDisabled();
  fireEvent.change(screen.getByLabelText('补充其他要求'), { target: { value: '自定义目标' } });
  expect(confirmBtn).toBeEnabled();
});

it('guides an unverified legacy verdict back to a draft without publishing or spending a turn', () => {
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const task: TaskRecord = {
    ...baseTask, workspacePath: '/current', projectStartSeq: 2,
    stream: [
      { id: 'past', seq: 1, kind: 'user', timestamp: '09:30', content: '旧工作区需求' },
      { id: 'request', seq: 2, kind: 'user', timestamp: '10:00', content: '修复导出' },
      { id: 'legacy', seq: 3, kind: 'verdict', timestamp: '10:01', verdict: {
        reviewFindings: { blockers: 0, suggestions: 0 }, verificationCommand: 'pnpm test',
        exitCode: 0, passedCases: 1, totalCases: 1, recommendation: '已完成', merged: false,
      } },
    ],
  };
  useAppStore.setState({ tasks: [task] });
  const view = render(<ConversationStream task={task} onOpenEvidence={() => {}} />);
  expect(screen.queryByRole('button', { name: '写入本地文件' })).toBeNull();
  expect(screen.getByText(/旧版结果.*重新验证/)).toBeVisible();
  const restore = () => screen.queryByRole('button', { name: '将需求填入草稿' });
  fireEvent.click(restore()!);
  const key = draftKey(task);
  expect(useAppStore.getState().drafts[key]?.text).toBe('修复导出');
  expect(restore()).toBeNull();
  act(() => useAppStore.getState().setDraft(task.id, ''));
  view.rerender(<ConversationStream task={{ ...task, projectStartSeq: 4 }} onOpenEvidence={() => {}} />);
  expect(restore()).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});
