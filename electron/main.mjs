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
try {
  TARGET_URL = resolveTargetUrl({ isPackaged: app.isPackaged, env: process.env });
  ALLOWED_ORIGIN = getAllowedOrigin(TARGET_URL);
} catch (error) {
  console.error('Invalid desktop target URL configuration:', error);
  app.quit();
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
    showRecoveryDialog(win, {
      title: '页面加载失败',
      message: '弗兰肯斯坦界面未能加载',
      detail: `${validatedURL || TARGET_URL}\n${errorDescription || `错误代码 ${errorCode}`}`,
    });
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    if (win.isDestroyed() || details.reason === 'clean-exit') return;
    showRecoveryDialog(win, {
      title: '渲染进程异常退出',
      crashed: true,
      message: '界面已停止运行',
      detail: `原因：${details.reason}（退出码 ${details.exitCode}）`,
    });
  });

  win.on('unresponsive', () => {
    if (win.isDestroyed()) return;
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

const gotSingleInstanceLock = Boolean(ALLOWED_ORIGIN) && app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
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
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
