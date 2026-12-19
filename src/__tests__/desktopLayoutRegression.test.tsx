import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopTitlebar } from '../components/layout/DesktopTitlebar';
import { useAppStore } from '../store/useAppStore';
import {
  assertTrustedIpcSender,
  clampBoundsToWorkArea,
  createNavigationGuard,
  createWindowOpenHandler,
  getAllowedOrigin,
  isAllowedAppUrl,
  isSafeExternalUrl,
  parseDaemonPort,
  resolveTargetUrl,
  validateWindowBounds,
// @ts-expect-error Electron ESM helper has no separate declaration file.
} from '../../electron/windowGuards.mjs';

function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((value) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(a: string, b: string): number {
  const [l1, l2] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

function readBlock(css: string, selector: string): string {
  const idx = css.indexOf(`${selector} {`);
  expect(idx, `missing selector block: ${selector}`).toBeGreaterThanOrEqual(0);
  const start = css.indexOf('{', idx);
  let depth = 0;
  for (let i = start; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return css.slice(start + 1, i);
    }
  }
  throw new Error(`unclosed block for ${selector}`);
}

function readCssVar(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{6})`));
  expect(match, `missing CSS variable ${name}`).not.toBeNull();
  return match![1];
}

describe('Electron windowGuards', () => {
  const origin = getAllowedOrigin('http://127.0.0.1:8787');

  it('validates ports and target URLs safely', () => {
    expect(parseDaemonPort(undefined)).toBe(8787);
    expect(parseDaemonPort('9123')).toBe(9123);
    expect(() => parseDaemonPort('abc')).toThrow();
    expect(() => parseDaemonPort('70000')).toThrow();
    expect(() => parseDaemonPort('0')).toThrow();
    expect(resolveTargetUrl({ isPackaged: true, env: { FRANKENSTEIN_PORT: '9001' } })).toBe('http://127.0.0.1:9001');
    expect(() => resolveTargetUrl({ isPackaged: false, env: { VITE_DEV_SERVER_URL: 'file:///etc/passwd' } })).toThrow();
    expect(() => resolveTargetUrl({ isPackaged: false, env: { VITE_DEV_SERVER_URL: 'javascript:alert(1)' } })).toThrow();
  });

  it('allows only app origin for navigation and only http/https externally', () => {
    expect(isAllowedAppUrl('http://127.0.0.1:8787/workbench', origin)).toBe(true);
    expect(isAllowedAppUrl('http://127.0.0.1:5173/', origin)).toBe(false);
    expect(isAllowedAppUrl('https://evil.example/', origin)).toBe(false);
    expect(isAllowedAppUrl('javascript:alert(1)', origin)).toBe(false);
    expect(isAllowedAppUrl('file:///etc/passwd', origin)).toBe(false);
    expect(isAllowedAppUrl('data:text/html,<script>', origin)).toBe(false);

    expect(isSafeExternalUrl('https://example.com/docs')).toBe(true);
    expect(isSafeExternalUrl('http://example.com')).toBe(true);
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeExternalUrl('file:///tmp/a')).toBe(false);
    expect(isSafeExternalUrl('data:text/html,hi')).toBe(false);

    const openExternal = vi.fn().mockResolvedValue(undefined);
    const handler = createWindowOpenHandler(origin, openExternal);
    expect(handler({ url: 'https://docs.example.com' })).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledWith('https://docs.example.com');
    expect(handler({ url: 'javascript:alert(1)' })).toEqual({ action: 'deny' });
    expect(handler({ url: 'file:///etc/hosts' })).toEqual({ action: 'deny' });
    expect(handler({ url: 'data:text/html,x' })).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledTimes(1);

    const guard = createNavigationGuard(origin);
    const okEvent = { preventDefault: vi.fn() };
    guard(okEvent, 'http://127.0.0.1:8787/settings');
    expect(okEvent.preventDefault).not.toHaveBeenCalled();

    const badEvent = { preventDefault: vi.fn() };
    guard(badEvent, 'https://evil.example/');
    expect(badEvent.preventDefault).toHaveBeenCalledOnce();
  });

  it('rejects untrusted IPC sender origins', () => {
    expect(() =>
      assertTrustedIpcSender({ senderFrame: { url: 'http://127.0.0.1:8787/' } }, origin),
    ).not.toThrow();
    expect(() =>
      assertTrustedIpcSender({ sender: { getURL: () => 'http://127.0.0.1:8787/rig' } }, origin),
    ).not.toThrow();
    expect(() =>
      assertTrustedIpcSender({ senderFrame: { url: 'https://evil.example/' } }, origin),
    ).toThrow(/untrusted origin/i);
    expect(() =>
      assertTrustedIpcSender({ senderFrame: { url: 'file:///app/index.html' } }, origin),
    ).toThrow(/untrusted origin/i);
    expect(() => assertTrustedIpcSender({}, origin)).toThrow(/untrusted origin/i);
  });

  it('clamps bounds to 1024x768 work area and discards disconnected monitor positions', () => {
    const defaults = { width: 1440, height: 900, minWidth: 1120, minHeight: 720 };
    const smallDisplay = { workArea: { x: 0, y: 0, width: 1024, height: 768 } };
    expect(clampBoundsToWorkArea(defaults, smallDisplay.workArea)).toEqual({
      width: 1024,
      height: 768,
      minWidth: 1024,
      minHeight: 720,
    });

    const scaledDisplay = { workArea: { x: 0, y: 0, width: 1280, height: 720 } };
    expect(clampBoundsToWorkArea(defaults, scaledDisplay.workArea)).toEqual({
      width: 1280,
      height: 720,
      minWidth: 1120,
      minHeight: 720,
    });

    // Disconnected external monitor at x=3000 falls back cleanly to primary display.
    expect(
      validateWindowBounds(
        { x: 3000, y: 50, width: 1400, height: 850 },
        [smallDisplay],
        defaults,
      ),
    ).toEqual({
      width: 1024,
      height: 768,
      minWidth: 1024,
      minHeight: 720,
    });

    // Saved window on valid monitor is clamped inside its work area.
    expect(
      validateWindowBounds(
        { x: 200, y: 100, width: 1500, height: 900 },
        [scaledDisplay],
        defaults,
      ),
    ).toEqual({
      x: 0,
      y: 0,
      width: 1280,
      height: 720,
      minWidth: 1120,
      minHeight: 720,
    });
  });
});

describe('DesktopTitlebar macOS fullscreen handling', () => {
  afterEach(() => {
    delete window.frankensteinDesktop;
    act(() => useAppStore.setState(useAppStore.getInitialState(), true));
    vi.restoreAllMocks();
  });

  it('toggles data-mac off on fullscreen change and unsubscribes on unmount', async () => {
    let emitFullscreen: ((value: boolean) => void) | undefined;
    const unsubscribe = vi.fn();
    Object.defineProperty(window, 'frankensteinDesktop', {
      configurable: true,
      writable: true,
      value: {
        isElectron: true,
        platform: 'darwin',
        pickDirectory: vi.fn().mockResolvedValue(null),
        isFullScreen: vi.fn().mockResolvedValue(false),
        onFullScreenChange: vi.fn((cb: (value: boolean) => void) => {
          emitFullscreen = cb;
          return unsubscribe;
        }),
      },
    });

    const { unmount } = render(<DesktopTitlebar isOnboarding={false} onOpenGuide={() => {}} />);
    const header = screen.getByRole('banner');
    expect(header).toHaveAttribute('data-mac', 'true');

    await act(async () => {
      emitFullscreen?.(true);
    });
    expect(header).toHaveAttribute('data-mac', 'false');

    await act(async () => {
      emitFullscreen?.(false);
    });
    expect(header).toHaveAttribute('data-mac', 'true');

    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('prefers desktop bridge platform over navigator.platform', () => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    Object.defineProperty(window, 'frankensteinDesktop', {
      configurable: true,
      writable: true,
      value: {
        isElectron: true,
        platform: 'win32',
        pickDirectory: vi.fn().mockResolvedValue(null),
      },
    });
    render(<DesktopTitlebar isOnboarding={false} onOpenGuide={() => {}} />);
    expect(screen.getByRole('banner')).toHaveAttribute('data-mac', 'false');
  });
});

describe('Stylesheet contrast and layout regressions', () => {
  const indexCss = readFileSync(resolve(process.cwd(), 'src/styles/index.css'), 'utf8');
  const rigCss = readFileSync(resolve(process.cwd(), 'src/styles/rig-studio.css'), 'utf8');
  const workspaceCss = readFileSync(resolve(process.cwd(), 'src/styles/workspace.css'), 'utf8');

  it('defines --font-mono in index.css', () => {
    expect(indexCss).toMatch(/--font-mono\s*:/);
  });

  it('defines dark-compatible semantic tone variables in rig-studio.css with >= 4.5:1 contrast', () => {
    const frankBlock = readBlock(rigCss, '.app-shell[data-studio="rig"]');
    const frankSurface = readCssVar(frankBlock, '--bg-surface');
    const frankText = readCssVar(frankBlock, '--text-primary');
    const frankDangerBg = readCssVar(frankBlock, '--tone-danger-bg');
    const frankDangerText = readCssVar(frankBlock, '--tone-danger-text');
    expect(readCssVar(frankBlock, '--tone-ok-bg')).toBeTruthy();
    expect(readCssVar(frankBlock, '--tone-ok-text')).toBeTruthy();
    expect(readCssVar(frankBlock, '--tone-warn-bg')).toBeTruthy();
    expect(contrastRatio(frankDangerText, frankSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(frankDangerText, frankDangerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(frankText, frankDangerBg)).toBeGreaterThanOrEqual(4.5);

    const shangBlock = readBlock(rigCss, '.app-shell[data-studio="rig"][data-mode="shangyang"]');
    const shangSurface = readCssVar(shangBlock, '--bg-surface');
    const shangText = readCssVar(shangBlock, '--text-primary');
    const shangDangerBg = readCssVar(shangBlock, '--tone-danger-bg');
    const shangDangerText = readCssVar(shangBlock, '--tone-danger-text');
    expect(readCssVar(shangBlock, '--tone-ok-bg')).toBeTruthy();
    expect(readCssVar(shangBlock, '--tone-ok-text')).toBeTruthy();
    expect(readCssVar(shangBlock, '--tone-warn-bg')).toBeTruthy();
    expect(contrastRatio(shangDangerText, shangSurface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(shangDangerText, shangDangerBg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(shangText, shangDangerBg)).toBeGreaterThanOrEqual(4.5);
  });

  it('fixes narrow .du-detail-status contrast, .du-arc-node width, and reduced-motion ::before', () => {
    const narrowBlock = readBlock(rigCss, '@container (max-width: 585px)');
    expect(narrowBlock).toMatch(/\.du-detail-status\s*\{[^}]*color\s*:\s*var\(--ink\)/);

    const arcNodeBlock = readBlock(rigCss, '.du-arc-node');
    expect(arcNodeBlock).toContain('width: calc(100% - var(--arc-offset) * .62)');

    const reducedBlock = readBlock(rigCss, '@media (prefers-reduced-motion: reduce)');
    expect(reducedBlock).toContain('.du-stage *::before');
  });

  it('truncates .app-identity and avoids squeezing .permission-tier at 701px-800px', () => {
    expect(workspaceCss).toMatch(/\.app-identity\s*\{[^}]*overflow\s*:\s*hidden;[^}]*text-overflow\s*:\s*ellipsis/);
    expect(workspaceCss).toMatch(/@media\s*\(max-width:\s*820px\)\s*\{[\s\S]*\.permission-tier\s*\{[^}]*grid-template-columns\s*:\s*minmax\(0,\s*1fr\)/);
  });
});
