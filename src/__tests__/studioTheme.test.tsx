import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import App from '../App';
import { useAppStore } from '../store/useAppStore';

afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
});

it('explains the fixed studio palette and keeps each chosen theme on returning to conversations', () => {
  useAppStore.setState({ onboardingCompleted: true, activeNav: 'rig', theme: 'light' });
  render(<App />);
  const shell = screen.getByRole('navigation', { name: '主导航' }).closest('.app-shell');
  for (const [theme, name, opposite] of [['dark', '深色', '浅色'], ['light', '浅色', '深色']]) {
    const button = screen.getByRole('button', { name: new RegExp('会话.*切到' + name) });
    expect(button.title).toContain('分工页外观固定');
    fireEvent.click(button);
    expect(shell).toHaveAttribute('data-studio', 'rig');
    expect(screen.getByText(new RegExp('会话等页面已切到' + name))).toHaveAttribute('role', 'status');
    fireEvent.click(screen.getByRole('button', { name: '会话' }));
    expect(shell).not.toHaveAttribute('data-studio');
    expect(document.documentElement).toHaveAttribute('data-theme', theme);
    expect(screen.getByRole('button', { name: '切到' + opposite })).toBeVisible();
    expect(JSON.parse(localStorage.getItem('frankenstein-desktop-v2')!).state.theme).toBe(theme);
    fireEvent.click(screen.getByRole('button', { name: '分工' }));
  }
});
