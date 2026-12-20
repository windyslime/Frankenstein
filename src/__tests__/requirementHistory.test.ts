// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  buildRequirementHistory,
  diffRequirements,
  requirementIntegrityOk,
} from '../../server/requirementHistory';
import { newBoard } from '../../server/lifecycle';
import { digest } from '../../server/runStore';
import { createFrankensteinServer } from '../../server/index';
import type { FrozenRequirement } from '../types/runtime';
import type { TaskRecord } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';

const DEFAULT_ACCEPTANCE: FrozenRequirement['acceptance'] = [
  { id: 'C1', text: '入口', met: false, requires: 'command' },
  { id: 'C2', text: '兼容', met: false },
];

function requirement(
  version: number,
  options: {
    request?: string;
    intent?: FrozenRequirement['intent'];
    acceptance?: FrozenRequirement['acceptance'];
    workspaceRevision?: string;
  } = {},
): FrozenRequirement {
  const body = {
    version,
    request: options.request ?? '创建 app.js',
    intent: options.intent ?? { what: '创建 app.js', why: '', how: ['写入'], constraints: [], preferences: [] },
    workspace: '/repo',
    workspaceRevision: options.workspaceRevision ?? 'rev-1',
    confirmedAt: '2026-12-19T10:00:00.000Z',
    acceptance: options.acceptance ?? structuredClone(DEFAULT_ACCEPTANCE),
  };
  return { ...body, digest: digest(body) };
}

it('diffs confirmed requirement versions and flags a tampered snapshot', () => {
  const first = requirement(1);
  const second = requirement(2, {
    request: '创建 app.js 和 tests/app.test.js',
    intent: {
      what: '创建带回归测试的 app.js',
      why: '防止入口回归',
      how: ['写入', '运行测试'],
      constraints: ['不新增依赖'],
      preferences: ['保持风格'],
    },
    acceptance: [
      { id: 'C1', text: '入口', met: false, requires: 'browser' },
      { id: 'C3', text: '回归测试通过', met: false },
    ],
    workspaceRevision: 'rev-2',
  });

  const change = diffRequirements(first, second);
  expect(change).toMatchObject({
    fromVersion: 1,
    toVersion: 2,
    material: true,
    requestChanged: true,
    goalChanged: true,
    whyChanged: true,
    workspaceRevisionChanged: true,
    addedCriteria: ['回归测试通过'],
    removedCriteria: ['兼容'],
    changedCriteria: [{ text: '入口', before: 'command', after: 'browser' }],
    addedMethods: ['运行测试'],
    removedMethods: [],
    addedConstraints: ['不新增依赖'],
    addedPreferences: ['保持风格'],
  });
  expect(diffRequirements(first, structuredClone(first))).toMatchObject({
    material: false, addedCriteria: [], removedCriteria: [], changedCriteria: [],
  });

  const history = buildRequirementHistory([second, first], 2);
  expect(history.currentVersion).toBe(2);
  expect(history.versions.map(entry => entry.requirement.version)).toEqual([1, 2]);
  expect(history.versions[0].changeFromPrevious).toBeNull();
  expect(history.versions[1].changeFromPrevious?.fromVersion).toBe(1);
  expect(history.versions.every(entry => entry.integrityOk)).toBe(true);

  expect(requirementIntegrityOk(first)).toBe(true);
  expect(requirementIntegrityOk({ ...first, request: '被改写' })).toBe(false);
  expect(buildRequirementHistory([{ ...first, request: '被改写' }], 1).versions[0].integrityOk).toBe(false);
});

describe('requirement history API', () => {
  let root: string;
  let workspace: string;
  let server: ReturnType<typeof createFrankensteinServer>;
  let task: TaskRecord;

  beforeEach(async () => {
    vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'requirement-history-'));
    workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace);
    server = createFrankensteinServer({ dataDir: path.join(root, 'data'), defaultWorkspace: workspace });
    task = {
      ...structuredClone(INITIAL_TASKS[0]), id: 'history', stream: [], ledger: [],
      workspacePath: workspace, turnCount: 0, workflowVersion: 2,
    };
    server.db.saveTask(task);
    await new Promise<void>(resolve => server.server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  function confirm(requirementVersion: FrozenRequirement) {
    task.runtime = newBoard(task, requirementVersion.request, workspace, requirementVersion.workspaceRevision);
    server.db.runs.record(task, 'TaskCreated', '新需求版本', {});
    server.db.runs.record(task, 'StateChanged', '独立提取需求', { next: 'Understanding' });
    server.db.runs.record(task, 'StateChanged', '待确认需求', { next: 'AwaitingConfirmation' });
    task.runtime.requirement = requirementVersion;
    task.alignment = {
      request: requirementVersion.request, itemId: 'align-test', confirmed: true, workspace,
      version: task.runtime.requirementVersion, workspaceRevision: requirementVersion.workspaceRevision,
      intent: requirementVersion.intent, digest: requirementVersion.digest,
    };
    server.db.runs.record(task, 'RequirementConfirmed', '确认需求', { next: 'Planning' });
  }

  it('returns versions in order with their change and integrity status', async () => {
    const first = requirement(1, { workspaceRevision: 'rev-1' });
    confirm(first);
    const second = requirement(2, {
      request: '创建 app.js 与回归测试',
      workspaceRevision: 'rev-2',
      acceptance: [
        { id: 'C1', text: '入口', met: false, requires: 'command' },
        { id: 'C3', text: '回归测试通过', met: false },
      ],
    });
    confirm(second);

    expect(server.db.runs.requirements('history').map(entry => entry.version)).toEqual([1, 2]);
    const port = (server.server.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/tasks/history/requirements`);
    expect(response.status).toBe(200);
    const history = await response.json();
    expect(history.currentVersion).toBe(2);
    expect(history.versions).toHaveLength(2);
    expect(history.versions[0]).toMatchObject({ integrityOk: true, changeFromPrevious: null });
    expect(history.versions[1].requirement.version).toBe(2);
    expect(history.versions[1].integrityOk).toBe(true);
    expect(history.versions[1].changeFromPrevious).toMatchObject({
      fromVersion: 1,
      toVersion: 2,
      requestChanged: true,
      addedCriteria: ['回归测试通过'],
      removedCriteria: ['兼容'],
    });
    expect((await fetch(`http://127.0.0.1:${port}/api/tasks/missing/requirements`)).status).toBe(404);
  });
});

it('compares actual targets, policy and role scope even when all text is unchanged', () => {
  const a = requirement(1);
  a.constraints = {browser:'permitted',commands:'forbidden',network:'unknown'};
  a.routing = {assignments:[{slotId:'right_arm',modelId:'M',scope:'task'}]};
  a.acceptance[0].checks = [{id:'K1', kind:'command', command:'node a.js'}];
  const b = structuredClone(a);
  b.acceptance[0].checks = [{id:'K40',command:'node a.js',kind:'command'}];
  expect(diffRequirements(a,b).material).toBe(false);
  b.acceptance[0].checks = [{id:'K40',kind:'command',command:'node b.js'}];
  const delta = diffRequirements(a,b);
  expect(delta.material).toBe(true);
  expect(delta.changedCriteria[0].after).toContain('node b.js');
  b.acceptance = a.acceptance;
  b.constraints!.commands='permitted';
  expect(diffRequirements(a,b).addedConstraints.join()).toContain('允许命令');
  b.constraints = a.constraints;
  b.routing!.assignments![0].scope='global';
  expect(diffRequirements(a,b).addedPreferences.join()).toContain('全局');
});
