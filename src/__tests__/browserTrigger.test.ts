// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectEvidence, compileVerification } from '../../server/verification';
import type { VerificationCheck } from '../types/verification';
import type { FrozenRequirement } from '../types/runtime';
import { Snapshots } from '../../server/snapshots';
import { SecretVault } from '../../server/keychain';
import type { ToolExecutionContext } from '../../server/tools';

let root: string;
let ctx: ToolExecutionContext;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-browser-trigger-'));
  ctx = {
    workspacePath: root,
    roleTitle: '验证',
    modelName: '本地',
    vault: new SecretVault(root),
    requestPermission: async () => false,
    mode: 'frankenstein',
    rules: [],
    touchedFiles: new Set(),
    taskApprovedResources: new Set(),
    activeTier: 'turbo',
    signal: new AbortController().signal,
  };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function frozen(request: string, checks: VerificationCheck[]): FrozenRequirement {
  return {
    schemaVersion: 2, constraints: { browser: 'permitted', commands: 'forbidden', network: 'unknown' },
    version: 1, workspace: root, workspaceRevision: 'w', confirmedAt: 't', digest: 'd', request,
    intent: { what: request, why: '', preferences: [], how: [], constraints: [] },
    acceptance: [{ id: 'C1', text: request, met: false, checks }],
  };
}

const pythonRequest =
  'In /app/sample.py, change answer() to return 2. 这个页面只改动 Python 返回值，与网页无关；不要修改其他页面。';
const python = () => frozen(pythonRequest, [{ id:'K1', kind:'diff', target:'sample.py' }]);

describe('browser verification follows confirmed checks', () => {
  it('does not enable the browser for a Python edit even in a mixed web workspace', () => {
    fs.writeFileSync(path.join(root,'index.html'), '<h1>Unrelated</h1>');
    expect(compileVerification(python()).browser).toBe(false);
    expect(compileVerification({ ...python(), request: '页面文案保持原样，不影响其他网页' }).pages).toEqual([]);
  });

  it('produces no browser evidence for that Python task', async () => {
    const pool = new Snapshots(root);
    try {
      const dir = pool.fork();
      fs.writeFileSync(path.join(dir, 'sample.py'), 'def answer():\n    return 2\n');
      const plan = compileVerification(python());
      const evidence = await collectEvidence(
        pool,
        dir,
        undefined,
        pool.diff(dir),
        plan,
        ctx,
        root,
        async () => {},
      );
      expect(evidence.some(e => e.kind === 'browser')).toBe(false);
      expect(evidence.some(e => e.label === '首页截图')).toBe(false);
      expect(evidence.some(e => e.kind === 'diff' && e.label === 'sample.py')).toBe(true);
    } finally {
      pool.close();
    }
  });

  it.each([
    ['创建 index.html 并截图验证', ['index.html 存在']],
    ['用 WebGL 渲染一个三维场景', ['场景渲染正常']],
    ['使用 three.js 制作旋转立方体', ['立方体可以旋转']],
    ['实现页面交互：点击按钮弹出对话框', ['点击按钮后显示对话框']],
    ['调整页面样式，让按钮为红色', ['按钮颜色为红色']],
    ['做一个网页，展示红色按钮', ['页面展示红色按钮']],
    ['Build a responsive landing page for the product', ['Page renders correctly']],
  ])('keeps browser verification for explicit web requests: %s', (request, texts) => {
    const spec = frozen(request, [{id:'K1',kind:'browser',entry:'index.html'}]);
    spec.acceptance[0].text = texts[0];
    expect(compileVerification(spec).browser).toBe(true);
  });

  it('keeps explicit browser restrictions even with a planner probe', () => {
    const spec = frozen('不要打开浏览器，创建 index.html', [{ id:'K1', kind:'diff',target:'index.html' }]);
    spec.constraints!.browser = 'forbidden';
    const result = compileVerification(spec, { probes: [{
      kind:'viewport',criterion:'C1',file:'index.html',width:360,height:640,target:'h1'
    }] });
    expect(result).toMatchObject({noBrowser:true,pages:[],probes:[]});
    spec.acceptance[0].checks!.push({id:'K2',kind:'browser',entry:'index.html'});
    expect(() => compileVerification(spec)).toThrow(/冲突/);
  });

  it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
    'opens the confirmed non-index entry with query and hash, and checks its visible element', async () => {
      const pool = new Snapshots(root);
      try {
        const dir = pool.fork();
        const entry = 'report.html?lang=zh#top';
        fs.writeFileSync(path.join(dir, 'index.html'), '<h1>Other</h1>');
        fs.writeFileSync(path.join(dir, 'report.html'), '<body style="background:#caf"><main hidden>Report</main>' +
          '<script>document.querySelector("main").hidden=location.search!=="?lang=zh"||location.hash!=="#top"</script>');
        const plan = compileVerification(frozen('修复不能打开页面的问题，提供截图', [
          {id:'K1',kind:'browser',entry,selector:'main',assert:'visible'},
          {id:'K2',kind:'browser',entry:'index.html',selector:'main',assert:'visible'},
        ]));
        const evidence = await collectEvidence(pool,dir,undefined,pool.diff(dir),plan,ctx,root,async()=>{});
        expect(evidence.filter(e=>e.kind==='browser'), evidence.map(e=>e.log).join()).toMatchObject([
          {entry,ok:true,checkIds:['K1']},{entry:'index.html',ok:false,checkIds:['K2']},
        ]);
      } finally { pool.close(); }
    }, 60000);

  it('collects 首页截图 evidence for a real index.html screenshot request', async () => {
    const pool = new Snapshots(root);
    try {
      const dir = pool.fork();
      fs.writeFileSync(path.join(dir, 'index.html'), '<h1>Hello</h1>');
      const request = '创建 index.html 并截图验证首页';
      const plan = compileVerification(frozen(request, [{id:'K1',kind:'browser',entry:'index.html'}]));
      expect(plan.browser).toBe(true);
      const evidence = await collectEvidence(
        pool,
        dir,
        undefined,
        pool.diff(dir),
        plan,
        ctx,
        root,
        async () => {},
      );
      const shots = evidence.filter(e => e.kind === 'browser');
      expect(shots).toHaveLength(1);
      expect(shots[0].label).toBe('首页截图');
    } finally {
      pool.close();
    }
  });
});
