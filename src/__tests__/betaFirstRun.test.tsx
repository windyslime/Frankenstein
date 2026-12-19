import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DesktopTitlebar } from '../components/layout/DesktopTitlebar';
import { expect, it, vi } from 'vitest';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { availablePresets, createEmptyRig } from '../data/anatomicalSlots';
import { OnboardingPage } from '../features/onboarding/OnboardingPage';
import { ProvidersPage } from '../features/providers/ProvidersPage';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_MODELS } from './models';

vi.mock('../data/beta', () => ({ isBeta: true }));

it('starts empty and never offers a preset even with matching model IDs', () => {
  expect(INITIAL_PROVIDERS).toEqual([]);
  expect(useAppStore.getState()).toMatchObject({ providers: [], models: [], rigSlots: createEmptyRig() });
  expect(availablePresets(INITIAL_MODELS)).toEqual([]);
});

it('offers setup or skip without requiring a secret or selecting an endpoint', () => {
  const finish = vi.fn();
  useAppStore.setState({ backendConnected: true, providers: [] });
  const guide = render(<OnboardingPage onFinish={finish} />);
  expect(screen.queryByRole('combobox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '暂时跳过' }));
  expect(finish).toHaveBeenCalledWith();
  fireEvent.click(screen.getByRole('button', { name: '添加服务商' }));
  expect(finish).toHaveBeenCalledWith('providers');
  guide.unmount();
  render(<ProvidersPage />);
  fireEvent.click(screen.getByRole('button', { name: '添加服务商' }));
  expect(screen.getByLabelText('Base URL')).toHaveValue('');
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
});

it('can export diagnostics before setup and from the workbench, with only one dialog open', async () => {
  const exportDiagnostics = vi.fn(async () => {});
  vi.stubGlobal('frankensteinDesktop', { isElectron: true, exportDiagnostics });
  try {
    const view = render(<DesktopTitlebar isOnboarding onOpenGuide={vi.fn()} />);
    const button = () => screen.getByRole('button', { name: '导出诊断日志' });
    fireEvent.click(button());
    expect(button()).toBeDisabled();
    await waitFor(() => expect(button()).toBeEnabled());
    view.rerender(<DesktopTitlebar isOnboarding={false} onOpenGuide={vi.fn()} />);
    fireEvent.click(button());
    await waitFor(() => expect(button()).toBeEnabled());
    expect(exportDiagnostics).toHaveBeenCalledTimes(2);
    expect(exportDiagnostics).toHaveBeenCalledWith();
  } finally { vi.unstubAllGlobals(); }
});
