import {freeModel,billingStatus} from './freeChannel';
import { requirementTrace } from '../src/services/requirementTrace';
import { controlOwner } from './runControls';
import { admissionVersion, roleBindings } from './configuration';
import { isPermissionTier } from '../src/data/initialPolicies';
import { createEmptyRig } from '../src/data/anatomicalSlots';
import { projectKey } from './knowledge';
import { parsePreferences } from './budget';
import { isTerminal, newBoard } from './lifecycle';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AnatomicalSlotId,
  BenchmarkRow,
  ModelConfig,
  PermissionTierId,
  PolicyRuleItem,
  ProviderConfig,
  RigSlotAssignment,
  TaskDecision,
  TaskRecord,
  WorkMode,
} from '../src/types/domain';
import {
  syncModelsFromProviderEndpoint,
  testProviderConnection,
  type ProviderTestResult,
} from './adapters';
import { FrankensteinDatabase } from './db';
import { loadWorkBuddyModelIds } from './localWorkBuddy';
import crypto from 'node:crypto';
import { SecretVault, normalizeSecretKey, type SecretStorage } from './keychain';
import { FrankensteinOrchestrator } from './orchestrator';
import { buildModelSkillSummaries } from './scoring';
import { inspectWorkspace } from './workspace';
import { buildRequirementHistory } from './requirementHistory';
import { freeCatalog, modelAllowed, workBuddyModelError } from '../src/services/workbuddy';

import type { EngineOptions } from './agentRuntime';
export interface CreateServerOptions extends EngineOptions {
  dataDir?: string;
  defaultWorkspace?: string;
  port?: number;
  serveDist?: boolean;
  workBuddyModelIds?: readonly string[];
  allowedOrigins?: readonly string[];
  authToken?: string;
  secretStorage?: SecretStorage;
  /** Only the local host can register a verifier and its associated metric.
   * Return undefined for tasks outside the registration. */
  isolatedCommand?: import('./tools').IsolatedCommand;
  competitionObjective?: (task: TaskRecord) => import('./competitionObjective').CompetitionObjective | undefined;
  diagnostics?: Pick<ReturnType<typeof import('./diagnostics').createDiagnostics>, 'record'>;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > MAX_JSON_BODY_BYTES) {
        chunks.length = 0;
        req.resume();
        fail(new HttpError(413, 'Payload too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          fail(new HttpError(400, '请求体必须为 JSON 对象'));
          return;
        }
        settled = true;
        resolve(parsed as T);
      } catch {
        fail(new HttpError(400, 'Invalid JSON body'));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

function tokenMatches(expected: string, candidate: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isValidProviderEndpoint(provider: ProviderConfig): boolean {
  if (!provider || typeof provider !== 'object') return false;
  if (typeof provider.id !== 'string' || !provider.id.trim()) return false;
  if (typeof provider.name !== 'string' || !provider.name.trim()) return false;
  if (!['openai-compatible', 'responses-api', 'anthropic-messages', 'local-cli'].includes(provider.protocol)) {
    return false;
  }
  if (typeof provider.baseUrl !== 'string' || !provider.baseUrl.trim()) return false;
  if (typeof provider.apiKeyRef !== 'string') return false;
  try { normalizeSecretKey(provider.apiKeyRef); } catch { return false; }
  if (provider.protocol === 'local-cli') return true;
  try {
    const parsed = new URL(provider.baseUrl.trim());
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function validRig(slots: Record<AnatomicalSlotId, RigSlotAssignment>) {
  if (!slots || typeof slots !== 'object' || Array.isArray(slots)) return false;
  const keys = Object.keys(createEmptyRig()) as AnatomicalSlotId[];
  return Object.keys(slots).length === keys.length && keys.every(key => {
    const slot = slots[key];
    return slot?.slotId === key && typeof slot.locked === 'boolean' &&
      [slot.modelId,slot.backupModelId].every(id => id === null || (typeof id === 'string' && id.length > 0));
  });
}

function isValidPolicyRules(rules: unknown): rules is PolicyRuleItem[] {
  if (!Array.isArray(rules)) return false;
  return rules.every((rule) =>
    rule && typeof rule === 'object' &&
    typeof (rule as PolicyRuleItem).id === 'string' &&
    ['allow', 'ask', 'deny'].includes((rule as PolicyRuleItem).action) &&
    Array.isArray((rule as PolicyRuleItem).patterns) &&
    (rule as PolicyRuleItem).patterns.every((p) => typeof p === 'string'),
  );
}

function clientJSON(value: unknown) {
  return JSON.stringify(value, (key, data) => key === 'reasoningText' ? undefined : data);
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = clientJSON(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(status === 413 ? { connection: 'close' } : {}),
  });
  res.end(body);
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

export function createFrankensteinServer(options: CreateServerOptions = {}) {
  return createEngineServer(options, FrankensteinOrchestrator);
}

// Dependency injection is local to the process. HTTP messages cannot select
// an engine or opt into a historical protocol.
export function createEngineServer(options: CreateServerOptions, Engine: typeof FrankensteinOrchestrator) {
  const configured = options.serveDist || process.env.NODE_ENV === 'production'
    ? undefined : options.workBuddyModelIds;
  const workBuddyModelIds = options.channel==='hy4-free' ? freeCatalog(configured) : configured;
  const db = new FrankensteinDatabase(options.dataDir, options.defaultWorkspace, workBuddyModelIds);
  const vault = new SecretVault(db.dataDir, options.secretStorage);
  const orchestrator = new Engine(db, vault, options.isolatedCommand, options.competitionObjective, {
    channel: options.channel, transport: options.transport, executor:options.executor, profile:options.profile,
  });
  const sseClients = new Set<http.ServerResponse>();

  orchestrator.events.on('sse', (evt: { type: string; payload: unknown }) => {
    const frame = `event: ${evt.type}\ndata: ${clientJSON(evt.payload)}\n\n`;
    for (const client of sseClients) {
      if (client.destroyed || client.writableEnded) {
        sseClients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  });

  const enrichProviders = (providers: ProviderConfig[]): ProviderConfig[] =>
    providers.map((p) => {
      const secretInfo = vault.getSecretStatus(p.apiKeyRef);
      return {
        ...p,
        hasSecret: secretInfo.hasSecret,
        secretPreview: secretInfo.secretPreview,
      };
    });

  const sameEndpoint = (provider: ProviderConfig) => {
    const current = db.getProviders().find(p => p.id === provider.id);
    return current?.baseUrl === provider.baseUrl && current.apiKeyRef === provider.apiKeyRef &&
      current.protocol === provider.protocol;
  };

  const recordProviderTest = (providerId: string, result: ProviderTestResult) => {
    const providers = db.getProviders().map((provider) =>
      provider.id === providerId
        ? {
            ...provider,
            status: result.status,
            lastLatencyMs: result.latencyMs,
            lastError: result.ok ? null : vault.redact(result.detail),
          }
        : provider,
    );
    db.saveProviders(providers);
    const updated = enrichProviders(providers.filter((provider) => provider.id === providerId))[0];
    if (updated) orchestrator.events.emit('sse', { type: 'provider_updated', payload: updated });
    return updated;
  };

  const distDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'dist',
  );

  const configuredOrigins = new Set<string>(
    (options.allowedOrigins ?? process.env.FRANKENSTEIN_ALLOWED_ORIGINS?.split(',') ?? [])
      .map((item) => item.trim())
      .filter(Boolean),
  );
  const authToken = (options.authToken ?? process.env.FRANKENSTEIN_API_TOKEN ?? '').trim() || undefined;

  const isAllowedOrigin = (origin: string, serverPort: number | undefined): boolean => {
    if (configuredOrigins.has(origin)) return true;
    const allowedPorts = new Set<number>();
    if (serverPort) allowedPorts.add(serverPort);
    if (options.port) allowedPorts.add(options.port);
    if (!options.serveDist && process.env.NODE_ENV !== 'production') allowedPorts.add(5173);
    try {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol)) return false;
      if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return false;
      const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      return allowedPorts.has(port);
    } catch {
      return false;
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    const origin = req.headers.origin;
    const secFetchSite = req.headers['sec-fetch-site'];
    const loopbackHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
    const address = server.address();
    const listeningPort = typeof address === 'object' && address ? address.port : undefined;
    if (
      !req.headers.host ||
      !loopbackHost.test(req.headers.host) ||
      secFetchSite === 'cross-site' ||
      (origin && !isAllowedOrigin(origin, listeningPort))
    ) {
      sendJson(res, 403, { error: '仅允许本机界面访问' });
      return;
    }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
    }
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-frankenstein-token, x-frankenstein-workflow, x-frankenstein-workspace, x-frankenstein-options, x-frankenstein-configuration');
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (authToken && pathname.startsWith('/api/') && pathname !== '/api/health') {
      const headerToken = typeof req.headers['x-frankenstein-token'] === 'string'
        ? req.headers['x-frankenstein-token']
        : typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')
          ? req.headers.authorization.slice(7).trim()
          : '';
      if (!headerToken || !tokenMatches(authToken, headerToken)) {
        sendJson(res, 401, { error: '缺少有效的本地引擎访问令牌' });
        return;
      }
    }

    try {
      const shot = pathname.match(/^\/api\/evidence\/([a-f0-9-]{36})\/([a-f0-9-]{36}\.png)$/);
      if (method === 'GET' && shot) {
        const root = path.join(db.dataDir,'evidence');
        const file = path.join(root,shot[1],shot[2]);
        if (!fs.existsSync(file) || path.relative(fs.realpathSync(root),fs.realpathSync(file)) !== path.join(shot[1],shot[2])) {
          sendJson(res,404,{error:'截图不可用'});
          return;
        }
        res.writeHead(200,{'content-type':'image/png','cache-control':'private, no-store','x-content-type-options':'nosniff'});
        res.end(fs.readFileSync(file));
        return;
      }
      if (method === 'GET' && pathname === '/api/health') {
        const settings = db.getSettings();
        sendJson(res, 200, {
          ok: true,
          engine: 'frankenstein-local-daemon',
          dbPath: db.dbPath,
          workspacePath: settings.workspacePath,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        const hb = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          try {
            res.write(': heartbeat\n\n');
          } catch {
            cleanup();
          }
        }, 15000);
        const cleanup = () => {
          clearInterval(hb);
          sseClients.delete(res);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        res.on('error', cleanup);
        return;
      }

      if (method==='GET' && pathname==='/api/channel/status' && options.channel==='hy4-free'){
        res.setHeader('Cache-Control','no-store');
        sendJson(res,200,billingStatus(()=>db.runs.lastUnconfirmedModel(freeModel)));
        return;
      }

      if (method === 'GET' && pathname === '/api/bootstrap') {
        const settings = db.getSettings();
        let workspace = null;
        try {
          workspace = inspectWorkspace(settings.workspacePath);
        } catch {
          workspace = null;
        }
        sendJson(res, 200, {
          settings,
          workspace,
          supportsModelEdits: true,
          workBuddyModelIds,
          providers: enrichProviders(db.getProviders()),
          models: db.getModels(),
          rigSlots: orchestrator.getRigSlots(),
          executionChannel: options.channel,
          policyRules: db.getPolicyRules(),
          benchmarks: db.getBenchmarks(),
          modelScores: buildModelSkillSummaries(db.getModels(), db.getRawModelSkillScores()),
          tasks: db.getTasks(),
        });
        return;
      }

      const knowledge = pathname.match(/^\/api\/tasks\/([^/]+)\/(knowledge|recipes)$/);
      if (knowledge && ['GET','POST'].includes(method)) {
        const id = decodeURIComponent(knowledge[1]);
        const task = db.getTask(id);
        if (!task?.workspacePath) return sendJson(res, 404, { error: '没有绑定项目' });
        const project = task.workspacePath;
        if (method === 'POST') {
          const edit = await readJsonBody<{ action:string; id:string; version:number; text?:string;
            enabled?:boolean; approved?:boolean; turnCount:number; revision:string }>(req);
          const sameProject = (t:TaskRecord) => !!t.workspacePath && projectKey(t.workspacePath)===projectKey(project);
          const current = () => {
            const latest = db.getTask(id);
            return !!latest && sameProject(latest) && latest.turnCount===edit.turnCount &&
              edit.revision===db.knowledge.revision(project) && !orchestrator.isTaskRunning(id) &&
              !db.getTasks().some(t=>sameProject(t) && (t.running ||
                (t.id!==id && db.knowledge.affectsRecovery(t,db.runs,knowledge[2],edit))));
          };
          if (!edit || !current())
            return sendJson(res,409,{ error:'项目或记忆已变化，或同项目的运行中、待恢复任务仍依赖此项，请刷新后核对' });
          try {
            if (knowledge[2]==='recipes') await db.knowledge.manageRecipe(project,edit,vault,current);
            else {
              if (edit.action==='clear' && edit.approved!==true) throw new Error('需明确确认清除项目记忆');
              db.knowledge.edit(project,edit,vault);
              if (edit.action==='clear') {
                db.clearProjectRoleMemory(project);
                for (const record of db.getTasks().filter(sameProject)) {
                  db.clearProjectRoleMemory(record.workspacePath!);
                  record.roleMemories={};
                  db.saveTask(record);
                  orchestrator.events.emit('sse', { type:'task_updated',payload:record });
                }
              }
            }
          } catch(error) { return sendJson(res,422,{error:vault.redact(String(error))}); }
        }
        return sendJson(res,200,db.knowledge.inspect(project));
      }

      const trace = pathname.match(/^\/api\/tasks\/([^/]+)\/trace$/);
      if(method==='GET'&&trace){
        const task=db.getTask(decodeURIComponent(trace[1]));
        return task?sendJson(res,200,{trace:requirementTrace(task)}):sendJson(res,404,{error:'任务不存在'});
      }

      const runtimeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/runtime$/);
      if (method === 'GET' && runtimeMatch) {
        const task = db.getTask(decodeURIComponent(runtimeMatch[1]));
        return task ? sendJson(res, 200, { task }) : sendJson(res, 404, { error: '任务不存在' });
      }

      const requirementMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/requirements$/);
      if (method === 'GET' && requirementMatch) {
        const task = db.getTask(decodeURIComponent(requirementMatch[1]));
        if (!task) return sendJson(res, 404, { error: '任务不存在' });
        return sendJson(res, 200, buildRequirementHistory(
          db.runs.requirements(task.id), task.runtime?.requirementVersion ?? null,
        ));
      }

      const eventMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/events$/);
      if (method === 'GET' && eventMatch) {
        const taskId = decodeURIComponent(eventMatch[1]);
        const after = Number(url.searchParams.get('after') ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) return sendJson(res, 400, { error: '无效的事件序号' });
        if (!db.getTask(taskId)) return sendJson(res, 404, { error: '任务不存在' });
        return sendJson(res, 200, { events: db.runs.events(taskId, after) });
      }

      if (method === 'GET' && pathname === '/api/benchmarks') {
        sendJson(res, 200, { ok: true, benchmarks: db.getBenchmarks() });
        return;
      }

      if (method === 'PUT' && pathname === '/api/benchmarks') {
        const body = await readJsonBody<{ benchmarks?: BenchmarkRow[] }>(req);
        if (!Array.isArray(body.benchmarks)) {
          sendJson(res, 400, { ok: false, error: 'benchmarks must be an array' });
          return;
        }
        db.saveBenchmarks(body.benchmarks);
        const saved = db.getBenchmarks();
        orchestrator.events.emit('sse', { type: 'benchmarks_updated', payload: saved });
        sendJson(res, 200, { ok: true, benchmarks: saved });
        return;
      }

      if (method === 'GET' && pathname === '/api/scores') {
        const modelScores = buildModelSkillSummaries(db.getModels(), db.getRawModelSkillScores());
        sendJson(res, 200, { ok: true, modelScores });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/scores') {
        const modelId = url.searchParams.get('modelId') || undefined;
        db.resetModelSkillScores(modelId);
        const modelScores = buildModelSkillSummaries(db.getModels(), db.getRawModelSkillScores());
        orchestrator.events.emit('sse', { type: 'scores_updated', payload: modelScores });
        sendJson(res, 200, { ok: true, modelScores });
        return;
      }

      if (method === 'PUT' && pathname === '/api/state/sync') {
        const body = await readJsonBody<{
          providers?: ProviderConfig[];
          models?: ModelConfig[];
          modelEdits?: ModelConfig[];
          rigSlots?: Record<AnatomicalSlotId, RigSlotAssignment>;
          policyRules?: PolicyRuleItem[];
          tasks?: TaskRecord[];
          mode?: WorkMode;
          activePermissionTier?: PermissionTierId;
          activePresetId?: string;
          activeTaskId?: string;
        }>(req);

        if (body.rigSlots !== undefined && !validRig(body.rigSlots))
          return sendJson(res, 400, {error:'无效的角色配置'});
        if (body.activePermissionTier !== undefined && !isPermissionTier(body.activePermissionTier))
          return sendJson(res, 400, { error: '无效的权限级别' });
        if (body.mode !== undefined && !['frankenstein', 'shangyang'].includes(body.mode))
          return sendJson(res, 400, { error: '无效的工作模式' });
        if (body.policyRules !== undefined && !isValidPolicyRules(body.policyRules))
          return sendJson(res, 400, { error: '无效的权限规则列表' });
        if (body.providers !== undefined) {
          if (!Array.isArray(body.providers) || !body.providers.every(isValidProviderEndpoint)) {
            return sendJson(res, 400, { error: '无效的服务商配置或密钥引用' });
          }
        }
        if (Object.hasOwn(body, 'tasks')) {
          sendJson(res, 400, { error: '任务记录由执行内核维护，请使用会话接口' });
          return;
        }
        const edits = body.modelEdits ?? body.models;
        if (edits !== undefined && !Array.isArray(edits)) {
          return sendJson(res, 400, { error: '无效的模型列表' });
        }
        if (body.providers && orchestrator.hasRunningTasks()) {
          return sendJson(res, 409, { error: '任务运行中无法修改服务商配置' });
        }
        if (orchestrator.hasRunningTasks()) {
          if (body.policyRules && JSON.stringify(body.policyRules)!==JSON.stringify(db.getPolicyRules()))
            return sendJson(res, 409, { error: '任务运行中无法修改权限规则' });
          if (body.rigSlots && JSON.stringify(roleBindings(body.rigSlots))!==JSON.stringify(roleBindings(orchestrator.getRigSlots())))
            return sendJson(res, 409, { error: '任务运行中无法修改角色分配' });
        }
        if (body.providers) {
          const existingById = new Map(db.getProviders().map((p) => [p.id, p]));
          for (const next of body.providers) {
            const prev = existingById.get(next.id);
            if (next.gateway !== undefined && next.gateway !== 'workbuddy')
              return sendJson(res, 422, { error: '不支持的网关类型' });
            if (!prev) continue;
            // Older clients do not send this field when editing a catalog.
            if (prev.gateway) next.gateway = prev.gateway;
            const changedTarget = prev.baseUrl !== next.baseUrl || prev.apiKeyRef !== next.apiKeyRef;
            if (changedTarget && vault.getSecretStatus(prev.apiKeyRef).hasSecret) {
              return sendJson(res, 409, { error: '已配置密钥的服务商不可直接修改地址或密钥引用，请先清除密钥' });
            }
          }
        }
        if (edits?.length) {
          const providers = body.providers ? db.withModelPolicy(body.providers) : db.getProviders();
          const byId = new Map(providers.map(p => [p.id, p]));
          if (edits.some(m => !m || typeof m !== 'object' || !byId.has(m.providerId) || !modelAllowed(byId.get(m.providerId), m.modelId))) {
            sendJson(res, 422, { ok: false, error: edits.some(m => m && byId.has(m.providerId)) ? workBuddyModelError : '模型关联的服务商不存在' });
            return;
          }
        }
        if (body.providers) {
          // Strip transient secret preview before saving to SQLite
          db.saveProviders(
            body.providers.map(({ hasSecret: _h, secretPreview: _s, ...rest }) => rest),
          );
        }
        if (body.modelEdits) {
          const providers = new Set(db.getProviders().map(p => p.id));
          const models = new Map(db.getModels().map(model => [model.id, model]));
          for (const edit of body.modelEdits) {
            if (providers.has(edit.providerId)) models.set(edit.id, edit);
          }
          // Removing a provider also removes its models, without replacing other catalogs.
          const updated = [...models.values()].filter(m => !body.providers || providers.has(m.providerId));
          db.saveVisibleModels(updated);
          orchestrator.events.emit('sse', { type: 'models_updated', payload: updated });
          orchestrator.events.emit('sse', {
            type: 'scores_updated',
            payload: buildModelSkillSummaries(updated, db.getRawModelSkillScores()),
          });
        } else if (body.models) {
          db.saveVisibleModels(body.models);
          orchestrator.events.emit('sse', {
            type: 'scores_updated',
            payload: buildModelSkillSummaries(body.models, db.getRawModelSkillScores()),
          });
        }
        if (body.rigSlots && !options.channel && !orchestrator.hasRunningTasks()) {
          db.saveRigSlots(body.rigSlots);
        }
        if (body.policyRules) db.savePolicyRules(body.policyRules);
        if (
          body.mode ||
          body.activePermissionTier ||
          body.activePresetId ||
          body.activeTaskId
        ) {
          db.saveSettings({
            ...(body.mode ? { mode: body.mode } : {}),
            ...(body.activePermissionTier
              ? { activePermissionTier: body.activePermissionTier }
              : {}),
            ...(body.activePresetId && !options.channel ? { activePresetId: body.activePresetId } : {}),
            ...(body.activeTaskId ? { activeTaskId: body.activeTaskId } : {}),
          });
        }
        sendJson(res, 200, { ok: true, configuration:admissionVersion(db) });
        return;
      }

      const secretMatch = pathname.match(/^\/api\/providers\/([^/]+)\/secret$/);
      if (method === 'POST' && secretMatch) {
        const providerId = decodeURIComponent(secretMatch[1]);
        const providers = db.getProviders();
        const provider = providers.find((p) => p.id === providerId);
        if (!provider) {
          sendJson(res, 404, { error: 'Provider not found' });
          return;
        }
        const body = await readJsonBody<{ secret?: string; verify?: boolean }>(req);
        const secret = body.secret?.trim() ?? '';
        if (body.verify) {
          if (!secret || provider.protocol === 'local-cli') {
            sendJson(res, 400, { ok: false, storedInKeychain: false, detail: '请选择服务商并输入 API Key。' });
            return;
          }
          const result = await testProviderConnection(provider, vault, secret);
          options.diagnostics?.record('connection', { outcome: result.status, ms: result.latencyMs });
          if (!result.ok) {
            sendJson(res, 422, { ok: false, storedInKeychain: false, detail: result.detail });
            return;
          }

          if (!sameEndpoint(provider)) {
            sendJson(res, 409, { ok: false, storedInKeychain: false, detail: '服务商配置已更改。请刷新后重试。' });
            return;
          }

          const { storedInKeychain } = vault.setSecret(provider.apiKeyRef, secret);
          const updated = recordProviderTest(providerId, result);
          sendJson(res, 200, { ok: true, storedInKeychain, provider: updated });
          return;
        }

        const { storedInKeychain } = vault.setSecret(provider.apiKeyRef, secret);
        const [updated] = enrichProviders([provider]);
        sendJson(res, 200, { ok: true, storedInKeychain, provider: updated });
        return;
      }

      const testMatch = pathname.match(/^\/api\/providers\/([^/]+)\/test$/);
      if (method === 'POST' && testMatch) {
        const providerId = decodeURIComponent(testMatch[1]);
        const providers = db.getProviders();
        const provider = providers.find((p) => p.id === providerId);
        if (!provider) {
          sendJson(res, 404, { error: 'Provider not found' });
          return;
        }
        const result = await testProviderConnection(provider, vault);
        options.diagnostics?.record('connection', { outcome: result.status, ms: result.latencyMs });
        if (!sameEndpoint(provider)) {
          sendJson(res, 409, { ok: false, detail: '服务商配置已更改。请刷新后重试。' });
          return;
        }
        const updated = recordProviderTest(providerId, result);
        sendJson(res, 200, { result, provider: updated });
        return;
      }

      const syncModelsMatch = pathname.match(/^\/api\/providers\/([^/]+)\/sync-models$/);
      if (method === 'POST' && syncModelsMatch) {
        const providerId = decodeURIComponent(syncModelsMatch[1]);
        const provider = db.getProviders().find((p) => p.id === providerId);
        if (!provider) {
          sendJson(res, 404, { error: 'Provider not found' });
          return;
        }
        const result = await syncModelsFromProviderEndpoint(
          provider,
          () => db.getModels(),
          vault,
        );
        if (!sameEndpoint(provider)) {
          sendJson(res, 409, { ok: false, detail: '服务商配置已更改。请刷新后重试。' });
          return;
        }
        if (result.ok) {
          db.saveVisibleModels(result.models);
          orchestrator.events.emit('sse', { type: 'models_updated', payload: result.models });
          orchestrator.events.emit('sse', {
            type: 'scores_updated',
            payload: buildModelSkillSummaries(result.models, db.getRawModelSkillScores()),
          });
        }
        sendJson(res, result.ok ? 200 : 422, result);
        return;
      }

      if (method === 'POST' && (pathname === '/api/workspace/inspect' || pathname === '/api/workspace/create')) {
        const body = await readJsonBody<{ path?: string; name?: string; taskId?: string }>(req);
        const task = body.taskId ? db.getTask(body.taskId) : undefined;
        if (task?.runtime?.recovery)
          return sendJson(res, 409, { error: '请先核对并恢复或停止中断的任务，再切换工作区' });
        if (task && (task.running || orchestrator.isTaskRunning(task.id)))
          return sendJson(res, 409, { error: '运行中禁止切换工作区' });
        let target = body.path?.trim() || db.getSettings().workspacePath;
        if (pathname === '/api/workspace/create') {
          let targetPath = body.path?.trim() ?? '';
          if (targetPath.startsWith('~/')) {
            targetPath = path.join(os.homedir(), targetPath.slice(2));
          } else if (!targetPath) {
            const rawName = (body.name?.trim() || `project-${Date.now()}`)
              .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
              .replace(/\s+/g, '-')
              .replace(/^-+|-+$/g, '')
              .slice(0, 64);
            if (!rawName || rawName === '.' || rawName === '..') {
              sendJson(res, 400, { error: '请使用有效的目录名称' });
              return;
            }
            targetPath = path.join(
              os.homedir(),
              'Documents',
              'FrankensteinWorkspaces',
              rawName,
            );
            // An isolated session reserves a new directory. Only an explicit path
            // may switch an existing task or change the default workspace.
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            try {
              fs.mkdirSync(targetPath);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
              sendJson(res, 409, { error: `目录“${rawName}”已存在` });
              return;
            }
            sendJson(res, 200, { ok: true, workspace: inspectWorkspace(targetPath) });
            return;
          }
          const resolved = path.resolve(targetPath);
          fs.mkdirSync(resolved, { recursive: true });
          target = resolved;
        }
        const inspection = inspectWorkspace(target);
        if (task) {
          const changed = task.workspacePath !== inspection.path;
          if (changed && task.runtime && !isTerminal(task.runtime.state)) {
            db.runs.record(task, 'RequirementInvalidated', '已切换项目', { next: 'Cancelled' });
          }
          task.workspacePath = inspection.path;
          task.workspaceLabel = inspection.label;
          task.branchOrCollection = inspection.branch;
          task.worktreeCount = inspection.worktreeCount;
          task.diffFiles = inspection.diffFiles;
          if (changed) {
            task.alignment = task.delivery = task.deliverableMarkdown = undefined;
            task.roleMemories = {};
            task.roleProfiles = [];
            task.slotAssignments = task.customRoles = task.desktopTrace = undefined;
            task.projectStartSeq = task.stream.length + 1;
            task.brief = { goal: task.title, scope: inspection.label, acceptanceCriteria: [], confirmedDecisions: [], openQuestions: [] };
            task.state = '新建';
            task.terminalOutput = { command: '', exitCode: -1, durationMs: 0, lines: [] };
            orchestrator.taskApprovedCommands.delete(task.id);
            task.runtime = newBoard(task, '', inspection.path, '');
            db.runs.record(task, 'TaskCreated', '切换项目，新需求待填写', { key: 'create' });
          } else db.saveTask(task);
          orchestrator.events.emit('sse', { type: 'task_updated', payload: task });
        }
        db.saveSettings({ workspacePath: inspection.path });
        sendJson(res, 200, { ok: true, workspace: inspection, task });
        return;
      }

      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await readJsonBody<{ task: TaskRecord }>(req);
        // A lost response can prompt a retry. Never replace an existing turn.
        if (!body?.task || typeof body.task.id !== 'string' || !/^[\w.-]{1,140}$/.test(body.task.id) ||
            typeof body.task.title !== 'string' || !body.task.title.trim() ||
            !['frankenstein','shangyang'].includes(body.task.mode) ||
            !Number.isFinite(body.task.budgetCny) || body.task.budgetCny < 0) {
          sendJson(res, 400, { error: '无效的任务或预算' });
          return;
        }
        const existing = db.getTask(body.task.id);
        if (existing) {
          if (existing.title !== body.task.title ||
              (body.task.workspacePath && body.task.workspacePath !== existing.workspacePath)) {
            sendJson(res, 409, { error: '会话编号已被使用，请重新新建会话' });
          } else {
            sendJson(res, 200, { ok: true, task: existing });
          }
          return;
        }
        const settings = db.getSettings();
        const ws = inspectWorkspace(body.task.workspacePath || settings.workspacePath);
        let preferences;
        try { preferences = parsePreferences(body.task.preferences ?? {}); }
        catch (error) { return sendJson(res, 422, { error: String(error) }); }
        const saved: TaskRecord = {
          preferences,
          id: body.task.id, title: body.task.title, mode: body.task.mode, budgetCny: body.task.budgetCny,
          coordinatorModelId: typeof body.task.coordinatorModelId === 'string' ? body.task.coordinatorModelId : '',
          pendingCoordinatorModelId: null, state: '问清需求', paused: false, running: false, turnCount: 0,
          spentCny: 0, stream: [], ledger: [], roleProfiles: [],
          brief: { goal: body.task.title, scope: ws.label, acceptanceCriteria: [], confirmedDecisions: [], openQuestions: [] },
          terminalOutput: { command: '', exitCode: -1, durationMs: 0, lines: [] },
          workflowVersion: 2,
          workspacePath: ws.path,
          workspaceLabel: ws.label,
          branchOrCollection: ws.branch,
          worktreeCount: ws.worktreeCount,
          diffFiles: ws.diffFiles,
        };
        db.saveTask(saved);
        db.saveSettings({ activeTaskId: saved.id });
        sendJson(res, 200, { ok: true, task: saved });
        return;
      }

      const historyMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === 'PATCH' && historyMatch) {
        const edit = await readJsonBody<{ title?: unknown; archived?: unknown }>(req);
        const task = db.getTask(decodeURIComponent(historyMatch[1]));
        if (!task) {
          sendJson(res, 404, { error: '会话不存在' });
          return;
        }
        // The executor holds its own copy of the record until the turn ends.
        if (task.running || orchestrator.isTaskRunning(task.id)) {
          sendJson(res, 409, { error: '请在任务结束后管理会话' });
          return;
        }
        const singleField = edit && Object.keys(edit).length === 1;
        if (singleField && typeof edit.title === 'string' && edit.title.trim()) {
          task.title = edit.title.trim();
        } else if (singleField && typeof edit.archived === 'boolean') {
          task.archived = edit.archived;
        } else {
          sendJson(res, 400, { error: '请提供非空会话标题或有效的归档状态' });
          return;
        }
        db.saveTask(task);
        if (task.archived && db.getSettings().activeTaskId === task.id) {
          db.saveSettings({ activeTaskId: '' });
        }
        orchestrator.events.emit('sse', { type: 'task_updated', payload: task });
        sendJson(res, 200, { ok: true, task });
        return;
      }

      const prefs = pathname.match(/^\/api\/tasks\/([^/]+)\/preferences$/);
      if (method === 'PUT' && prefs) {
        const body = await readJsonBody<{ preferences: unknown; turnCount: number; seq?: number; runId?: string; previous?: unknown;
          budgetCny?: number; optionsVersion?: number }>(req);
        const task = db.getTask(decodeURIComponent(prefs[1]));
        if (!task || task.running || task.runtime?.recovery || task.turnCount !== body.turnCount ||
            (body.seq !== undefined && (body.seq !== task.runtime?.seq || body.runId !== task.runtime?.runId)) ||
            orchestrator.isTaskRunning(task.id)) return sendJson(res, 409, { error: '请在运行前设置执行选项' });
        if ((body.optionsVersion !== undefined && body.optionsVersion !== (task.optionsVersion ?? 0)) ||
            (body.previous !== undefined && JSON.stringify(body.previous) !== JSON.stringify(task.preferences ?? null)))
          return sendJson(res, 409, { error: '执行选项已被其他窗口修改，请刷新并核对' });
        if (body.budgetCny !== undefined) {
          if (!Number.isFinite(body.budgetCny) || body.budgetCny < task.spentCny || body.budgetCny <= 0 ||
              body.budgetCny > 1_000_000) return sendJson(res,422,{error:'请输入大于零且不低于已用金额的会话预算，最高 100 万元'});
          task.budgetCny=body.budgetCny;
        }
        task.optionsVersion=(task.optionsVersion ?? 0)+1;
        try { task.preferences = parsePreferences(body.preferences); }
        catch (error) { return sendJson(res, 422, { error: String(error) }); }
        db.saveTask(task);
        orchestrator.events.emit('sse', { type: 'task_updated', payload: task });
        return sendJson(res, 200, { ok: true, task });
      }

      const steer = pathname.match(/^\/api\/tasks\/([^/]+)\/steer$/);
      if (method === 'POST' && steer) {
        const change=await readJsonBody<import('../src/types/runtime').SteeringInput>(req);
        try {
          const result=orchestrator.steerTask(decodeURIComponent(steer[1]),change);
          return sendJson(res,202,{ok:true,...result,key:change.key,runId:change.runId});
        } catch(error) {
          return sendJson(res,409,{error:vault.redact(error instanceof Error ? error.message : String(error))});
        }
      }

      const msgMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/messages$/);
      if (method === 'POST' && msgMatch) {
        const taskId = decodeURIComponent(msgMatch[1]);
        const body = await readJsonBody<{
          content?: string; decision?: TaskDecision; wait?: boolean; turnCount?: number; coordinatorModelId?: string;
        }>(req);
        if (body.decision !== undefined && (!body.decision || typeof body.decision !== 'object' ||
            typeof body.decision.itemId !== 'string' || ('planId' in body.decision
              ? typeof body.decision.planId !== 'string' || 'optionId' in body.decision
              : typeof body.decision.optionId !== 'string' ||
                (body.decision.customAnswer !== undefined && typeof body.decision.customAnswer !== 'string')))) {
          return sendJson(res, 400, { error: '无效的任务选择' });
        }
        const content = body.decision ?? (typeof body.content === 'string' ? body.content.trim() : '');
        if (!content) {
          sendJson(res, 400, { error: 'Empty message' });
          return;
        }
        if (orchestrator.isTaskRunning(taskId)) {
          sendJson(res, 409, { error: '当前任务尚未结束，请先继续或停止执行' });
          return;
        }
        const current = db.getTask(taskId);
        const guard = req.headers['x-frankenstein-configuration'];
        if (guard !== undefined && guard !== admissionVersion(db))
          return sendJson(res,409,{error:'权限、角色或模型已变更，请核对后重新发送'});
        const optionsVersion = req.headers['x-frankenstein-options'];
        if (optionsVersion !== undefined && optionsVersion !== String(current?.optionsVersion ?? 0))
          return sendJson(res,409,{error:'执行选项或预算已变更，请核对最新会话后发送'});
        const requestedWorkspace = req.headers['x-frankenstein-workspace'];
        if (!current || current.running || current.runtime?.recovery ||
            (requestedWorkspace && requestedWorkspace !== encodeURIComponent(current.workspacePath ?? '')) ||
            (body.turnCount !== undefined && current.turnCount !== body.turnCount)) {
          sendJson(res, 409, { error: '会话或轮次已变更，请刷新后核对' });
          return;
        }
        const coordinatorModelId = body.coordinatorModelId === undefined
          ? current.pendingCoordinatorModelId ?? undefined : body.coordinatorModelId;
        if (coordinatorModelId !== undefined && typeof coordinatorModelId !== 'string') {
          sendJson(res, 400, { error: '无效的主控模型标识' });
          return;
        }
        let confirm!: (error?: string) => void;
        const admission = new Promise<string | undefined>(resolve => { confirm = resolve; });
        const run = orchestrator.runTaskTurn(taskId, content, { coordinatorModelId, confirm, upgrade: req.headers['x-frankenstein-workflow'] === '2' });
        const error = await Promise.race([
          admission,
          run.then(task => task?.state === '已停止' ? '确认发送前任务已停止' : '主控未确认发送，请检查会话'),
        ]);
        if (error) {
          sendJson(res, 422, { ok: false, error });
          return;
        }
        const receipt = { ok: true, accepted: true, coordinatorModelId, turnCount: current.turnCount + 1 };
        if (body.wait) sendJson(res, 200, { ...receipt, task: await run });
        else sendJson(res, 202, receipt);
        return;
      }

      const recovery = pathname.match(/^\/api\/tasks\/([^/]+)\/(recover|reconcile)$/);
      if (method === 'POST' && recovery) {
        const id = decodeURIComponent(recovery[1]);
        const body = await readJsonBody<{
          runId: string; turnCount: number; seq: number; additionalCny?: number; additionalTokens?: number; additionalMs?: number; wait?: boolean;
          operation?: string; outcome?: string; note?: string;
        }>(req);
        const task = db.getTask(id);
        const board = task?.runtime;
        if (!task || !board?.recovery || board.state !== 'Paused' || orchestrator.isTaskRunning(id) ||
            task.turnCount !== body.turnCount || board.runId !== body.runId || body.seq !== board.seq) {
          return sendJson(res, 409, { error: '中断任务已变更' });
        }
        if (recovery[2] === 'reconcile') {
          if (typeof body.operation !== 'string' || body.operation.startsWith('publish/') || !db.runs.unknown(board.runId).includes(body.operation) ||
              body.outcome !== 'notApplied' || typeof body.note !== 'string' || !body.note.trim())
            return sendJson(res, 422, { error: '请核对服务商记录并提供未生效依据' });
          db.runs.reconcile(task, body.operation, vault.redact(body.note));
          orchestrator.events.emit('sse', { type: 'task_updated', payload: task });
          return sendJson(res, 200, { ok: true, task });
        }
        let confirm!: (error?: string) => void;
        const admission = new Promise<string | undefined>(resolve => { confirm = resolve; });
        const run = orchestrator.runTaskTurn(id, board.originalRequest, { recovery: body, confirm });
        const error = await Promise.race([admission, run.then(() => '无法恢复该任务')]);
        if (error) return sendJson(res, 409, { error });
        return sendJson(res, body.wait ? 200 : 202, { ok: true, task: body.wait ? await run : db.getTask(id) });
      }

      const control = pathname.match(/^\/api\/tasks\/([^/]+)\/(pause|resume|abort)$/);
      if (method === 'POST' && control) {
        const taskId = decodeURIComponent(control[1]);
        const action = control[2];
        const { turnCount, seq, runId } = await readJsonBody<{ turnCount?: number; seq?: number; runId?: string }>(req);
        const current = db.getTask(taskId);
        if (!current || (turnCount !== undefined && current.turnCount !== turnCount) ||
            (runId !== undefined && current.runtime?.runId !== runId) ||
            (seq !== undefined && current.runtime?.seq !== seq) ||
            (current.runtime?.recovery && (seq === undefined || !runId))) {
          sendJson(res, 409, { ok: false, error: '任务或轮次已变更，请刷新会话' });
          return;
        }
        if (action === 'abort' && current.runtime?.recovery && !current.running) {
          current.runtime.recovery = undefined;
          current.runtime.superseded = undefined;
          db.runs.record(current, 'TaskCancelled', '用户取消中断任务', { next: 'Cancelled' });
          orchestrator.events.emit('sse', { type: 'task_updated', payload: current });
          return sendJson(res, 200, { ok: true, aborted: true, task: current });
        }
        if(current.running && !orchestrator.isTaskRunning(taskId)) {
          try{
            await controlOwner(db,current,action==='abort'?'cancel':action==='pause'?'pause':'resume');
            const task=db.getTask(taskId);
            orchestrator.events.emit('sse',{type:'task_updated',payload:task});
            return sendJson(res,200,{ok:true,task,...(action==='abort'?{aborted:true}:{})});
          }catch{
            return sendJson(res,409,{error:'另一进程尚未确认操作，请刷新状态核对'});
          }
        }
        const ok = action === 'abort' ? await orchestrator.abortTaskRun(taskId)
          : action === 'pause' ? await orchestrator.pauseTaskRun(taskId)
          : orchestrator.resumeTaskRun(taskId);
        sendJson(res, ok ? 200 : 409, {
          ok,
          ...(action === 'abort' ? { aborted: ok } : {}),
          ...(ok ? { task: db.getTask(taskId) } : { error: '执行器未确认，请检查任务状态后重试' }),
        });
        return;
      }

      const summaryMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(?:summary|compress)$/);
      if (method === 'POST' && summaryMatch) {
        const result = orchestrator.summarizeTask(decodeURIComponent(summaryMatch[1]));
        sendJson(res, result.status, result.task
          ? { ok: true, task: result.task, kind: 'task_summary' }
          : { ok: false, error: result.error });
        return;
      }

      const permMatch = pathname.match(
        /^\/api\/tasks\/([^/]+)\/permissions\/([^/]+)\/resolve$/,
      );
      if (method === 'POST' && permMatch) {
        const taskId = decodeURIComponent(permMatch[1]);
        const itemId = decodeURIComponent(permMatch[2]);
        const body = await readJsonBody<{
          decision: 'approved' | 'rejected';
          scope: 'once' | 'task' | 'whitelist';
        }>(req);
        if (!body || !['approved', 'rejected'].includes(body.decision) || !['once','task','whitelist'].includes(body.scope)) {
          sendJson(res, 400, { error: '无效的权限决定' });
          return;
        }
        const task = orchestrator.resolvePendingPermission(
          taskId,
          itemId,
          body.decision,
          body.scope,
        );
        if (!task) return sendJson(res,409,{ok:false,error:'权限请求已过期或已处理，请核对最新状态'});
        sendJson(res, 200, { ok:true, task });
        return;
      }

      const mergeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/merge$/);
      if (method === 'POST' && mergeMatch) {
        const taskId = decodeURIComponent(mergeMatch[1]);
        const body = await readJsonBody<{ itemId: string }>(req);
        const task = orchestrator.mergePatch(taskId, body.itemId);
        sendJson(res, task ? 200 : 409, { ok: Boolean(task), task });
        return;
      }

      const memMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/memories$/);
      if (method === 'DELETE' && memMatch) {
        const taskId = decodeURIComponent(memMatch[1]);
        const roleKey = url.searchParams.get('roleKey') || undefined;
        if (orchestrator.isTaskRunning(taskId)) return sendJson(res, 409, { error: '运行中无法清除记忆' });
        const task = db.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'Task not found' });
          return;
        }
        if (task.runtime?.recovery || task.running) return sendJson(res, 409, { error: '恢复或运行期间无法清除记忆' });
        if (roleKey && task.roleMemories) {
          const nextMemories = { ...task.roleMemories };
          delete nextMemories[roleKey];
          task.roleMemories = nextMemories;
        } else {
          task.roleMemories = {};
        }
        if (task.workspacePath) {
          db.clearProjectRoleMemory(task.workspacePath, roleKey);
        }
        db.saveTask(task);
        orchestrator.events.emit('sse', { type: 'task_updated', payload: task });
        sendJson(res, 200, { ok: true, task });
        return;
      }

      // Optional static SPA hosting for packaged Electron production builds
      if (options.serveDist && fs.existsSync(distDir)) {
        const realDist = fs.realpathSync(distDir);
        const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
        let filePath = path.resolve(realDist, rel);
        if (!filePath.startsWith(realDist + path.sep) && filePath !== realDist) {
          sendJson(res, 403, { error: '禁止访问该路径' });
          return;
        }
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(realDist, 'index.html');
        }
        const realFile = fs.realpathSync(filePath);
        if (!realFile.startsWith(realDist + path.sep)) {
          sendJson(res, 403, { error: '禁止访问该路径' });
          return;
        }
        const ext = path.extname(realFile);
        res.writeHead(200, {
          'content-type': MIME_MAP[ext] ?? 'application/octet-stream',
          'x-content-type-options': 'nosniff',
        });
        fs.createReadStream(realFile).pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      options.diagnostics?.record('engine-error', { status, message: err instanceof Error ? err.name : '' });
      const msg = vault.redact(err instanceof Error ? err.message : String(err));
      sendJson(res, status, { error: msg });
    }
  });

  const close = async () => {
    await orchestrator.stopAll();
    for (const c of sseClients) c.end();
    sseClients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  };

  return { server, db, vault, orchestrator, close };
}

// Start standalone daemon when run directly
const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const port = Number(process.env.FRANKENSTEIN_PORT || 8787);
  const { server, db } = createFrankensteinServer({
    channel:'hy4-free',port,
    workBuddyModelIds: loadWorkBuddyModelIds(),
    serveDist: process.env.NODE_ENV === 'production',
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(
      `[frankenstein-daemon] listening on http://127.0.0.1:${port} (db: ${db.dbPath})`,
    );
  });
}
