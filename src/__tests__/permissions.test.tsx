import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { PermissionsPage } from '../features/permissions/PermissionsPage';
import { useAppStore } from '../store/useAppStore';

beforeEach(() => {
  useAppStore.setState({ backendConnected: false, policyRules: INITIAL_POLICY_RULES });
  render(<PermissionsPage />);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function addPattern(pattern: string) {
  const category = INITIAL_POLICY_RULES[0].category;
  fireEvent.change(screen.getByLabelText(`为${category}添加规则`), { target: { value: pattern } });
  fireEvent.click(screen.getByLabelText(`添加规则至${category}`));
}

it('removes a single added pattern without clearing its neighbours', () => {
  addPattern('test:unit');
  addPattern('test:ui');
  expect(screen.getByText('test:unit')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: /删除.*test:unit/ }));
  expect(screen.queryByText('test:unit')).toBeNull();
  expect(screen.getByText('test:ui')).toBeVisible();
  expect(screen.getByText('vitest*')).toBeVisible();
});

it('previews current actions and safely quoted patterns as rules change', () => {
  const rule = INITIAL_POLICY_RULES[0];
  const pattern = '*: "test" # [one]';
  addPattern(pattern);
  fireEvent.click(screen.getByText('配置文件预览'));
  const preview = () => screen.getByText(/active_profile:/);
  expect(preview()).toBeVisible();
  expect(preview().textContent).toContain(`${rule.id}: ${JSON.stringify([...rule.patterns, pattern])}`);
  const actions = screen.getByRole('group', { name: `${rule.category}处理方式` });
  fireEvent.click(within(actions).getByText('每次问我'));
  fireEvent.click(screen.getByRole('button', { name: /删除.*# \[one\]/ }));
  expect(preview().textContent).toContain(`${rule.id}: ask`);
  expect(preview().textContent).not.toContain('# [one]');
  for (const { id, patterns } of INITIAL_POLICY_RULES) {
    expect(preview().textContent).toContain(`${id}: ${JSON.stringify(patterns)}`);
  }
});

it('selects the current YAML for manual copying when clipboard access fails and allows retry', async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValueOnce(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  addPattern('test:ui');
  fireEvent.click(screen.getByText('配置文件预览'));
  const yaml = screen.getByText(/active_profile:/).textContent;
  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  expect(await screen.findByRole('status')).toHaveTextContent(/手动复制/);
  expect(screen.queryByText('已复制')).toBeNull();
  const manual = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /手动复制/ });
  expect(manual).toHaveAttribute('readonly');
  await waitFor(() => expect(manual).toHaveFocus());
  expect(manual.value.slice(manual.selectionStart, manual.selectionEnd)).toBe(yaml);

  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  expect(await screen.findByText('已复制')).toBeVisible();
  expect(writeText).toHaveBeenLastCalledWith(yaml);
  expect(manual).not.toBeInTheDocument();
  addPattern('test:more');
  expect(screen.queryByText('已复制')).toBeNull();
});

it('offers manual copy when the clipboard API is missing', async () => {
  vi.stubGlobal('navigator', {});
  fireEvent.click(screen.getByText('配置文件预览'));
  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  expect(await screen.findByRole('textbox', { name: /手动复制/ })).toBeVisible();
  expect(screen.queryByText('已复制')).toBeNull();
});

it('does not report a pending copy as success for a newer configuration', async () => {
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => { complete = resolve; });
  vi.stubGlobal('navigator', { clipboard: { writeText: () => pending } });
  fireEvent.click(screen.getByText('配置文件预览'));
  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  expect(screen.getByRole('button', { name: /复制中/ })).toBeDisabled();
  addPattern('new-test');
  await act(async () => complete());
  expect(screen.queryByText('已复制')).toBeNull();
  expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
});
