// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { inspectWorkspaceWebpage } from '../../server/headlessInspect';
import { DesktopTitlebar } from '../components/layout/DesktopTitlebar';

// DOM clicks bypass Electron's native drag regions. A full-width ::after
// inherits drag and overrides even the no-drag controls painted before it.
it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')('keeps native titlebar dragging behind the mode switch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'frankenstein-titlebar-'));
  try {
    vi.stubGlobal('window', {});
    const bar = renderToStaticMarkup(<DesktopTitlebar isOnboarding={false} onOpenGuide={() => {}} />);
    const css = ['index', 'workspace', 'rig-studio']
      .map(name => readFileSync(`src/styles/${name}.css`, 'utf8').replace(/^@import .*$/gm, '')).join('\n');
    writeFileSync(join(root, 'index.html'), `<!doctype html><style>${css}</style>${bar}`);
    const result = await inspectWorkspaceWebpage({
      workspacePath: root, waitMs: 200, signal: new AbortController().signal,
      evalScript: `
        const header = document.querySelector('header');
        const region = el => getComputedStyle(el).getPropertyValue('-webkit-app-region');
        const overlay = getComputedStyle(header, '::after');
        const modes = [...header.querySelectorAll('[aria-pressed]')];
        const laterLayers = [...header.querySelectorAll('.app-modes ~ *')].filter(el => region(el) === 'drag');
        return {
          header: region(header),
          coversControls: (overlay.content !== 'none' && overlay.getPropertyValue('-webkit-app-region') === 'drag')
            || laterLayers.some(el => modes.some(button => {
              const layer = el.getBoundingClientRect();
              const rect = button.getBoundingClientRect();
              return layer.left < rect.right && layer.right > rect.left && layer.top < rect.bottom && layer.bottom > rect.top;
            })),
          modes: modes.map(region),
        };
      `,
    });
    expect(result.evalResult).toEqual({ header: 'drag', coversControls: false, modes: ['no-drag', 'no-drag'] });
  } finally {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
