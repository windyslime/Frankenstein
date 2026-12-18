import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AnatomicalSlotId,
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
import { SecretVault } from './keychain';
import { FrankensteinOrchestrator } from './orchestrator';
import { buildModelSkillSummaries } from './scoring';
import { inspectWorkspace } from './workspace';
import { modelAllowed, workBuddyModelError } from '../src/services/workbuddy';

export interface CreateServerOptions {
  dataDir?: string;
  defaultWorkspace?: string;
  port?: number;
  serveDist?: boolean;
  workBuddyModelIds?: readonly string[];
}

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve((raw ? JSON.parse(raw) : {}) as T);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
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
  const workBuddyModelIds = options.serveDist || process.env.NODE_ENV === 'production'
    ? undefined : options.workBuddyModelIds;
  const db = new FrankensteinDatabase(options.dataDir, options.defaultWorkspace, workBuddyModelIds);
  const vault = new SecretVault(db.dataDir);
  const orchestrator = new FrankensteinOrchestrator(db, vault);
  const sseClients = new Set<http.ServerResponse>();

  orchestrator.events.on('sse', (evt: { type: string; payload: unknown }) => {
    const frame = `event: ${evt.type}\ndata: ${JSON.stringify(evt.payload)}\n\n`;
    for (const client of sseClients) {
      client.write(frame);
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
            lastError: result.ok ? null : result.detail,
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

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    // Allow local dev origins cleanly
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, x-frankenstein-workflow');
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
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
          res.write(': heartbeat\n\n');
        }, 15000);
        req.on('close', () => {
          clearInterval(hb);
          sseClients.delete(res);
        });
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
          rigSlots: db.getRigSlots(),
          policyRules: db.getPolicyRules(),
          benchmarks: db.getBenchmarks(),
          modelScores: buildModelSkillSummaries(db.getModels(), db.getRawModelSkillScores()),
          tasks: db.getTasks(),
        });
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

        const edits = body.modelEdits ?? body.models;
        if (edits?.length) {
          const providers = body.providers ? db.withModelPolicy(body.providers) : db.getProviders();
          const byId = new Map(providers.map(p => [p.id, p]));
          if (edits.some(m => !modelAllowed(byId.get(m.providerId), m.modelId))) {
            sendJson(res, 422, { ok: false, error: workBuddyModelError });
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
        if (body.rigSlots && !orchestrator.hasRunningTasks()) {
          db.saveRigSlots(body.rigSlots);
        }
        if (body.policyRules) db.savePolicyRules(body.policyRules);
        if (body.tasks) {
          for (const t of body.tasks) {
            if (!orchestrator.isTaskRunning(t.id)) {
              db.saveTask(t);
            }
          }
        }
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
            ...(body.activePresetId ? { activePresetId: body.activePresetId } : {}),
            ...(body.activeTaskId ? { activeTaskId: body.activeTaskId } : {}),
          });
        }
        sendJson(res, 200, { ok: true });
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
          const models = db.getModels().filter((model) => model.providerId === providerId);
          const result = await testProviderConnection(provider, models, vault, secret);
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
        const pModels = db.getModels().filter((m) => m.providerId === providerId);
        const result = await testProviderConnection(provider, pModels, vault);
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

      if (method === 'POST' && pathname === '/api/workspace/inspect') {
        const body = await readJsonBody<{ path?: string; taskId?: string }>(req);
        const target = body.path?.trim() || db.getSettings().workspacePath;
        const inspection = inspectWorkspace(target);
        db.saveSettings({ workspacePath: inspection.path });

        if (body.taskId) {
          const task = db.getTask(body.taskId);
          if (task) {
            task.workspacePath = inspection.path;
            task.workspaceLabel = inspection.label;
            task.branchOrCollection = inspection.branch;
            task.worktreeCount = inspection.worktreeCount;
            task.diffFiles = inspection.diffFiles;
            db.saveTask(task);
            orchestrator.events.emit('sse', {
              type: 'task_updated',
              payload: task,
            });
          }
        }
        sendJson(res, 200, { ok: true, workspace: inspection });
        return;
      }

      if (method === 'POST' && pathname === '/api/workspace/create') {
        const body = await readJsonBody<{
          path?: string;
          name?: string;
          taskId?: string;
        }>(req);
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
        const inspection = inspectWorkspace(resolved);
        db.saveSettings({ workspacePath: inspection.path });

        if (body.taskId) {
          const task = db.getTask(body.taskId);
          if (task) {
            task.workspacePath = inspection.path;
            task.workspaceLabel = inspection.label;
            task.branchOrCollection = inspection.branch;
            task.worktreeCount = inspection.worktreeCount;
            task.diffFiles = inspection.diffFiles;
            db.saveTask(task);
            orchestrator.events.emit('sse', {
              type: 'task_updated',
              payload: task,
            });
          }
        }
        sendJson(res, 200, { ok: true, workspace: inspection });
        return;
      }

      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await readJsonBody<{ task: TaskRecord }>(req);
        // A lost response can prompt a retry. Never replace an existing turn.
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
        const saved: TaskRecord = {
          ...body.task,
          workflowVersion: 2,
          alignment: undefined, delivery: undefined,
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

      const msgMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/messages$/);
      if (method === 'POST' && msgMatch) {
        const taskId = decodeURIComponent(msgMatch[1]);
        const body = await readJsonBody<{
          content?: string; decision?: TaskDecision; wait?: boolean; turnCount?: number; coordinatorModelId?: string;
        }>(req);
        const content = body.decision ?? body.content?.trim() ?? '';
        if (!content) {
          sendJson(res, 400, { error: 'Empty message' });
          return;
        }
        if (orchestrator.isTaskRunning(taskId)) {
          sendJson(res, 409, { error: '当前任务尚未结束，请先继续或停止执行' });
          return;
        }
        const current = db.getTask(taskId);
        if (!current || (body.turnCount !== undefined && current.turnCount !== body.turnCount)) {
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

      const control = pathname.match(/^\/api\/tasks\/([^/]+)\/(pause|resume|abort)$/);
      if (method === 'POST' && control) {
        const taskId = decodeURIComponent(control[1]);
        const action = control[2];
        const { turnCount } = await readJsonBody<{ turnCount?: number }>(req);
        const current = db.getTask(taskId);
        if (!current || (turnCount !== undefined && current.turnCount !== turnCount)) {
          sendJson(res, 409, { ok: false, error: '任务或轮次已变更，请刷新会话' });
          return;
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
        const task = orchestrator.resolvePendingPermission(
          taskId,
          itemId,
          body.decision,
          body.scope,
        );
        sendJson(res, 200, { ok: Boolean(task), task });
        return;
      }

      const mergeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/merge$/);
      if (method === 'POST' && mergeMatch) {
        const taskId = decodeURIComponent(mergeMatch[1]);
        const body = await readJsonBody<{ itemId: string }>(req);
        const task = orchestrator.mergePatch(taskId, body.itemId);
        sendJson(res, 200, { ok: Boolean(task), task });
        return;
      }

      const memMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/memories$/);
      if (method === 'DELETE' && memMatch) {
        const taskId = decodeURIComponent(memMatch[1]);
        const roleKey = url.searchParams.get('roleKey') || undefined;
        const task = db.getTask(taskId);
        if (!task) {
          sendJson(res, 404, { error: 'Task not found' });
          return;
        }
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
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        let filePath = path.join(distDir, rel);
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(distDir, 'index.html');
        }
        const ext = path.extname(filePath);
        res.writeHead(200, {
          'content-type': MIME_MAP[ext] ?? 'application/octet-stream',
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  const close = async () => {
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
    port,
    workBuddyModelIds: loadWorkBuddyModelIds(),
    serveDist: process.env.NODE_ENV === 'production',
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(
      `[frankenstein-daemon] listening on http://127.0.0.1:${port} (db: ${db.dbPath})`,
    );
  });
}
