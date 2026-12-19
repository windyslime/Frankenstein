import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { appendFileSync } from 'node:fs';
import { verifyWorkerCopy } from '../evaluation/container';
import { SecretVault } from '../../server/keychain';
import { loadWorkBuddyModelIds } from '../../server/localWorkBuddy';
import { isWorkBuddy, workBuddyConfigError } from '../../src/services/workbuddy';
import type { ProviderConfig } from '../../src/types/domain';
import { benchmarkModels, benchmarkRig, confirmResponse } from './rig';
import type { Config } from './worker';

export function localRig() {
  const dataDir = process.env.FRANKENSTEIN_DATA_DIR || join(homedir(), '.frankenstein');
  const db = new DatabaseSync(join(dataDir, 'frankenstein.db'), { readOnly: true });
  try {
    function read<T>(key: string): T {
      const row = db.prepare('SELECT value_json FROM kv_store WHERE key = ?').get(key);
      return JSON.parse(String(row?.value_json));
    }
    const providers = read<ProviderConfig[]>('providers');
    const selected = providers.find(p => p.id === 'workbuddy-gateway');
    if (!selected || !isWorkBuddy(selected) || workBuddyConfigError(selected) ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(selected.baseUrl).hostname)) {
      throw new Error('请配置本机 WorkBuddy 网关');
    }
    const allow = loadWorkBuddyModelIds() ?? selected.allowedModelIds;
    if (!allow?.length) throw new Error('需要非空的 WorkBuddy 开发白名单');
    const allModels = read<Config['models']>('models');
    const models = benchmarkModels(allModels, selected.id, allow).map(m => ({ ...m }));
    const slots = benchmarkRig(models, process.env.SWE_PRO_HEAD);
    const provider: ProviderConfig = {
      id: selected.id, name: selected.name, protocol: selected.protocol, status: 'connected',
      baseUrl: 'http://127.0.0.1/v1', apiKeyRef: 'ENV://STDIO_RELAY', accentColor: selected.accentColor,
      cacheProfile: selected.cacheProfile,
    };
    const vault = new SecretVault(dataDir);
    const secret = vault.getSecret(selected.apiKeyRef);
    if (!secret) throw new Error('WorkBuddy 未配置');
    const endpoint = selected.baseUrl.replace(/\/+$/, '') + '/chat/completions';
    const fingerprint = process.env.SWE_PRO_FLASH_FINGERPRINT;
    const official = providers.find(p => p.id === 'deepseek' && p.status === 'connected' &&
      /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(p.baseUrl));
    const directKey = official && fingerprint ? vault.getSecret(official.apiKeyRef) : null;
    if (fingerprint && (!/^[a-f0-9]{32}$/.test(fingerprint) || !directKey ||
        !allModels.some(m => m.providerId === 'deepseek' && m.modelId === 'deepseek-flash'))) {
      throw new Error('需要已配置的官方 DeepSeek Flash 及固定响应指纹');
    }
    if (fingerprint) {
      const direct = allModels.find(m => m.providerId === 'deepseek' && m.modelId === 'deepseek-flash')!;
      const model = models.find(m => m.modelId === 'deepseek-v4.1-flash')!;
      model.inputPricePer1M = direct.inputPricePer1M;
      model.cachedInputPricePer1M = direct.cachedInputPricePer1M;
      model.outputPricePer1M = direct.outputPricePer1M;
    }
    const config = { provider, models, slots };
    const flash = fingerprint ? { url: 'https://api.deepseek.com/v1/chat/completions',
      model: 'deepseek-flash', fingerprint } : undefined;
    // Credentials and the choice of upstream stay outside the task image.
    async function relay(body: Record<string, unknown>, signal: AbortSignal) {
      const { model, messages, tools, max_tokens } = body;
      if (!models.some(m => m.modelId === model) || !Array.isArray(messages)) throw new Error('请求不在白名单');
      const allowedTools = Array.isArray(tools)
        ? tools.filter(t => !['fetch_url', 'inspect_webpage'].includes(t.function?.name)) : [];
      const direct = model === 'deepseek-v4.1-flash' ? flash : undefined;
      const result = await fetch(direct?.url ?? endpoint, {
        method: 'POST', signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + (direct ? directKey : secret) },
        body: JSON.stringify({
          model: direct?.model ?? model, messages, stream: true, max_tokens,
          ...(allowedTools.length && { tools: allowedTools, tool_choice: 'auto' }),
        }),
      });
      const content = await result.text();
      if (result.ok && !confirmResponse(content, model, direct?.fingerprint)) {
        return { status: 409, body: 'unconfirmed upstream model' };
      }
      return { status: result.status, body: result.ok ? content : 'gateway HTTP ' + result.status };
    }
    return { config, relay, flash };
  } finally {
    db.close();
  }
}

export async function runEngine(container: string, imageId: string, rig: ReturnType<typeof localRig>, instruction: string, out: string) {
  const child = spawn('docker', ['exec', '-i', '-e', 'FRANKENSTEIN_LONG_COMMANDS=1', container, 'bash', '-c',
    'cd /app 2>/dev/null || cd /testbed || exit 2; exec timeout -k 5 3000 /tmp/frank/node /tmp/frank/agent.mjs']);
  const closed = once(child, 'close');
  const abort = new AbortController();
  const log = (event: object) => appendFileSync(join(out, 'trace.jsonl'), JSON.stringify(event) + '\n');
  let done: { state: string; agents: unknown[]; usageEvents: number } | undefined;
  let requests = 0;
  const input = createInterface({ input: child.stdout });
  child.stderr.on('data', chunk => appendFileSync(join(out, 'worker.log'), chunk));
  child.stdin.on('error', () => abort.abort());
  child.stdin.write(JSON.stringify({ config: { ...rig.config, instruction } }) + '\n');
  const pending = new Set<Promise<void>>();
  input.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { abort.abort(); child.stdin.end(); return; }
    const { id, body, verify, done: summary } = message;
    if (verify) {
      const call = verifyWorkerCopy(container, imageId, verify, abort.signal)
        .catch(() => ({ exitCode: 126, command: '隔离验证', durationMs: 0, lines: ['隔离验证不可用'] }))
        .then(result => {
          log({ id, verification: true, exitCode: result.exitCode, ms: result.durationMs });
          if (!abort.signal.aborted) child.stdin.write(JSON.stringify({ id, result }) + '\n');
        });
      pending.add(call);
      void call.finally(() => pending.delete(call));
      return;
    }
    if (summary) { done = summary; return; }
    const start = Date.now();
    console.log(new Date().toISOString(), ++requests, body.model);
    const call = rig.relay(body, AbortSignal.any([abort.signal, AbortSignal.timeout(300_000)]))
      .catch(() => ({ status: 408, body: 'relay outcome unknown' }))
      .then(reply => {
        const direct = body.model === 'deepseek-v4.1-flash' ? rig.flash : undefined;
        log({ id, model: body.model, status: reply.status, ms: Date.now() - start,
          upstream: direct?.model, verifiedFingerprint: reply.status === 200 ? direct?.fingerprint : undefined });
        if (!abort.signal.aborted) child.stdin.write(JSON.stringify({ id, ...reply }) + '\n');
      });
    pending.add(call);
    void call.finally(() => pending.delete(call));
  });
  const [exit] = await closed;
  abort.abort();
  await Promise.all(pending);
  if (exit !== 124 && (exit !== 0 || !done)) throw new Error('执行器异常，详见 worker.log');
  return { ...done, requests, timeout: exit === 124 };
}
