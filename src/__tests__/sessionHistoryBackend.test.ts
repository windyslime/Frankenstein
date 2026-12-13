// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { INITIAL_TASKS } from './initialTasks';

it('saves only session metadata, keeping conversation data through archive and restore', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'frankenstein-history-'));
  const app = createFrankensteinServer({ dataDir: dir, defaultWorkspace: dir });
  try {
    await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api`;
    const task = { ...INITIAL_TASKS[0], id: 'history', workspacePath: dir };
    const edit = (patch: unknown) => fetch(`${base}/tasks/${task.id}`, {
      method: 'PATCH', body: JSON.stringify(patch),
    });
    expect((await edit({ archived: true })).status).toBe(404);
    app.db.saveTask(task);
    app.db.saveSettings({ activeTaskId: task.id });
    for (const body of [{ title: '  ' }, { archived: 'false' }, { stream: [] }]) {
      expect((await edit(body)).status).toBe(400);
    }
    expect((await edit({ title: '  上线检查  ' })).ok).toBe(true);
    expect((await edit({ archived: true })).ok).toBe(true);
    const bootstrap = await (await fetch(`${base}/bootstrap`)).json();
    expect(bootstrap.tasks).toEqual([{ ...task, title: '上线检查', archived: true }]);
    expect(bootstrap.settings.activeTaskId).toBe('');
    expect((await edit({ archived: false })).ok).toBe(true);
    expect(app.db.getTask(task.id)).toEqual({ ...task, title: '上线检查', archived: false });
    app.db.saveTask({ ...task, running: true });
    expect((await edit({ archived: true })).status).toBe(409);
    expect(app.db.getTask(task.id)?.archived).toBeFalsy();
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
