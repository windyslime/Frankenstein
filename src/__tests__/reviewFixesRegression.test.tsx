import { render, screen } from '@testing-library/react';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs as parseEvalArgs } from '../../scripts/evaluation/cli';
import { verifyAlignment } from '../../scripts/evaluation/promotion';
import type { Freeze } from '../../scripts/evaluation/registration';
import { parseArgs as parseMigrateArgs, previewMigration, restoreBackup, rollbackTask } from '../../scripts/qa/migrate';
import { streamModelCompletion, testProviderConnection } from '../../server/adapters';
import { blindProof, estimatedTokens } from '../../server/context';
import { FrankensteinDatabase } from '../../server/db';
import { createFrankensteinServer } from '../../server/index';
import { normalizeSecretKey, SecretVault } from '../../server/keychain';
import { newBoard } from '../../server/lifecycle';
import { executeAgentTool } from '../../server/tools';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { RightInspectorPane } from '../features/workbench/RightInspectorPane';
import { useAppStore } from '../store/useAppStore';
import type { Evidence, ModelConfig, ProviderConfig } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'frankenstein-review-fixes-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Security, kernel, migration & UI review fixes', () => {
  it('hardens SecretVault key validation, env allowlist, delete eviction, and 0600 fallback', () => {
    const prevDisable = process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
    const prevCustom = process.env.REVIEW_FIX_CUSTOM_KEY;
    const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    process.env.REVIEW_FIX_CUSTOM_KEY = 'fixture-custom-secret-value';
    process.env.AWS_SECRET_ACCESS_KEY = 'fixture-aws-secret-value';
    try {
      expect(() => normalizeSecretKey('__proto__')).toThrow();
      expect(() => normalizeSecretKey('constructor')).toThrow();
      expect(() => normalizeSecretKey('../escape')).toThrow();
      expect(() => normalizeSecretKey('BAD KEY')).toThrow();

      const vault = new SecretVault(makeTempDir());
      expect(vault.getSecret('KEYCHAIN://PATH')).toBeNull();
      expect(vault.getSecret('ENV://PATH')).toBeNull();
      expect(vault.getSecret('ENV://AWS_SECRET_ACCESS_KEY')).toBeNull();
      expect(vault.getSecret('ENV://REVIEW_FIX_CUSTOM_KEY')).toBe('fixture-custom-secret-value');

      const secret = 'custom-token-9876543210';
      const dir = makeTempDir();
      const fileVault = new SecretVault(dir);
      fileVault.setSecret('KEYCHAIN://UNIT_TEST_KEY', secret);
      expect(fileVault.redact(`leak ${secret}`)).not.toContain(secret);
      const mode = fs.statSync(path.join(dir, 'secrets.json')).mode & 0o777;
      expect(mode).toBe(0o600);

      fileVault.deleteSecret('KEYCHAIN://UNIT_TEST_KEY');
      expect(fileVault.getSecret('KEYCHAIN://UNIT_TEST_KEY')).toBeNull();
      expect(fileVault.redact(`after ${secret}`)).toContain(secret);
    } finally {
      if (prevDisable === undefined) delete process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
      else process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = prevDisable;
      if (prevCustom === undefined) delete process.env.REVIEW_FIX_CUSTOM_KEY;
      else process.env.REVIEW_FIX_CUSTOM_KEY = prevCustom;
      if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
      else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
    }
  });

  it('enforces exact-port CORS, optional authToken, JSON body checks, and /api/state/sync validation', async () => {
    const prevDisable = process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const app = createFrankensteinServer({
      dataDir: makeTempDir(),
      defaultWorkspace: makeTempDir(),
      authToken: 'unit-test-token-1234',
    });
    await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const port = (app.server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const badOrigin = await fetch(`${base}/api/health`, {
        headers: { Origin: `http://127.0.0.1:${port + 1}` },
      });
      expect(badOrigin.status).toBe(403);

      const crossSite = await fetch(`${base}/api/health`, {
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      });
      expect(crossSite.status).toBe(403);

      const okOrigin = await fetch(`${base}/api/health`, {
        headers: { Origin: base },
      });
      expect(okOrigin.status).toBe(200);
      expect(okOrigin.headers.get('access-control-allow-origin')).toBe(base);

      const noAuth = await fetch(`${base}/api/bootstrap`);
      expect(noAuth.status).toBe(401);

      const authHeaders = { 'x-frankenstein-token': 'unit-test-token-1234', 'content-type': 'application/json' };
      const badJson = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: '{bad',
      });
      expect(badJson.status).toBe(400);

      const arrayJson = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: '[]',
      });
      expect(arrayJson.status).toBe(400);

      const badMode = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ mode: 'invalid' }),
      });
      expect(badMode.status).toBe(400);

      const badRules = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ policyRules: [{ id: 'x', action: 'bogus', patterns: [] }] }),
      });
      expect(badRules.status).toBe(400);

      const badProvider = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          providers: [{ ...INITIAL_PROVIDERS[0], baseUrl: 'https://user:pass@example.com/v1' }],
        }),
      });
      expect(badProvider.status).toBe(400);

      // Existing provider with stored secret cannot silently redirect baseUrl.
      const provider = app.db.getProviders()[0];
      app.vault.setSecret(provider.apiKeyRef, 'stored-secret-9999');
      const redirectAttempt = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          providers: app.db.getProviders().map((p) =>
            p.id === provider.id ? { ...p, baseUrl: 'https://evil.example/v1' } : p,
          ),
        }),
      });
      expect(redirectAttempt.status).toBe(409);

      const orphanModel = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({
          models: [{ id: 'm1', providerId: 'no-such-provider', modelId: 'x', name: 'x' }],
        }),
      });
      expect(orphanModel.status).toBe(422);

      const oversized = await fetch(`${base}/api/state/sync`, {
        method: 'PUT',
        headers: authHeaders,
        body: JSON.stringify({ pad: 'a'.repeat(2 * 1024 * 1024 + 64) }),
      });
      expect(oversized.status).toBe(413);
    } finally {
      await app.close();
      if (prevDisable === undefined) delete process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
      else process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = prevDisable;
    }
  });

  it('redacts secrets crossing truncation boundary and does not swallow SSE stream errors as reasoning truncation', async () => {
    const prevDisable = process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const vault = new SecretVault(makeTempDir());
    const secret = 'MYSECRETVALUE_XYZ12345';
    vault.setSecret('KEYCHAIN://BOUNDARY_KEY', secret);

    const server = http.createServer((req, res) => {
      if (req.url?.includes('/messages')) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`${'x'.repeat(132)}${secret} tail`);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '思'.repeat(240) } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ error: { message: 'quota exceeded' } })}\n\n`);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const anthropic: ProviderConfig = {
        ...INITIAL_PROVIDERS[0],
        baseUrl: base,
        apiKeyRef: 'KEYCHAIN://BOUNDARY_KEY',
      };
      const testRes = await testProviderConnection(anthropic, [], vault);
      expect(testRes.ok).toBe(false);
      expect(testRes.detail).not.toContain('MYSECRET');

      const openai: ProviderConfig = {
        ...INITIAL_PROVIDERS[2],
        baseUrl: base,
        apiKeyRef: 'KEYCHAIN://BOUNDARY_KEY',
      };
      const model: ModelConfig = {
        id: 'm-err',
        providerId: openai.id,
        providerName: openai.name,
        name: 'Test',
        modelId: 'test-model',
        accentColor: '#000',
        capabilities: { toolCalls: false, streaming: true, reasoning: true, promptCache: false, localCli: false },
        maxContextTokens: 32000,
        effectiveContextTokens: 16000,
        maxConcurrency: 1,
        inputPricePer1M: null,
        cachedInputPricePer1M: null,
        outputPricePer1M: null,
        benchTokPerSec: 0,
        benchLatencyMs: 0,
        tierLabel: 'test',
      };
      const streamRes = await streamModelCompletion({
        provider: openai,
        model,
        systemPrompt: 'sys',
        userPrompt: 'hi',
        vault,
        signal: new AbortController().signal,
        onDelta: () => {},
      });
      expect(streamRes.usedRealApi).toBe(false);
      expect(streamRes.error).toContain('对话流返回错误');
      expect(streamRes.truncatedInReasoning).toBeFalsy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (prevDisable === undefined) delete process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
      else process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = prevDisable;
    }
  });

  it('requires permission approval when inspect_webpage screenshot policy evaluates to ask', async () => {
    const ws = makeTempDir();
    fs.writeFileSync(path.join(ws, 'index.html'), '<h1>ok</h1>');
    const requestPermission = vi.fn(async () => false);
    const out = await executeAgentTool(
      { id: 'tc-1', name: 'inspect_webpage', arguments: { entryPath: 'index.html', screenshotPath: 'shot.png' } },
      {
        workspacePath: ws,
        mode: 'frankenstein',
        roleTitle: '监督',
        modelName: 'test',
        activeTier: 'review',
        rules: INITIAL_POLICY_RULES,
        taskApprovedResources: new Set<string>(),
        touchedFiles: new Set<string>(),
        vault: new SecretVault(makeTempDir()),
        allowHostRepoEdits: false,
        signal: new AbortController().signal,
        requestPermission,
      },
    );
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(out.status).toBe('blocked');
    expect(out.detail).toContain('拒绝写入截图');
  });

  it('bounds blindProof CJK logs by token estimate rather than raw character length', () => {
    const evidence: Evidence[] = [{
      id: 'ev-1',
      kind: 'command',
      label: 'check',
      ok: true,
      log: '中'.repeat(10_000),
      recordedAt: '2026-12-19T00:00:00Z',
    } as Evidence];
    const projected = blindProof(evidence, [], 4000);
    const parsed = JSON.parse(projected) as { log: string; truncated: boolean }[];
    expect(parsed[0].truncated).toBe(true);
    expect(estimatedTokens(parsed[0].log)).toBeLessThanOrEqual(1600);
  });

  it('deep-rolls back in-place array mutations when RunStore commit throws', () => {
    const db = new FrankensteinDatabase(makeTempDir(), makeTempDir());
    try {
      const task = structuredClone(INITIAL_TASKS[0]);
      task.id = 'rollback-deep';
      task.runtime = newBoard(task, 'test', makeTempDir(), 'rev1');
      task.runtime.warnings.push('orig');
      db.saveTask(task);
      db.runs.record(task, 'TaskCreated', 'init');
      expect(() =>
        db.runs.record(task, 'ArtifactChanged', 'x', {
          commit: () => {
            task.runtime!.warnings.push('dirty');
            task.ledger.push({ seq: 99, time: '00:00:00', actor: 'x', model: '-', type: 'state', detail: 'dirty', tokens: 0, costCny: 0 });
            throw new Error('boom');
          },
        }),
      ).toThrow('boom');
      expect(task.runtime!.warnings).toEqual(['orig']);
      expect(task.ledger.some((e) => e.detail === 'dirty')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('rejects symlinks and malformed CLI flags in migrate and evaluation helpers, and detects duplicate target models', () => {
    const dir = makeTempDir();
    const realDb = path.join(dir, 'real.db');
    const db = new DatabaseSync(realDb);
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, record_json TEXT NOT NULL)');
    db.close();
    const linkDb = path.join(dir, 'link.db');
    fs.symlinkSync(realDb, linkDb);

    expect(() => previewMigration(linkDb)).toThrow('符号链接');
    expect(() => rollbackTask(linkDb, 't1', { confirm: true })).toThrow('符号链接');
    expect(() => restoreBackup(path.join(dir, 'target.db'), linkDb, { confirm: true })).toThrow('符号链接');

    expect(() => parseMigrateArgs(['status', '--db', 'a', '--db', 'b'])).toThrow('重复选项');
    expect(() => parseMigrateArgs(['status', '--db', 'a', '--json', 'extra'])).toThrow('无法解析的参数');
    expect(() => parseEvalArgs(['status', '--db', 'a', '--db', 'b'])).toThrow('重复选项');
    expect(() => parseEvalArgs(['status', '--db', 'a', '--json', 'extra'])).toThrow('无法解析的参数');

    const freeze = {
      experiment: {
        roles: { reference: 'ref' },
        models: [{
          id: 'main',
          provider: 'p1',
          model: 'm1',
          version: 'v1',
          baseUrl: 'https://api.example/v1',
          protocol: 'openai-compatible',
          context: 32000,
          concurrency: 1,
          vision: false,
          prices: [1, 0, 2],
        }],
      },
    } as unknown as Freeze;
    const dupModel: ModelConfig = {
      id: 'm1-a',
      providerId: 'p1',
      providerName: 'P1',
      name: 'M1',
      modelId: 'm1',
      version: 'v1',
      accentColor: '#000',
      capabilities: { toolCalls: true, streaming: true, reasoning: false, promptCache: false, localCli: false },
      maxContextTokens: 32000,
      effectiveContextTokens: 32000,
      maxConcurrency: 1,
      inputPricePer1M: 1,
      cachedInputPricePer1M: 0,
      outputPricePer1M: 2,
      benchTokPerSec: 0,
      benchLatencyMs: 0,
      tierLabel: 'test',
    };
    const provider: ProviderConfig = {
      ...INITIAL_PROVIDERS[2],
      id: 'p1',
      baseUrl: 'https://api.example/v1',
    };
    expect(() => verifyAlignment(freeze, { models: [dupModel, { ...dupModel, id: 'm1-b' }], providers: [provider] })).toThrow('重复版本');
  });

  it('shows blocked and notApplicable statuses faithfully in RightInspectorPane brief tab', () => {
    const task = structuredClone(INITIAL_TASKS[0]);
    task.brief.acceptanceCriteria = [
      { id: 'c1', text: '阻塞项', met: false, status: 'blocked', reason: '缺少设备' },
      { id: 'c2', text: '不适用项', met: false, status: 'notApplicable', reason: '纯后端' },
    ];
    useAppStore.setState({ inspectorTab: 'brief', tasks: [task], activeTaskId: task.id });
    render(<RightInspectorPane task={task} />);
    expect(screen.getByText(/受阻\s+缺少设备/)).toBeInTheDocument();
    expect(screen.getByText(/不适用\s+纯后端/)).toBeInTheDocument();
  });
});
