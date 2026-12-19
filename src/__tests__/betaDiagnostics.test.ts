// @vitest-environment node
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { strFromU8, unzipSync } from 'fflate/browser';
import { expect, it } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { createDiagnostics } from '../../server/diagnostics';

it('exports all retained events across sessions without carrying user text, IDs, paths or credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'beta-logs-'));
  const engine = createFrankensteinServer({ dataDir: dir, defaultWorkspace: dir });
  try {
    const secret = 'private-sentinel';
    const path = join(dir, 'report.zip');
    const now = new Date().toISOString();
    const recorder = createDiagnostics(dir, '0.1.0');
    recorder.record('startup');
    recorder.record('renderer-error', { message: 'TypeError: ' + secret, line: 87 });
    recorder.request('POST', '/api/providers/' + secret + '/test?key=' + secret, 403, 51);
    appendFileSync(join(dir, 'Diagnostics', 'current.jsonl'), secret + '\n' + JSON.stringify({ event: secret, at: now }) + '\n');
    writeFileSync(join(dir, 'secrets.json'), secret);
    const db = new DatabaseSync(engine.db.dbPath);
    try {
      db.prepare('INSERT INTO audit_events VALUES (NULL,?,1,?,?,?,?,1,0,?)').run(secret, secret, secret, 'tool', secret, now);
      db.prepare('INSERT INTO model_action_events VALUES (NULL,?,1,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(secret, secret, 'head', 'task_decomposition', 1, 1, 1, 1, 0, 51, 0, secret, now);
      db.prepare('INSERT INTO run_operations VALUES (?,?,?,?,?,?)').run(secret,secret,secret,'failed',secret,now);
      const insert = db.prepare('INSERT INTO run_events VALUES (?,?,?,?,?)');
      for (let seq = 1; seq <= 601; seq++) {
        insert.run(secret, seq, secret, String(seq), JSON.stringify({ at: now, state: 'Failed', type: 'TaskFailed', detail: secret }));
      }
    } finally { db.close(); }
    await createDiagnostics(dir, '0.1.0').save(path, engine.db.dbPath);
    const files = unzipSync(readFileSync(path));
    const body = Object.values(files).map(data => strFromU8(data)).join('\n');
    expect(body).not.toContain(secret);
    expect(body).not.toContain(dir);
    expect(body).toContain('TypeError');
    expect(body).toContain('providers/test');
    expect(body).toContain('startup');
    expect(body).toContain('task_decomposition');
    expect(body).toContain('failed');
    expect(body).toContain('tool');
    expect(body.match(/TaskFailed/g)).toHaveLength(601);
    expect(JSON.parse(strFromU8(files['manifest.json'])).counts).toMatchObject({
      audit: 1, actions: 1, operations: 1, runs: 601, desktop: 3,
    });
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
