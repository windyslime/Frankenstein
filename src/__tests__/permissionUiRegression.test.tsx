import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDangerDialog } from '../components/ui/ConfirmDangerDialog';
import { InfoTooltip } from '../components/ui/InfoTooltip';
import { ProviderBrandIcon } from '../components/ui/ProviderBrandIcon';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { PermissionsPage } from '../features/permissions/PermissionsPage';
import { costCoverage, estimateUsage } from '../services/pricing';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_MODELS } from './models';

beforeEach(() => {
  useAppStore.setState({
    ...useAppStore.getInitialState(),
    backendConnected: false,
    activePermissionTier: 'sandbox',
    policyRules: INITIAL_POLICY_RULES,
  });
});

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
});

describe('Permissions and shared UI regressions', () => {
  it('sets aria-pressed accurately on rule action buttons and gates relaxing sensitive rules', async () => {
    const user = userEvent.setup();
    render(<PermissionsPage />);

    const secretsRule = INITIAL_POLICY_RULES.find((r) => r.id === 'rule-secrets')!;
    const group = screen.getByRole('group', { name: `${secretsRule.category}处理方式` });
    const allowBtn = within(group).getByRole('button', { name: '直接允许' });
    const denyBtn = within(group).getByRole('button', { name: '直接拒绝' });

    expect(denyBtn).toHaveAttribute('aria-pressed', 'true');
    expect(allowBtn).toHaveAttribute('aria-pressed', 'false');

    await user.click(allowBtn);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toBeVisible();
    // Action should not change before confirmation
    expect(useAppStore.getState().policyRules.find((r) => r.id === 'rule-secrets')?.action).toBe('deny');

    await user.click(within(dialog).getByRole('button', { name: '确认允许' }));
    expect(useAppStore.getState().policyRules.find((r) => r.id === 'rule-secrets')?.action).toBe('allow');
    expect(allowBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('submits pattern on Enter and rejects blank or duplicate patterns without clearing input', () => {
    render(<PermissionsPage />);
    const rule = INITIAL_POLICY_RULES[0];
    const input = screen.getByLabelText(`为${rule.category}添加规则`) as HTMLInputElement;

    // Whitespace-only submit keeps input and shows alert
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.submit(input.closest('form')!);
    expect(input.value).toBe('   ');
    expect(screen.getByRole('alert')).toHaveTextContent('请输入匹配项');

    // Duplicate submit keeps input and shows alert
    fireEvent.change(input, { target: { value: rule.patterns[0] } });
    fireEvent.submit(input.closest('form')!);
    expect(input.value).toBe(rule.patterns[0]);
    expect(screen.getByRole('alert')).toHaveTextContent('已存在');

    // Valid pattern via Enter clears input and adds pattern
    fireEvent.change(input, { target: { value: 'pnpm lint' } });
    fireEvent.submit(input.closest('form')!);
    expect(input.value).toBe('');
    expect(screen.getByText('pnpm lint')).toBeVisible();
  });

  it('does not open redundant Turbo dialog when Turbo is already active', () => {
    useAppStore.setState({ activePermissionTier: 'turbo' });
    render(<PermissionsPage />);
    fireEvent.click(screen.getByRole('button', { name: /全权放行/ }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('safely quotes special-character model IDs in generated YAML', () => {
    const specialModel = {
      ...INITIAL_MODELS[0],
      id: 'special-1',
      providerId: 'prov-1',
      modelId: 'foo:bar #1',
    };
    const state = useAppStore.getState();
    useAppStore.setState({
      providers: [{ id: 'prov-1', name: 'P1', protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiKeyRef: 'KEYCHAIN://P1', accentColor: '#fff', status: 'connected', cacheProfile: { verifiedDate: '', sessionContinuity: '', responseIdTtl: '', cacheType: 'stateless', cacheTtl: '', notes: '' } }],
      models: [specialModel],
      rigSlots: {
        ...state.rigSlots,
        head: { ...state.rigSlots.head, modelId: specialModel.id, backupModelId: specialModel.id },
      },
    });
    render(<PermissionsPage />);
    fireEvent.click(screen.getByText('配置文件预览'));
    const yaml = screen.getByText(/active_profile:/).textContent ?? '';
    expect(yaml).toContain('model: "prov-1/foo:bar #1"');
    expect(yaml).toContain('backup_models: ["prov-1/foo:bar #1"]');
  });

  it('manages focus, Tab trapping, Escape isolation, aria-describedby, and pending lock in ConfirmDangerDialog', async () => {
    const onConfirm = vi.fn();

    function Harness() {
      const [open, setOpen] = useState(false);
      const [pending, setPending] = useState(false);
      const [parentExpanded, setParentExpanded] = useState(true);
      return (
        <div
          onKeyDown={(e) => {
            if (e.key === 'Escape') setParentExpanded(false);
          }}
        >
          <span data-testid="parent-state">{parentExpanded ? 'open' : 'closed'}</span>
          <button type="button" onClick={() => setOpen(true)}>触发删除</button>
          <button type="button" onClick={() => setPending(true)}>设为处理中</button>
          <ConfirmDangerDialog
            open={open}
            pending={pending}
            title="危险操作"
            consequence="此操作不可撤销"
            onConfirm={onConfirm}
            onCancel={() => setOpen(false)}
          />
        </div>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: '触发删除' });
    trigger.focus();
    await user.click(trigger);

    const dialog = screen.getByRole('alertdialog');
    const descId = dialog.getAttribute('aria-describedby');
    expect(descId).toBeTruthy();
    expect(document.getElementById(descId!)).toHaveTextContent('此操作不可撤销');

    const cancelBtn = within(dialog).getByRole('button', { name: '取消' });
    const confirmBtn = within(dialog).getByRole('button', { name: '确认' });
    const closeBtn = within(dialog).getByRole('button', { name: '关闭弹窗' });
    expect(cancelBtn).toHaveFocus();

    // Tab wraps from Confirm back to Close button inside dialog
    confirmBtn.focus();
    await user.tab();
    expect(closeBtn).toHaveFocus();

    // Escape closes dialog, restores focus, and does NOT collapse parent state
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('parent-state')).toHaveTextContent('open');
    expect(trigger).toHaveFocus();

    // When pending, confirm button is disabled and ignores clicks
    await user.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: '设为处理中' }));
    const pendingConfirm = within(screen.getByRole('alertdialog')).getByRole('button', { name: '处理中…' });
    expect(pendingConfirm).toBeDisabled();
    fireEvent.click(pendingConfirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('keeps InfoTooltip open on focus+click and dismisses on Escape', async () => {
    const user = userEvent.setup();
    render(<InfoTooltip label="帮助说明" content="详细提示文案" />);
    const btn = screen.getByRole('button', { name: '帮助说明' });
    act(() => btn.focus());
    await user.click(btn);
    expect(screen.getByRole('tooltip')).toHaveTextContent('详细提示文案');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('preserves nested rect dimensions on fallback ProviderBrandIcon and does not classify Client as CLI', () => {
    const { container } = render(<ProviderBrandIcon providerId="custom-client" name="Client API" />);
    const svg = container.querySelector('svg')!;
    const rect = svg.querySelector('rect')!;
    expect(rect.getAttribute('width')).toBe('16');
    expect(rect.getAttribute('height')).toBe('16');
    expect(svg.getAttribute('stroke-width')).toBe('1.8');
    expect(svg.getAttribute('width')).toBe('100%');
    expect(svg.getAttribute('height')).toBe('100%');
  });

  it('reports cache split anomaly instead of missing input usage when cachedInputTokens > inputTokens', () => {
    const model = { ...INITIAL_MODELS[0], inputPricePer1M: 5, cachedInputPricePer1M: 1, outputPricePer1M: 10 };
    const est = estimateUsage(model, { inputTokens: 100, cachedInputTokens: 120, outputTokens: 10 });
    const coverage = costCoverage(est);
    expect(coverage).toContain('输入缓存拆分异常');
    expect(coverage).not.toContain('缺输入用量');
  });
});
