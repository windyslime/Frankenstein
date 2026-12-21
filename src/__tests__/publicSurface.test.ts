// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { publicMethods, readExamples, exampleProbe } from '../../server/publicSurface';
import { inspectWorkspaceWebpage, renderedPage } from '../../server/headlessInspect';

it('only considers explicitly named application namespaces and callable names in the same description', () => {
  expect(
    publicMethods([
      '见 window.Catalog.lookup(code)，另有 window.Catalog.state()。',
      '请在 window.costs 提供以下接口\ncompute(x) 以及 reset()。',
      'other(x)',
    ]),
  ).toEqual(['Catalog.lookup', 'Catalog.state', 'costs.compute', 'costs.reset']);
  expect(
    publicMethods([
      'window.fetch(x); window.history.back(); window.location.assign(url); window.document.write(html)',
      'window.__proto__.run(); window.Test.constructor(x); window.store.get(key); window.sessionStorage.clear()',
    ]),
  ).toEqual(['store.get']);
  expect(publicMethods(['somewindow.foo.method()', 'window.settings', 'alert(x)'])).toEqual([]);
});

it('rejects scripts, excessive operations, unregistered targets and unsupported argument shapes', () => {
  const methods = ['Catalog.lookup'];
  const read = (values: unknown[]) => readExamples(JSON.stringify({ examples: values }), methods);
  const good = { method: 'Catalog.lookup', args: [{ text: '中文', limit: 10 }] };
  expect(read([good])).toEqual([good]);
  for (const v of [
    { ...good, script: 'bad' },
    { ...good, method: 'other' },
    { ...good, args: 2 },
    { ...good, args: [{ constructor: 'x' }] },
    { ...good, args: ['x'.repeat(5000)] },
    { ...good, method: 'Catalog.__proto__' },
  ]) {
    expect(read([v])).toEqual([]);
    expect(() => exampleProbe([v] as never, methods)).toThrow();
  }
  expect(read(Array(80).fill(good)).length).toBeLessThanOrEqual(8);
  expect(readExamples('{"examples":[{"method":"Catalog.lookup","args":[1e999]}]}', methods)).toEqual([]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'observes real public methods with literal arguments in a fresh offline renderer and does not invoke accessors',
  async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-contract-'));
    try {
      fs.writeFileSync(
        path.join(work, 'index.html'),
        '<body style="background:linear-gradient(white,blue)">Ready<script>' +
          'let n=0;window.Catalog={get hidden(){n+=100;return ()=>1}, async update(a){n++;a.flag=true;return a}, state(){return n}, list(){return Array(10000).fill(n)}, error(){throw Error("invalid request")}};</script>',
      );
      const methods = ['Catalog.update', 'Catalog.hidden', 'Catalog.state', 'Catalog.list', 'Catalog.error'];
      const arg = { text: '");document.body.innerHTML="bad";throw Error(); //' };
      const calls = methods.map((method, i) => ({ method, args: i === 0 ? [arg] : [] }));
      const result = await inspectWorkspaceWebpage({
        workspacePath: work,
        signal: new AbortController().signal,
        screenshotAbsPath: path.join(work, 'proof.png'),
        waitMs: 320,
        evalScript: exampleProbe(calls, methods),
      });
      expect(renderedPage(result), JSON.stringify(result).slice(0, 1000)).toBe(true);
      expect(result.evalResult).toMatchObject([
        { ok: true, mutated: true, value: { ...arg, flag: true } },
        { ok: false },
        { ok: true, value: 1 },
        { ok: true, truncated: true },
        { ok: false, error: expect.stringContaining('invalid request') },
      ]);
      expect(JSON.stringify(result.evalResult).length).toBeLessThan(7500);
      expect(arg).not.toHaveProperty('flag');
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'tests an interface separately from browser obligations, once per page, only with browser permission',
  async () => {
    const { Snapshots } = await import('../../server/snapshots');
    const { collectEvidence } = await import('../../server/verification');
    const { SecretVault } = await import('../../server/keychain');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-api-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-output-'));
    const pool = new Snapshots(root);
    try {
      const dir = pool.fork();
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<body style="background:linear-gradient(white,blue)">Ready<script>window.orders={amount(n){return n*3}}</script>',
      );
      const ctx = {
        workspacePath: root,
        mode: 'frankenstein' as const,
        roleTitle: 'qa',
        modelName: 'test',
        activeTier: 'turbo' as const,
        rules: [],
        taskApprovedResources: new Set<string>(),
        touchedFiles: new Set<string>(),
        vault: new SecretVault(out),
        signal: new AbortController().signal,
        requestPermission: async () => false,
      };
      const page = { kind: 'browser' as const, id: 'A', entry: 'index.html' };
      const test = {
        commands: [],
        noCommands: true,
        browser: true,
        replay: false,
        pages: [page, { ...page, width: 1024, height: 768, id: 'B' }],
        obligations: [{ criterion: 'C1', check: page }],
        publicMethods: ['orders.amount'],
      };
      let calls = 0;
      const walk = Object.assign(async () => [], {
        examples: () => {
          calls++;
          return [{ method: 'orders.amount', args: [3] }];
        },
      });
      const collect = (noBrowser: boolean) =>
        collectEvidence(
          pool,
          dir,
          undefined,
          pool.diff(dir),
          { ...test, noBrowser },
          ctx,
          out,
          async () => {},
          undefined,
          undefined,
          walk,
        );
      await collect(true);
      expect(calls).toBe(0);
      const results = (await collect(false)).filter((e) => e.kind === 'browser');
      expect(calls).toBe(1);
      expect(results).toHaveLength(3);
      expect(results[0].checkIds).toEqual(['A']);
      expect(results[1]).toMatchObject({ ok: true, checkIds: [], screenshot: expect.any(String) });
      expect(JSON.parse(results[1].log)).toMatchObject({
        examples: [{ method: 'orders.amount', args: [3] }],
        results: [{ ok: true, value: 9 }],
      });
    } finally {
      pool.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  },
  35000,
);

it('binds optional state readings to the methods in the request and rejects extra fields', async () => {
  const { readFlows } = await import('../../server/userFlows');
  const steps = [{ act: 'click', target: '#buy' }];
  const flow = { goal: 'purchase', steps, readout: 'store.state' };
  const input = (f: unknown) => JSON.stringify({ flows: [f] });
  expect(readFlows(input(flow), ['store.state'])).toEqual([flow]);
  expect(readFlows(input(flow))).toEqual([]);
  expect(readFlows(input({ ...flow, args: ['x'] }), ['store.state'])).toEqual([]);
  for (const readout of [
    'window.store.state',
    'store.unknown',
    'history.back',
    'store.constructor',
    'store.state();',
    null,
    {},
  ]) {
    expect(readFlows(input({ ...flow, readout }), ['store.state', 'history.back', 'store.constructor'])).toEqual(
      [],
    );
  }
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'reads the result of trusted input on the same page without replacing the display check',
  async () => {
    const { Snapshots } = await import('../../server/snapshots');
    const { collectEvidence } = await import('../../server/verification');
    const { SecretVault } = await import('../../server/keychain');
    const { describeWalk } = await import('../../server/userFlows');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-readout-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-report-'));
    const pool = new Snapshots(root);
    try {
      const dir = pool.fork();
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<body style="background:linear-gradient(white,blue)"><button id="buy" onclick="if(event.isTrusted) n++">Add</button><script>let n=0;window.store={state(){return {count:n}},fail(){throw Error("no reading")}}</script>',
      );
      const ctx = {
        workspacePath: root,
        mode: 'frankenstein' as const,
        roleTitle: 'qa',
        modelName: 'test',
        activeTier: 'turbo' as const,
        rules: [],
        taskApprovedResources: new Set<string>(),
        touchedFiles: new Set<string>(),
        vault: new SecretVault(out),
        signal: new AbortController().signal,
        requestPermission: async () => false,
      };
      const page = { kind: 'browser' as const, id: 'A', entry: 'index.html' };
      const test = {
        commands: [],
        noCommands: true,
        browser: true,
        replay: false,
        pages: [page],
        obligations: [{ criterion: 'C1', check: page }],
        publicMethods: ['store.state', 'store.fail'],
      };
      const base = { goal: 'purchase', steps: [{ act: 'click' as const, target: '#buy' }] };
      const state = { ...base, readout: 'store.state' };
      const walk = async () => [base, state, { ...state }, { ...state, readout: 'store.fail' }];
      const results = (
        await collectEvidence(
          pool,
          dir,
          undefined,
          pool.diff(dir),
          test,
          ctx,
          out,
          async () => {},
          undefined,
          undefined,
          walk,
        )
      ).filter((e) => e.kind === 'browser');
      expect(results).toHaveLength(4);
      expect(results[0].checkIds).toEqual(['A']);
      expect(JSON.parse(results[1].log)).not.toHaveProperty('readout');
      const reading = { method: 'store.state', ok: true, value: { count: 1 } };
      expect(results[2]).toMatchObject({ ok: true, checkIds: [], observation: { flowComplete: true } });
      expect(JSON.parse(results[2].log)).toMatchObject({ readout: reading });
      expect(describeWalk({ flow: state, evidence: results[2] })).toMatchObject({ readout: reading });
      expect(JSON.parse(results[3].log)).toMatchObject({
        readout: { method: 'store.fail', ok: false, error: expect.stringContaining('no reading') },
      });
    } finally {
      pool.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  },
  35000,
);

it('recognizes directly declared window functions without granting neighboring prose or bindings', () => {
  const methods = publicMethods([
    '已提供 window.summarize (records)，输出字段需要兼容 normalize(input)。',
    'window.inventory.get(x) and window.inventory.set(y)',
    'window.member; window.math; window.x.y.z();',
    'window.fetch(url); window.open(href); window.history.go(); window.eval(s)',
  ]);
  expect(methods).toContain('window.summarize');
  expect(methods).toEqual(['window.summarize', 'inventory.get', 'inventory.set']);
  expect(
    readExamples(
      JSON.stringify({
        examples: [
          { method: 'window.summarize', args: [[]] },
          { method: 'normalize', args: [] },
          { method: 'window.eval', args: ['x'] },
          { method: 'window.inventory', args: [] },
        ],
      }),
      methods,
    ),
  ).toEqual([{ method: 'window.summarize', args: [[]] }]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'uses fresh data properties for public global functions and refuses built-in names and getters',
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-public-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<body>Ready<script>' +
          'let observed=0;window.measureBox=({w,h})=>({area:w*h});' +
          'Object.defineProperty(window,"hiddenMethod",{get(){observed++;return ()=>123}});' +
          'window.setInterval=()=>{observed++;return 5};window.countCalls=()=>observed;' +
          'window.formatLabel=String;window.wideArea=async()=>88;</script>',
      );
      const methods = publicMethods([
        'window.measureBox(data), window.hiddenMethod(), window.setInterval(), window.formatLabel(), window.wideArea(), window.countCalls()',
      ]);
      const script = exampleProbe(
        methods.map((method, i) => ({ method, args: i === 0 ? [{ w: 5, h: 4 }] : [] })),
        methods,
      );
      const result = await inspectWorkspaceWebpage({
        workspacePath: dir,
        signal: new AbortController().signal,
        waitMs: 150,
        evalScript: script,
      });
      expect(result.evalResult).toMatchObject([
        { method: 'window.measureBox', ok: true, value: { area: 20 }, mutated: false },
        { ok: false },
        { ok: false },
        { ok: false },
        { ok: true, value: 88 },
        { ok: true, value: 0 },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);
