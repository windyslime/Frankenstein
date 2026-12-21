// A packaged verification process uses the bundled probe, never a workspace script.
const cli = process.argv[1] === '--frankenstein-cli';
if (cli || process.argv[1] === '--frankenstein-page-probe') {
  const { app } = require('electron');
  const fs = require('node:fs');
  const path = require('node:path');
  const profile = fs.mkdtempSync(path.join(app.getPath('temp'), cli ? 'frankenstein-cli-' : 'frankenstein-page-'));
  // Desktop access is explicit. Keep its OS-backed vault, application data
  // and workspace together, but never reuse Chromium cookies or its cache.
  const desktop = cli && process.argv[2] === '--desktop';
  if (desktop) {
    process.argv.splice(2, 1);
    if (process.argv[2]?.startsWith('--user-data-dir=')) {
      const folder = process.argv.splice(2, 1)[0].slice('--user-data-dir='.length);
      if (!path.isAbsolute(folder) || !fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
        console.error('桌面配置目录不存在');
        fs.rmSync(profile, { recursive: true, force: true });
        process.exit(1);
      }
      app.setPath('userData', folder);
    }
  } else app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.commandLine.appendSwitch('disable-background-networking');
  app.on('quit', () => {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* OS temp cleanup */ }
  });
  if (cli) {
    app.dock?.hide();
    app.whenReady().then(async () => {
      const {runCli} = await import('../server/cli.mjs');
      await runCli(desktop ? {profile: app.getPath('userData'), storage: require('electron').safeStorage} : undefined);
      app.exit(Number(process.exitCode ?? 0));
    }).catch(() => {
      console.error('CLI 启动失败，请检查安装文件。');
      app.exit(1);
    });
  } else {
    require('../server/electronPageProbe.cjs');
  }
} else {
  import('./main.mjs').catch(error => {
    const { app, dialog } = require('electron');
    dialog.showErrorBox('无法启动弗兰肯斯坦', error.message);
    app.quit();
  });
}
