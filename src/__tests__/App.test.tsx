import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import App from '../App';
import { buildAssignmentsFromPreset, RIG_PRESETS } from '../data/anatomicalSlots';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { INITIAL_MODELS } from './models';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { INITIAL_TASKS } from './initialTasks';
import { useAppStore } from '../store/useAppStore';

describe('Frankenstein Desktop App', () => {
  beforeEach(() => {
    localStorage.clear();
    useAppStore.setState({
      activeNav: 'rig',
      mode: 'frankenstein',
      theme: 'light',
      onboardingCompleted: true,
      providers: INITIAL_PROVIDERS.map(p => ({ ...p, status: 'connected', hasSecret: true })),
      models: INITIAL_MODELS,
      activePresetId: RIG_PRESETS[0].id,
      rigSlots: buildAssignmentsFromPreset(RIG_PRESETS[0]),
      tasks: INITIAL_TASKS,
      activeTaskId: INITIAL_TASKS[0].id,
      activePermissionTier: 'sandbox',
      policyRules: INITIAL_POLICY_RULES,
      selectedCandidateModelId: null,
    });
  });

  it('lets a first-time user skip setup and reopen it from the title bar', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ onboardingCompleted: false, backendConnected: false });

    const { unmount } = render(<App />);

    expect(screen.getByRole('heading', { name: '欢迎使用弗兰肯斯坦' })).toBeInTheDocument();
    expect(screen.getByLabelText('服务商')).toHaveValue('anthropic');
    expect(screen.getByRole('button', { name: '测试并保存' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: '暂时跳过' }));
    expect(screen.getByRole('heading', { name: '分工' })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('frankenstein-desktop-v2') ?? '{}').state.onboardingCompleted).toBe(true);

    unmount();
    render(<App />);
    expect(screen.queryByRole('heading', { name: '欢迎使用弗兰肯斯坦' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '新手引导' }));
    expect(screen.getByRole('heading', { name: '欢迎使用弗兰肯斯坦' })).toBeInTheDocument();
  });

  it('scopes the studio palette to the entire rig shell and restores the preferred theme', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ activeNav: 'providers', theme: 'dark' });
    render(<App />);
    const shell = screen.getByRole('navigation').closest('.app-shell');
    expect(shell).not.toHaveAttribute('data-studio');
    await user.click(screen.getByRole('button', { name: '分工' }));
    expect(shell).toHaveAttribute('data-studio', 'rig');
    await user.click(screen.getByRole('button', { name: '新手引导' }));
    expect(shell).not.toHaveAttribute('data-studio');
    await user.click(screen.getByRole('button', { name: '暂时跳过' }));
    expect(shell).toHaveAttribute('data-studio', 'rig');
    await user.click(screen.getByRole('button', { name: '模型' }));
    expect(shell).not.toHaveAttribute('data-studio');
    expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
  });

  it('handles empty sessions, catalog and replay with no fake models or pending approvals', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ ...useAppStore.getInitialState(), onboardingCompleted: true });
    render(<App />);
    expect(screen.getByRole('button', { name: '前往模型设置' })).toBeVisible();
    expect(screen.queryByText(/Claude Opus|GPT-5.2/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '回放' }));
    expect(screen.getByText('暂无回放记录')).toBeVisible();
    expect(screen.queryByText(/40 个真实/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '会话' }));
    expect(screen.getByRole('heading', { name: '还没有会话' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: '新建会话' }));
    await user.type(screen.getByLabelText('新会话标题'), '第一条任务');
    await user.click(screen.getByRole('button', { name: '新建' }));
    expect(screen.getByRole('heading', { name: '第一条任务' })).toBeVisible();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    expect(useAppStore.getState().tasks[0].coordinatorModelId).toBe('');
  });

  it('renders Rig Studio homepage with 8 humanoid puzzle slots and real official brand SVGs', () => {
    render(<App />);

    expect(screen.getByRole('heading', { name: '分工' })).toBeInTheDocument();
    expect(screen.getByText('可用模型')).toBeInTheDocument();
    expect(screen.getByTestId('puzzle-slot-head')).toBeInTheDocument();
    expect(screen.getByTestId('puzzle-slot-legs')).toBeInTheDocument();
    expect(screen.getByTestId('hud-card-head')).toHaveTextContent('主控');
    expect(screen.getByTestId('candidate-model-minimax-m4')).toBeInTheDocument();

    // Verify real official @lobehub/icons-static-svg logos are rendered without leaking <title> text
    const headCard = screen.getByTestId('hud-card-head');
    const brandSpan = headCard.querySelector('[data-brand-icon="anthropic:claude-opus-4-6"]');
    expect(brandSpan).not.toBeNull();
    expect(brandSpan?.querySelector('svg')).not.toBeNull();
    expect(brandSpan?.querySelector('title')).toBeNull();
  });

  it('assigns a candidate model to the humanoid head slot via click-to-mount and drag-and-drop', async () => {
    const user = userEvent.setup();
    render(<App />);

    // Click candidate MiniMax-M4, then click puzzle head slot
    await user.click(screen.getByTestId('candidate-model-minimax-m4'));
    await user.click(screen.getByTestId('puzzle-slot-head'));
    expect(screen.getByTestId('hud-card-head')).toHaveTextContent('MiniMax-M4');

    // Drag and drop DeepSeek Reasoner onto chest callout
    const dragData: Record<string, string> = {};
    const dataTransfer = {
      get types() {
        return Object.keys(dragData);
      },
      setData: (k: string, v: string) => {
        dragData[k] = v;
      },
      getData: (k: string) => dragData[k] ?? '',
      effectAllowed: 'copy',
      dropEffect: 'copy',
    };
    fireEvent.dragStart(screen.getByTestId('candidate-model-deepseek-reasoner'), {
      dataTransfer,
    });
    fireEvent.dragOver(screen.getByTestId('hud-card-chest'), { dataTransfer });
    fireEvent.drop(screen.getByTestId('hud-card-chest'), { dataTransfer });

    expect(screen.getByTestId('hud-card-chest')).toHaveTextContent(
      'DeepSeek Reasoner',
    );
  });

  it('requires confirmation before clearing rig or enabling Turbo permission tier', async () => {
    const user = userEvent.setup();
    render(<App />);

    // Attempt Clear Rig
    await user.click(screen.getByRole('button', { name: '清空' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('清空当前全部分工？');
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.getByTestId('hud-card-head')).toHaveTextContent('Claude Opus 4.6');

    // Switch to Permissions and attempt Turbo
    await user.click(screen.getByRole('button', { name: '权限' }));
    await user.click(screen.getByRole('button', { name: /Turbo/ }));
    const turboDialog = screen.getByRole('alertdialog');
    expect(turboDialog).toHaveTextContent('不再逐条弹窗确认');
    expect(useAppStore.getState().activePermissionTier).toBe('sandbox');

    await user.click(within(turboDialog).getByRole('button', { name: '确认开启' }));
    expect(useAppStore.getState().activePermissionTier).toBe('turbo');
  });

  it('keeps pending coordinator selection, history and drafts intact offline', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /去对话/ }));

    // Select MiniMax-M4 as next coordinator model
    const select = screen.getByLabelText('切换主控模型');
    expect(select.closest('.composer-send-controls')).not.toBeNull();
    expect(select.closest('.task-controlbar')).toBeNull();
    await user.selectOptions(select, 'minimax-m4');

    expect(
      screen.getByText('已选 MiniMax-M4，下一条消息起生效'),
    ).toBeInTheDocument();
    await user.selectOptions(select, 'claude-opus-4-6');
    expect(screen.queryByText('下轮生效')).not.toBeInTheDocument();
    await user.selectOptions(select, 'minimax-m4');

    // An offline client must not invent model replies or compression results.
    const before = useAppStore.getState().tasks;
    const textarea = screen.getByLabelText('输入任务或回复');
    await user.type(textarea, '补充并发超时边界测试');
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(textarea).toHaveValue('补充并发超时边界测试');
    expect(screen.getByRole('button', { name: /生成本地摘要/ })).toBeDisabled();
    expect(useAppStore.getState().tasks).toBe(before);

    const banners = screen.getAllByTestId('summary-banner');
    expect(banners.length).toBeGreaterThanOrEqual(1);
    const viewButtons = screen.getAllByRole('button', { name: /查看摘要/ });
    await user.click(viewButtons[viewButtons.length - 1]);
    expect(screen.getAllByText(/保留需求：/).length).toBeGreaterThanOrEqual(1);
  });

  it('renders Markdown output with GFM tables, code, and safe links during streaming', () => {
    const task = structuredClone(INITIAL_TASKS[0]);
    task.stream = [{
      id: 'markdown-response', seq: 1, kind: 'agent', timestamp: '12:00:00', streaming: true,
      content: '# 执行结果\n\n**已完成**，检查 `src/App.tsx`。\n\n1. 修改界面\n2. 验证行为\n\n```ts\nconst ready = true;\n```\n\n| 项目 | 状态 |\n| --- | --- |\n| 界面 | 通过 |\n\n- [x] 检查完成\n\n[查看说明](https://example.com)\n\n[错误链接](javascript:alert(1))\n\n<script>alert(1)</script>',
    }];
    useAppStore.setState({ activeNav: 'workbench', tasks: [task], activeTaskId: task.id });
    const { container } = render(<App />);

    expect(screen.getByRole('heading', { name: '执行结果' })).toBeInTheDocument();
    expect(screen.getByText('已完成', { selector: 'strong' })).toBeInTheDocument();
    expect(screen.getByRole('table')).toHaveTextContent('界面通过');
    expect(container.querySelector('pre code')).toHaveTextContent('const ready = true;');
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.getByRole('link', { name: '查看说明' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
  });

  it('collapses composer permissions and supports switching, dismissing, and confirming Turbo', async () => {
    const user = userEvent.setup();
    useAppStore.setState({ activeNav: 'workbench' });
    render(<App />);
    const trigger = screen.getByLabelText('权限设置，当前为沙箱隔离');
    const menu = trigger.closest('details')!;
    expect(menu).not.toHaveAttribute('open');
    expect(screen.getByRole('group', { name: '快捷权限档位' })).not.toBeVisible();

    await user.click(trigger);
    await user.click(within(screen.getByRole('group', { name: '快捷权限档位' })).getByRole('button', { name: /按规则自动/ }));
    expect(useAppStore.getState().activePermissionTier).toBe('auto');
    expect(menu).not.toHaveAttribute('open');

    await user.click(screen.getByLabelText('权限设置，当前为按规则自动'));
    await user.keyboard('{Escape}');
    expect(menu).not.toHaveAttribute('open');
    await user.click(screen.getByLabelText('权限设置，当前为按规则自动'));
    await user.click(within(screen.getByRole('group', { name: '快捷权限档位' })).getByRole('button', { name: /Turbo/ }));
    expect(useAppStore.getState().activePermissionTier).toBe('auto');
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认开启' }));
    expect(useAppStore.getState().activePermissionTier).toBe('turbo');
  });

  it('syncs newly added model from ProvidersPage to RigStudio candidate sidebar', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: '模型' }));
    await user.click(screen.getByRole('button', { name: /添加模型/ }));

    await user.type(screen.getByLabelText('显示名称'), 'Kimi-K2-Coder');
    await user.type(screen.getByLabelText('Model ID'), 'kimi-k2-coder');
    const modal = screen.getByRole('dialog');
    await user.click(within(modal).getByRole('button', { name: '添加模型' }));

    await user.click(screen.getByRole('button', { name: '分工' }));
    const search = screen.getByLabelText('搜索可用模型');
    await user.type(search, 'Kimi-K2-Coder');
    const sidebar = screen.getByLabelText('可用模型栏');
    expect(within(sidebar).getByText('Kimi-K2-Coder')).toBeInTheDocument();
  });
});
