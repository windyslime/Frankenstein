// @vitest-environment node
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('electron');
  vi.resetModules();
});

async function startWindow(code: number | null, emitFailure = true) {
  let window!: EventEmitter;
  let respond!: (result: { response: number }) => void;
  const showMessageBox = vi.fn(() => new Promise(resolve => { respond = resolve; }));
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
  const loadURL = vi.fn(async (url: string) => {
    if (code === null) return;
    if (emitFailure) contents.emit('did-fail-load', {}, code, 'failed', url, true);
    throw Object.assign(new Error('failed'), { errno: code });
  });
  const display = { id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } };
  const app = Object.assign(new EventEmitter(), {
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    quit: vi.fn(),
  });
  vi.doMock('electron', () => ({
    app, dialog: { showMessageBox }, shell: {}, ipcMain: { handle: vi.fn() },
    screen: { getPrimaryDisplay: () => display, getAllDisplays: () => [display] },
    BrowserWindow: class extends EventEmitter {
      constructor() { super(); window = this; }
      webContents = contents;
      isDestroyed = () => false;
      loadURL = loadURL;
    },
  }));
  // @ts-expect-error The desktop entry is a native ESM module without declarations.
  await import('../../electron/main.mjs');
  await new Promise<void>(resolve => setImmediate(resolve));
  return { window, contents, showMessageBox, loadURL, respond: (response: number) => respond({ response }) };
}

it('reports a crash that arrives while the user is deciding whether to wait', async () => {
  const win = await startWindow(null);
  win.window.emit('unresponsive');
  win.contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
  expect(win.showMessageBox).toHaveBeenCalledOnce();
  win.respond(1);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(win.showMessageBox).toHaveBeenNthCalledWith(2, win.window,
    expect.objectContaining({ title: '渲染进程异常退出', buttons: ['重新加载', '退出'] }));
});

it('opens one recovery dialog per failed navigation, including a user retry', async () => {
  const win = await startWindow(-101);
  expect(win.showMessageBox).toHaveBeenCalledOnce();
  win.respond(0);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(win.loadURL).toHaveBeenCalledTimes(2);
  expect(win.showMessageBox).toHaveBeenCalledTimes(2);
});

it('ignores an aborted navigation on both Electron failure channels', async () => {
  expect((await startWindow(-3)).showMessageBox).not.toHaveBeenCalled();
});

it('still reports a load rejection without a did-fail-load event', async () => {
  expect((await startWindow(-101, false)).showMessageBox).toHaveBeenCalledOnce();
});
