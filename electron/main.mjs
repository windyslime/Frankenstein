import { app, BrowserWindow, dialog, ipcMain, screen, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertTrustedIpcSender,
  createNavigationGuard,
  createWindowOpenHandler,
  getAllowedOrigin,
  resolveTargetUrl,
  validateWindowBounds,
} from './windowGuards.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BOUNDS = {
  width: 1440,
  height: 900,
  minWidth: 1120,
  minHeight: 720,
};

let mainWindow = null;
let diagnostics;

function registerDiagnosticsExport(dbPath) {
  let busy = false;
  ipcMain.handle('diagnostics:export', async (event) => {
    assertTrustedIpcSender(event, ALLOWED_ORIGIN);
    const win = mainWindow;
    if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || busy) return;
    busy = true;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const result = await dialog.showSaveDialog(win, {
        title: '保存诊断日志 ZIP',
        message: '仅保存脱敏的运行记录与系统版本，文件不会自动上传。',
        defaultPath: path.join(app.getPath('downloads'), 'Frankenstein-logs-' + stamp + '.zip'),
        filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
      });
      if (result.canceled || !result.filePath) return;
      if (!/\.zip$/i.test(result.filePath)) throw new Error('Expected ZIP');
      await diagnostics.save(result.filePath, dbPath);
      if (win.isDestroyed()) return;
      const { response } = await dialog.showMessageBox(win, {
        type: 'info',
        message: '诊断日志已保存到本机',
        detail: path.basename(result.filePath) + '\n包含系统版本、运行和任务事件，不含密钥、对话正文或项目文件。请检查后手动回传，并附上出错时间和复现步骤。',
        buttons: ['在文件夹中显示', '完成'], defaultId: 0, cancelId: 1,
      });
      if (response === 0) shell.showItemInFolder(result.filePath);
    } catch (error) {
      diagnostics.record('export-error', { message: error.code });
      throw new Error('Log export failed');
    } finally {
      busy = false;
    }
  });
}

function getBoundsFilePath() {
  return path.join(app.getPath('userData'), 'window-bounds.json');
}

function readSavedBounds() {
  try {
    const raw = fs.readFileSync(getBoundsFilePath(), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function writeSavedBounds(win) {
  if (!win || win.isDestroyed() || win.isMinimized() || win.isMaximized() || win.isFullScreen()) {
    return;
  }
  try {
    const bounds = win.getNormalBounds();
    const filePath = getBoundsFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(bounds), 'utf8');
  } catch {
    // Persisting window size is best-effort.
  }
}

function loadApp(win) {
  win.loadURL(TARGET_URL).catch((error) => {
    if (error?.errno === -3 || error?.code === 'ERR_ABORTED') return;
    showRecoveryDialog(win, {
      title: '无法启动界面',
      message: '加载桌面应用地址失败',
      detail: String(error?.message || error),
    });
  });
}

// Electron can both emit did-fail-load and reject loadURL for one navigation.
const recovering = new WeakMap();
async function showRecoveryDialog(win, issue) {
  if (win.isDestroyed()) return;
  const { title, message, detail, canWait = false } = issue;
  const active = recovering.get(win);
  if (active) {
    // A renderer can die while the unresponsive dialog still offers "wait".
    if (active.canWait && !canWait && (!active.next || issue.crashed)) active.next = issue;
    return;
  }
  const pending = { canWait };
  recovering.set(win, pending);
  const buttons = canWait ? ['重新加载', '继续等待', '退出'] : ['重新加载', '退出'];
  const options = {
    type: 'error',
    title,
    message,
    detail,
    buttons,
    defaultId: 0,
    cancelId: 1,
  };
  let response;
  try {
    ({ response } = await dialog.showMessageBox(win, options));
  } catch (error) {
    console.error('Unable to show recovery dialog', error);
    return;
  } finally {
    recovering.delete(win);
  }
  if (win.isDestroyed()) return;
  if (response === 0) loadApp(win);
  else if (response === buttons.length - 1) app.quit();
  else if (pending.next) void showRecoveryDialog(win, pending.next);
}

let TARGET_URL;
let ALLOWED_ORIGIN;
if (!app.isPackaged) {
  try {
    TARGET_URL = resolveTargetUrl({ env: process.env });
    ALLOWED_ORIGIN = getAllowedOrigin(TARGET_URL);
  } catch (error) {
    console.error('Invalid desktop target URL configuration:', error);
  }
}

function createMainWindow() {
  const primary = screen.getPrimaryDisplay();
  const displays = [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)];
  const initialBounds = validateWindowBounds(readSavedBounds(), displays, DEFAULT_BOUNDS);

  const win = new BrowserWindow({
    ...initialBounds,
    show: false,
    backgroundColor: '#f6f6f7',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 14, y: 12 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow = win;
  if (diagnostics) {
    win.webContents.on('console-message', ({ level, message, lineNumber }) => {
      if (level === 'warning' || level === 'error') {
        diagnostics.record('renderer-' + level, { message, line: lineNumber });
      }
    });
    win.on('responsive', () => diagnostics.record('responsive'));
  }

  win.once('ready-to-show', () => {
    if (!win.isDestroyed()) win.show();
  });

  let saveTimer = null;
  const scheduleSaveBounds = () => {
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeSavedBounds(win);
    }, 250);
  };

  win.on('resize', scheduleSaveBounds);
  win.on('move', scheduleSaveBounds);
  win.on('close', () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    writeSavedBounds(win);
  });
  win.on('closed', () => {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    if (mainWindow === win) mainWindow = null;
  });

  win.on('enter-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('window:fullscreen-change', true);
  });
  win.on('leave-full-screen', () => {
    if (!win.isDestroyed()) win.webContents.send('window:fullscreen-change', false);
  });

  const navigationGuard = createNavigationGuard(ALLOWED_ORIGIN);
  win.webContents.setWindowOpenHandler(
    createWindowOpenHandler(ALLOWED_ORIGIN, (url) => shell.openExternal(url)),
  );
  win.webContents.on('will-navigate', navigationGuard);
  win.webContents.on('will-redirect', navigationGuard);

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 || win.isDestroyed()) return;
    diagnostics?.record('load-error', { code: errorCode });
    showRecoveryDialog(win, {
      title: '页面加载失败',
      message: '弗兰肯斯坦界面未能加载',
      detail: `${validatedURL || TARGET_URL}\n${errorDescription || `错误代码 ${errorCode}`}`,
    });
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (win.isDestroyed() || details.reason === 'clean-exit') return;
    diagnostics?.record('renderer-gone', { message: details.reason, code: details.exitCode });
    showRecoveryDialog(win, {
      title: '渲染进程异常退出',
      crashed: true,
      message: '界面已停止运行',
      detail: `原因：${details.reason}（退出码 ${details.exitCode}）`,
    });
  });

  win.on('unresponsive', () => {
    if (win.isDestroyed()) return;
    diagnostics?.record('unresponsive');
    showRecoveryDialog(win, {
      title: '窗口无响应',
      message: '当前界面暂时没有响应',
      detail: '你可以继续等待，或重新加载界面。',
      canWait: true,
    });
  });

  loadApp(win);

  return win;
}

const gotSingleInstanceLock = (app.isPackaged || Boolean(ALLOWED_ORIGIN)) && app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    if (app.isPackaged) {
      const { createDiagnostics } = await import('../server/diagnostics.mjs');
      diagnostics = createDiagnostics(app.getPath('userData'), app.getVersion());
      diagnostics.record('startup');
      process.on('uncaughtExceptionMonitor', error => diagnostics.record('main-error', {
        message: error.code ?? error.name,
        line: Number(error.stack?.match(/\.mjs:(\d+):/)?.[1]),
      }));
      const { startEmbeddedEngine } = await import('./embedded.mjs');
      const engine = await startEmbeddedEngine(() => mainWindow?.webContents.id, diagnostics);
      TARGET_URL = engine.origin;
      ALLOWED_ORIGIN = getAllowedOrigin(TARGET_URL);
      registerDiagnosticsExport(engine.dbPath);
      diagnostics.record('ready');
      let closing = false;
      app.on('before-quit', (event) => {
        event.preventDefault();
        if (closing) return;
        closing = true;
        diagnostics.record('shutdown');
        const timeout = setTimeout(() => app.exit(1), 10000);
        engine.close().catch(console.error).finally(() => {
          clearTimeout(timeout);
          app.exit();
        });
      });
    }
    ipcMain.handle('dialog:pickDirectory', async (event) => {
      assertTrustedIpcSender(event, ALLOWED_ORIGIN);
      const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const options = {
        title: '选择本地项目工作区',
        properties: ['openDirectory'],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    });

    ipcMain.handle('window:isFullScreen', (event) => {
      assertTrustedIpcSender(event, ALLOWED_ORIGIN);
      return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false;
    });

    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  }).catch((error) => {
    diagnostics?.record('startup-error', { message: error.code ?? error.name });
    dialog.showErrorBox('无法启动弗兰肯斯坦', '本地引擎启动失败。请检查磁盘空间和用户目录权限。\n' + error.message);
    app.quit();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
