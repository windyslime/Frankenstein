// A packaged verification process uses the bundled probe, never a workspace script.
if (process.argv[1] === '--frankenstein-page-probe') {
  const { app } = require('electron');
  const fs = require('node:fs');
  const path = require('node:path');
  const profile = fs.mkdtempSync(path.join(app.getPath('temp'), 'frankenstein-page-'));
  app.setPath('userData', profile);
  app.on('quit', () => {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* OS temp cleanup */ }
  });
  require('../server/electronPageProbe.cjs');
} else {
  import('./main.mjs').catch(error => {
    const { app, dialog } = require('electron');
    dialog.showErrorBox('无法启动弗兰肯斯坦', error.message);
    app.quit();
  });
}
