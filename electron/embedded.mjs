import { app, safeStorage, session } from 'electron';
import { randomBytes } from 'node:crypto';
import { errorMonitor, once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createFrankensteinServer } from '../server/index.mjs';

export async function startEmbeddedEngine(windowId, diagnostics) {
  const profile = app.getPath('userData');
  const defaultWorkspace = path.join(profile, 'Workspace');
  fs.mkdirSync(defaultWorkspace, { recursive: true });
  const authToken = randomBytes(32).toString('hex');
  const engine = createFrankensteinServer({
    channel: 'hy4-free',
    dataDir: path.join(profile, 'Engine'), defaultWorkspace,
    serveDist: true, allowedOrigins: [], authToken, secretStorage: safeStorage, diagnostics,
  });
  engine.server.prependListener('request', (req, res) => {
    if (!req.url?.startsWith('/api/')) return;
    const started = Date.now();
    res.once('close', () => diagnostics.request(req.method, req.url, res.writableFinished ? res.statusCode : 0, Date.now() - started));
  });
  engine.server.on(errorMonitor, error => diagnostics.record('engine-error', { message: error.code }));

  // Reuse the origin for renderer preferences. Never connect to an existing listener.
  const file = path.join(profile, 'engine-port');
  const port = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  const listen = async (port) => {
    engine.server.listen(port, '127.0.0.1');
    await once(engine.server, 'listening');
  };
  try {
    await listen(Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    await listen(0);
  }
  const bound = engine.server.address().port;
  fs.writeFileSync(file, String(bound));
  const origin = 'http://127.0.0.1:' + bound;
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1/api/*'] },
    ({ url, webContentsId, requestHeaders }, done) => {
      if (webContentsId && webContentsId === windowId() && new URL(url).origin === origin) {
        requestHeaders['x-frankenstein-token'] = authToken;
      }
      done({ requestHeaders });
    },
  );
  return { origin, close: engine.close, dbPath: engine.db.dbPath };
}
