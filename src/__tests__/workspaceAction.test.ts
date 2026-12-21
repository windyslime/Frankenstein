// @vitest-environment node
import { expect, it } from 'vitest';
import { allowedCall } from '../../server/protocol';
import { getCoordinatorTools } from '../../server/tools';
import { WorkspaceInventory } from '../../server/workspace';
import {
  bindAction,
  namesPath,
  readablePaths,
  scopedReadTools,
  unitFiles,
  type WorkspaceAction,
} from '../../server/workspaceAction';

const root = process.cwd();
const build = (...files: string[]) => {
  const index = new WorkspaceInventory();
  files.forEach(index.record);
  return index;
};
const good: WorkspaceAction = {
  action: 'edit',
  access: 'project',
  targets: ['app.js'],
  inputs: ['spec.md'],
  verify: 'related',
  evidence: 'app.js',
};
const index = build('app.js', 'app.test.js', 'spec.md', 'extra.js');
const propose = (request: string, args: Record<string, unknown> = {}) =>
  bindAction(
    [
      {
        id: 'open',
        name: 'open_workspace',
        arguments: {
          action: 'edit',
          inputs: ['spec.md'],
          targets: ['app.js'],
          readRestriction: 'no_restriction',
          verify: 'related',
          sourceLines: [1],
          ...args,
        },
      },
    ],
    request,
    index,
    root,
  );

it('checks path boundaries and does not infer an absent source from a unique local file', () => {
  expect(namesPath('prepare ./', '')).toBe(false);
  for (const input of [
    'app.js/source',
    'app.js.old',
    '../app.js',
    'C:\\app.js',
    'sub/app.js',
    './private/./app.js',
    'otherapp.js',
    'app.js-1',
  ])
    expect(namesPath(input, 'app.js'), input).toBe(false);
  for (const input of ['app.js.', '@app.js', '修复app.js', './app.js'])
    expect(namesPath(input, 'app.js'), input).toBe(true);
  expect(namesPath('按 docs\\手册.md 的要求', 'docs/手册.md')).toBe(true);
  const files = build('app.js', 'app.test.js', 'spec.md');
  expect(unitFiles({ ...good, targets: [] }, files, '让 sub/app.js 满足 spec.md')).toBeUndefined();
  expect(unitFiles({ ...good, inputs: [] }, files, '让 app.js 满足 lost.md')).toBeUndefined();
  expect(unitFiles({ ...good, targets: [] }, files, '依据 spec.md 落实新的规则')).toEqual({
    target: 'app.js',
    test: 'app.test.js',
    guides: ['spec.md'],
  });
  files.record('__tests__/app.spec.js');
  expect(unitFiles(good, files, 'app.js 按 spec.md 处理')).toBeUndefined();
});

it('binds only explicit input and edit paths from the current request', () => {
  const raw = 'spec.md is the reference. Bring app.js in line.';
  expect(propose(raw)).toMatchObject({ ...good, evidence: raw });
  // Reading the file to be edited is expected. Conversely, merely reading
  // another file must not turn it into an additional write target.
  expect(propose(raw, { inputs: ['app.js', 'spec.md'] })).toEqual(propose(raw));
  expect(propose(raw, { inputs: ['spec.md', './app.js'] })).toEqual(propose(raw));
  const readonly = propose(raw, { inputs: ['app.js', 'spec.md'], targets: [], action: 'inspect' });
  expect(readonly.inputs).toEqual(['app.js', 'spec.md']);
  expect(readonly.targets).toEqual([]);
  for (const changes of [
    { inputs: ['extra.js'] },
    { inputs: ['app.js'] },
    { inputs: ['spec.md', 'spec.md'] },
    { targets: ['EXTRA.js'] },
    { evidence: 'spec.md' },
    { evidence: 'false' },
    { targets: ['/app.js'] },
    { targets: ['../app.js'] },
    { targets: ['app.test.js'] },
    { targets: ['spec.md'], inputs: [] },
    { readRestriction: 'user_bans_all_files' },
    { action: 'inspect' },
    { access: 'project' },
    { action: 'write_file' },
  ])
    expect(propose(raw, changes).action, JSON.stringify(changes)).toBe('ask');
  expect(
    propose('app.js follows spec.md. Do not read anything else.', { readRestriction: 'user_bans_other_files' })
      .access,
  ).toBe('named');
});

it('removes discovery and enforces the same file set in the actual tool validator', () => {
  const original = getCoordinatorTools();
  const action: WorkspaceAction = { ...good, access: 'named' };
  const tools = scopedReadTools(original, readablePaths(action, ['out.js']));
  const canRead = (file: string) =>
    allowedCall({ id: 'r', name: 'read_file', arguments: { path: file } }, tools, root);
  expect(canRead('out.js')).toBe(true);
  expect(canRead('spec.md')).toBe(true);
  expect(canRead('app.js')).toBe(true);
  expect(canRead('extra.js')).toBe(false);
  expect(tools.some((t) => ['search_files', 'list_files'].includes(t.name))).toBe(false);
  expect(scopedReadTools(original, []).some((t) => t.name === 'read_file')).toBe(false);
  expect(scopedReadTools(original, undefined)).toBe(original);
  expect(allowedCall({ id: 'r', name: 'read_file', arguments: { path: 'extra.js' } }, original, root)).toBe(true);
});

it('can open an empty project without authorizing any reads of unlisted existing paths', () => {
  const a = propose('请交付完整的网页项目。禁止读取其它文件。', {
    action: 'project',
    inputs: [],
    targets: [],
    readRestriction: 'user_bans_other_files',
  });
  expect(a.action).toBe('project');
  expect(readablePaths(a)).toEqual([]);
  expect(readablePaths(a, ['new.js'])).toEqual(['new.js']);
  expect(readablePaths(a, ['new.js'])).not.toContain('app.js');
  expect(
    propose('请处理 app.js', { action: 'edit', inputs: [], targets: [], readRestriction: 'user_bans_other_files' })
      .action,
  ).toBe('ask');
});

it('keeps requested new files separate from readable inputs and existing edit targets', () => {
  const request = '请将 spec.md 落地成 loan.html。';
  const args = { action: 'project', targets: [], creates: ['loan.html'] };
  const selected = propose(request, args);
  expect(selected.action).toBe('project');
  expect(selected.creates).toEqual(['loan.html']);
  expect(readablePaths({ ...selected, access: 'named' })).toEqual(['spec.md']);
  for (const changes of [
    { creates: ['app.js'] },
    { creates: ['other.html'] },
    { action: 'edit' },
    { action: 'inspect' },
    { targets: ['spec.md'] },
    { creates: ['../loan.html'] },
    { creates: ['loan.html', './loan.html'] },
  ]) {
    expect(propose(request + ' 已有 app.js 和 ../loan.html', { ...args, ...changes }).action).toBe('ask');
  }
});

it('anchors a multiline proposal to host line numbers without reproducing the user’s instructions', async () => {
  const { workspacePrompt, openTool } = await import('../../server/workspaceAction');
  const request = '围绕本地交付。\r\n\r\n参考 spec.md。\r\n其余文件保留。\r\n只新建 view.html。';
  const args = {
    action: 'project',
    inputs: ['spec.md'],
    targets: [],
    creates: ['view.html'],
    sourceLines: [3, 5],
  };
  const bind = (change: Record<string, unknown>) =>
    bindAction(
      [
        {
          id: 'x',
          name: 'open_workspace',
          arguments: { readRestriction: 'user_bans_other_files', verify: 'none', ...args, ...change },
        },
      ],
      request,
      index,
      root,
    );
  expect(bind({})).toMatchObject({
    action: 'project',
    access: 'named',
    creates: ['view.html'],
    evidence: '参考 spec.md。\r\n其余文件保留。\r\n只新建 view.html。',
  });
  expect(workspacePrompt(request)).toContain('5\t只新建 view.html。');
  const schema = openTool(request, index).parameters;
  expect(schema.required).toContain('sourceLines');
  expect(schema.properties).not.toHaveProperty('evidence');
  for (const sourceLines of [[0], [1.2], [-1], [6], ['5'], [], [2]]) {
    expect(bind({ sourceLines }).action).toBe('ask');
  }
  expect(bind({ sourceLines: [1, 5], action: 'edit', creates: [], targets: ['app.js'] }).action).toBe('ask');
  expect(bind({ evidence: 'gratuitous claims' }).action).toBe('ask');
});

it('anchors a new project in the original span even across empty separator lines', async () => {
  const { openTool } = await import('../../server/workspaceAction');
  const request = '请从零开发工具，创建 ui.html。\r\n \r\n不得读取已有文件。\r\n\r\n离线打开。';
  const args = {
    action: 'project',
    inputs: [],
    targets: [],
    creates: ['ui.html'],
    readRestriction: 'user_bans_all_files',
    sourceLines: [1, 2, 3, 4, 5],
  };
  const bound = propose(request, args);
  expect(bound).toMatchObject({ action: 'project', access: 'none', evidence: request });
  expect(readablePaths(bound)).toEqual([]);
  const source = (openTool(request, index).parameters.properties as Record<string, unknown>).sourceLines;
  expect(source).toMatchObject({ items: { type: 'integer', enum: [1, 3, 5] } });
  for (const patch of [
    { inputs: ['spec.md'] },
    { targets: ['app.js'] },
    { creates: ['app.js'] },
    { creates: ['other.html'] },
    { sourceLines: [2, 4] },
    { sourceLines: [1, 6] },
    { sourceLines: [1, 4] },
    { sourceLines: [2, 3, 5] },
    { sourceLines: [1, 2, 3.5, 5] },
    { sourceLines: [] },
    { discoverGuide: true },
  ])
    expect(propose(request, { ...args, ...patch }).action).toBe('ask');
});

it('binds each new path and each edit in a mixed request to its own cited line', () => {
  const request = '按 spec.md 把 app.js 的规则拆出来。\n新建 logic.js 存放规则。\n不涉及 extra.js。';
  const fields = { action: 'project', creates: ['logic.js'], sourceLines: [1, 2], readRestriction: 'user_bans_other_files' };
  const plan = propose(request, fields);
  expect(plan).toMatchObject({ action: 'project', targets: ['app.js'], creates: ['logic.js'], access: 'named' });
  expect(readablePaths(plan)).toEqual(['spec.md', 'app.js']);
  expect(unitFiles(plan, index, request)).toBeUndefined();
  for (const changes of [
    { sourceLines: [1] },
    { sourceLines: [2] },
    { targets: ['extra.js'] },
    { inputs: [] },
    { readRestriction: 'user_bans_all_files' },
    { action: 'edit' },
    { creates: ['extra.js'] },
    { creates: ['logic.js', 'addon.js'] },
    { creates: ['logic.js', 'LOGIC.js'] },
    { creates: ['logic.js', 'logic.test.js'] },
  ]) expect(propose(request + ' 仅作参考 LOGIC.js、logic.test.js', { ...fields, ...changes })).toHaveProperty('action', 'ask');
});
