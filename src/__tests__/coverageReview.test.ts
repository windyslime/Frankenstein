// @vitest-environment node
import { expect, it } from 'vitest';
import type { DeliveryInput, ModelPair } from '../../server/deliveryEngine';
import type { RunStore } from '../../server/runStore';
import type { Evidence } from '../../src/types/domain';
import { finalWalk } from '../../server/integrationReview';
import { structuralStep } from '../../server/programming';

it('collects missing browser evidence using the actual opening, without spending twice on replay', async () => {
  let calls = 0,
    time = 900000;
  const values = new Map<string, unknown>();
  const runs = {
    get: (_: string, k: string) => values.get(k),
    put: (_: string, k: string, v: unknown) => values.set(k, v),
  } as unknown as RunStore;
  const input = {
    task: {
      runtime: { runId: 'run', requirementVersion: 1, requirement: { acceptance: [] } },
      delivery: {
        candidates: [{ passed: false, id: 'old', checks: [{ met: false, reason: 'missing deletion' }] }],
      },
    },
    run: { budget: { timeLeft: () => time, exhausted: () => false } },
    inference: async (
      _slot: string,
      _pair: unknown,
      _title: string,
      _system: string,
      prompt: string,
      _images: unknown,
      _choices: unknown,
      op: string,
    ) => {
      expect(prompt).toContain('missing deletion');
      expect(prompt).toContain('visible');
      expect(prompt).toContain('quantity changed to 5');
      expect(prompt).toContain('aria-selected');
      expect(prompt).not.toContain('unrelated-control');
      expect(structuralStep(op)).toBe(true);
      calls++;
      return JSON.stringify({
        flows: [{ goal: 'delete', steps: [{ act: 'click', target: 'Remove' }] }],
        examples: [{ method: 'store.count', args: [] }],
      });
    },
  } as unknown as DeliveryInput;
  const page = { kind: 'browser' as const, id: 'P1', entry: 'index.html' };
  const open = { kind: 'browser' as const, id: 'E1', label: 'page', ok: true, log: 'visible' } satisfies Evidence;
  const verifier = { model: { capabilities: { vision: false } } } as ModelPair;
  const build = (id: string) =>
    finalWalk({
      input,
      runs,
      verifier,
      spec: 'request',
      candidateId: id,
      plan: {
        commands: [],
        noCommands: true,
        browser: true,
        replay: false,
        pages: [page],
        publicMethods: ['store.count'],
      },
      revision: 'version',
    });
  const trial = build('trial');
  const extra = await trial.extend!(page, open, [
    {
      flow: { goal: 'adjust quantity', steps: [{ act: 'click', target: 'Plus' }] },
      evidence: {
        ...open,
        observation: { flowComplete: true },
        log: JSON.stringify({
          evalResult: {
            trace: [
              {
                act: 'click',
                target: 'Plus',
                ok: true,
                states: [{ key: 'aria-selected', from: 'false', to: 'true' }],
                change: 'quantity changed to 5',
              },
            ],
            controls: [{ label: 'unrelated-control' }],
          },
        }),
      },
    },
  ]);
  expect(extra).toHaveLength(1);
  expect(trial.examples!(page)).toEqual([{ method: 'store.count', args: [] }]);
  time = 1000;
  const restore = build('trial');
  expect(await restore.extend!(page, open, [])).toEqual(extra);
  expect(restore.examples!(page)).toEqual(trial.examples!(page));
  expect(await build('too-late').extend!(page, open, [])).toEqual([]);
  expect(calls).toBe(1);
});

it('skips another development pass only for an unchanged, working candidate explicitly routed to a browser recheck', async () => {
  const { observationTarget } = await import('../../server/integrationReview');
  const report = {
    id: 'a',
    passed: false,
    workspaceRevision: 'same',
    wave: 1,
    requirementVersion: 2,
    checks: [{ met: false }],
    evidence: [
      { kind: 'browser', ok: true, screenshot: 'screen.png' },
      { kind: 'command', ok: true, exitCode: 0 },
    ],
  } as unknown as import('../types/domain').CandidateReport;
  const check = (a: typeof report, decision: unknown = 'observe') => observationTarget(a, decision, 2, 2, 'same');
  expect(check(report)).toBe(true);
  expect(check(report, 'repair')).toBe(false);
  expect(check({ ...report, passed: true })).toBe(false);
  expect(check({ ...report, workspaceRevision: 'changed' })).toBe(false);
  expect(check({ ...report, requirementVersion: 3 })).toBe(false);
  expect(check({ ...report, wave: 2 })).toBe(false);
  expect(check({ ...report, evidence: [report.evidence[0], { ...report.evidence[1], exitCode: 3 }] })).toBe(false);
  expect(check({ ...report, evidence: [{ ...report.evidence[0], ok: false }] })).toBe(false);
  expect(check({ ...report, evidence: [report.evidence[1]] })).toBe(false);
});

it('uses previous measured blind time instead of a slow development inspection for the same source', async () => {
  const values = new Map<string, unknown>([
    ['integration/new/costs', { inspect: 504000, check: 60000, walk: 22000 }],
    ['extension/old', { flows: [{ goal: 'original', steps: [{ act: 'click', target: 'Open' }] }], examples: [] }],
  ]);
  const runs = {
    get: (_: string, k: string) => values.get(k),
    put: (_: string, k: string, v: unknown) => values.set(k, v),
  } as unknown as RunStore;
  const input = {
    task: {
      runtime: { runId: 'run', requirementVersion: 2, requirement: { acceptance: [] } },
      delivery: {
        candidates: [
          {
            passed: false,
            id: 'old',
            checks: [{ met: false, reason: 'unobserved' }],
            workspaceRevision: 'current',
            requirementVersion: 2,
            reviewDurationMs: 121000,
          },
        ],
      },
    },
    run: { budget: { timeLeft: () => 298000, exhausted: () => false } },
    inference: async () => JSON.stringify({ flows: [{ goal: 'more', steps: [{ act: 'key', value: 'Enter' }] }] }),
  } as unknown as DeliveryInput;
  const page = { kind: 'browser' as const, id: 'P1', entry: 'index.html' };
  const open = { kind: 'browser' as const, id: 'E1', label: 'page', ok: true, log: 'visible' } satisfies Evidence;
  const build = (revision: string) =>
    finalWalk({
      input,
      runs,
      verifier: { model: { capabilities: { vision: false } } } as ModelPair,
      spec: 'request',
      candidateId: 'new',
      plan: { commands: [], noCommands: true, browser: true, replay: false, pages: [page] },
      revision,
    });
  const walk = build('current');
  expect(walk.carry!(page).map((f) => f.goal)).toEqual(['original']);
  expect(build('other').carry!(page)).toEqual([]);
  expect((await walk.extend!(page, open, [])).map((f) => f.goal)).toEqual(['more']);
});

it('measures uncovered input on distinct entries, keeps existing API sequences and replays no model calls', async () => {
  const pages = [
    { id: 'P', entry: 'home.html', kind: 'browser' as const },
    { id: 'Q', entry: 'home.html', kind: 'browser' as const, width: 1024, height: 720 },
    { id: 'R', entry: 'editor.html', kind: 'browser' as const },
  ];
  const existing = [{ method: 'cart.read', args: [] }];
  const database = new Map<string, unknown>([['walk/r/P/api', existing]]);
  const runs = {
    get: (_: string, k: string) => database.get(k),
    put: (_: string, k: string, v: unknown) => database.set(k, v),
  } as unknown as RunStore;
  const requests: string[] = [];
  const input = {
    task: {
      runtime: { runId: 'x', requirementVersion: 1, requirement: { acceptance: [] } },
      delivery: { candidates: [] },
    },
    run: { budget: { timeLeft: () => 900000, exhausted: () => false } },
    inference: async (_a: string, _b: unknown, _c: string, sys: string, prompt: string) => {
      requests.push(prompt);
      expect(sys).toContain('cart.read');
      return JSON.stringify({
        flows: [{ goal: 'read', steps: [{ act: 'click', target: 'Save' }], readout: 'cart.read' }],
        examples: [{ method: 'cart.read', args: [1] }],
      });
    },
  } as unknown as DeliveryInput;
  const build = () =>
    finalWalk({
      input,
      runs,
      verifier: { model: { capabilities: { vision: false } } } as ModelPair,
      spec: 'request',
      candidateId: 'n',
      revision: 'r',
      plan: { commands: [], noCommands: true, browser: true, replay: false, pages, publicMethods: ['cart.read'] },
    });
  for (let i = 0; i < 2; i++) {
    const walk = build();
    for (const page of pages) {
      const opening = { id: 'E1', kind: 'browser' as const, ok: true, label: 'page', log: 'visible' };
      const extra = await walk.extend!(page, opening, []);
      if (page.id === 'Q') expect(extra).toEqual([]);
      else expect(extra[0].readout).toEqual('cart.read');
    }
    expect(walk.examples!(pages[0])).toEqual(existing);
    expect(walk.examples!(pages[2])).toEqual([{ method: 'cart.read', args: [1] }]);
  }
  expect(requests).toHaveLength(2);
  expect(requests[0]).toContain('home.html');
  expect(requests[1]).toContain('editor.html');
});

it('carries an unresolved regression into evidence collection even after every item was judged met', async () => {
  const { observationTarget } = await import('../../server/integrationReview');
  const prior = {
    passed: false,
    id: 'earlier',
    workspaceRevision: 'current',
    wave: 1,
    requirementVersion: 2,
    checks: [{ met: true }],
    blockers: ['no observation of the direct click'],
    evidence: [{ kind: 'browser', ok: true, screenshot: 'x' }],
  } as unknown as import('../types/domain').CandidateReport;
  expect(observationTarget(prior, 'observe', 2, 2, 'current')).toBe(true);
  expect(observationTarget({ ...prior, blockers: [] }, 'observe', 2, 2, 'current')).toBe(false);
  expect(observationTarget({ ...prior, deferred: true }, 'observe', 2, 2, 'current')).toBe(false);
  const values = new Map<string, unknown>();
  const runs = {
    get: (_: string, k: string) => values.get(k),
    put: (_: string, k: string, v: unknown) => values.set(k, v),
  } as unknown as RunStore;
  const prompts: string[] = [];
  const input = {
    task: {
      runtime: { runId: 'r', requirementVersion: 2, requirement: { acceptance: [] } },
      delivery: { candidates: [prior] },
    },
    run: { budget: { timeLeft: () => 800000, exhausted: () => false } },
    inference: async (_s: string, _m: unknown, _r: string, _sys: string, prompt: string) => {
      prompts.push(prompt);
      return '{"flows":[]}';
    },
  } as unknown as DeliveryInput;
  const page = { kind: 'browser' as const, id: 'P1', entry: 'index.html' };
  const open = { kind: 'browser' as const, id: 'E0', label: 'page', ok: true, log: 'opening' };
  const walk = finalWalk({
    input,
    runs,
    verifier: { model: { capabilities: { vision: false } } } as ModelPair,
    spec: 'request',
    candidateId: 'next',
    revision: 'current',
    plan: { commands: [], noCommands: true, browser: true, replay: false, pages: [page] },
  });
  const observed = { flow: { goal: 'x', steps: [] }, evidence: { ...open, observation: { flowComplete: true } } };
  await walk.extend!(page, open, [observed, observed]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('no observation of the direct click');
  const advice={from:prior.id,action:'observe',instruction:'capture the badge after clearing the filter'};
  const checkAdvice=async (decision:typeof advice,revision='current')=>{
    values.set('project-rework/2',decision);
    const retry=finalWalk({
      input,runs,verifier:{model:{capabilities:{vision:false}}} as ModelPair,
      spec:'request',candidateId:'retry-'+prompts.length,revision,
      plan:{commands:[],noCommands:true,browser:true,replay:false,pages:[page]},
    });
    const before=prompts.length;
    await retry.extend!(page,open,[observed,observed]);
    expect(prompts).toHaveLength(before+1);
    return prompts[before];
  };
  expect(await checkAdvice(advice)).toContain(advice.instruction);
  expect(await checkAdvice({...advice,from:'unrelated'})).not.toContain(advice.instruction);
  expect(await checkAdvice({...advice,action:'repair'})).not.toContain(advice.instruction);
  expect(await checkAdvice(advice,'edited')).not.toContain(advice.instruction);
});

it('offers one bounded correction for a missed effect using what was actually seen, never for an error or a known change', async () => {
  const values = new Map<string, unknown>();
  let remaining = 900000;
  const runs = {
    get: (_: string, k: string) => values.get(k),
    put: (_: string, k: string, v: unknown) => values.set(k, v),
  } as unknown as RunStore;
  const prompts: string[] = [];
  const input = {
    task: {
      runtime: { runId: 'r', requirementVersion: 2, requirement: { acceptance: [] } },
      delivery: { candidates: [] },
    },
    run: { budget: { timeLeft: () => remaining, exhausted: () => false } },
    inference: async (
      _s: string,
      _m: unknown,
      _r: string,
      _sys: string,
      prompt: string,
      _image: unknown,
      _a: unknown,
      op: string,
    ) => {
      prompts.push(prompt);
      expect(structuralStep(op)).toBe(true);
      return JSON.stringify({
        flows: [
          { goal: 'inspect', steps: [{ act: 'click', target: '#panel', at: [0.35, 0.3] }] },
          { goal: 'no', steps: [{ act: 'script', value: 'invalid' }] },
        ],
      });
    },
  } as unknown as DeliveryInput;
  const page = { kind: 'browser' as const, id: 'P1', entry: 'index.html' };
  const open = { kind: 'browser' as const, id: 'E0', label: 'page', ok: true, log: 'opening' };
  const build = (candidateId: string) =>
    finalWalk({
      input,
      runs,
      verifier: { model: { capabilities: { vision: false } } } as ModelPair,
      spec: 'request',
      candidateId,
      revision: 'current',
      plan: { commands: [], noCommands: true, browser: true, replay: false, pages: [page] },
    });
  const move = (ok: boolean, change?: string) => ({
    flow: { goal: 'open panel', steps: [{ act: 'click' as const, target: '#panel' }] },
    evidence: {
      ...open,
      id: 'E1',
      ok,
      observation: { flowComplete: true },
      log: JSON.stringify({
        evalResult: {
          trace: [{ act: 'click', target: '#panel', hit: { role: 'canvas', xy: [123, 45] }, ok: true, change }],
          controls: [{ label: 'other' }],
        },
      }),
    },
  });
  expect(await build('unnecessary').revisit!(page, open, [move(true, 'selected'), move(false)])).toEqual([]);
  const advice = await build('once').revisit!(page, open, [move(true)]);
  expect(advice).toHaveLength(1);
  expect(prompts[0]).toContain('123,45');
  expect(prompts[0]).toContain('open panel');
  remaining = 4000;
  expect(await build('once').revisit!(page, open, [move(true)])).toEqual(advice);
  expect(await build('late').revisit!(page, open, [move(true)])).toEqual([]);
  expect(prompts).toHaveLength(1);
});

it('only starts a repair from concrete, intact failures in the prior authorized revision',async()=>{
  const {bindEvidence}=await import('../../server/evidence');
  const {decideChecks}=await import('../../server/proof');
  const {reworkFailure}=await import('../../server/integrationReview');
  const binding={workspaceRevision:'current',candidateId:'trial',verifiedAt:'now',requirementVersion:2};
  const check={kind:'command' as const,id:'K1',command:'node --test'};
  const criteria=[{id:'C1',text:'test',met:false,checks:[check]}];
  const make=(changes:Partial<Evidence>={})=>{
    const evidence=bindEvidence([{id:'E1',kind:'command',command:check.command,checkIds:['K1'],
      ok:false,log:'TypeError: missing field',label:'test',exitCode:1,...changes}],binding);
    const checks=criteria.map(c=>({...c,...binding,evidence:['E1'],checkResults:decideChecks(c,evidence,['E1'])}));
    return {...binding,id:binding.candidateId,wave:1,passed:false,failureCause:'implementation',evidence,checks} as unknown as import('../types/domain').CandidateReport;
  };
  const decision={action:'repair',from:'trial'};
  const failed=make();
  const select=(report=failed,action=decision)=>reworkFailure(report,action,2,2,'current',criteria);
  expect(select()?.map(v=>v.id)).toEqual(['E1']);
  expect(select(make({ok:true,exitCode:0}))).toBeUndefined();
  expect(select(make({blocked:true}))).toBeUndefined();
  expect(select(failed,{...decision,action:'observe'})).toBeUndefined();
  expect(select(failed,{...decision,from:'other'})).toBeUndefined();
  for(const change of [{wave:2},{passed:true},{workspaceRevision:'old'},{deferred:true},
    {requirementVersion:3},{verifiedAt:'other'},{checks:[]},{failureCause:'permission' as const}]){
    expect(select({...failed,...change})).toBeUndefined();
  }
  const corrupt=make();
  corrupt.evidence[0].log='different';
  expect(select(corrupt)).toBeUndefined();
});

it('binds replay observations to the exact entry and unchanged candidate and journals the chosen timing',()=>{
  const earlier={
    id:'old',wave:1,passed:false,workspaceRevision:'same',requirementVersion:1,checks:[{met:false}],
    evidence:[{kind:'browser',ok:true,screenshot:'p'}],
  };
  const input={task:{runtime:{runId:'run',requirementVersion:1,requirement:{acceptance:[]}},delivery:{candidates:[earlier]}}} as unknown as DeliveryInput;
  const focus={entry:'chart.html',index:0,ratio:.21};
  const decision={action:'observe',from:'old',replayFocus:[focus,{...focus,entry:'unrelated.html'}]};
  const saved=new Map<string,unknown>([['project-rework/2',decision]]);
  const runs={get:(_:string,k:string)=>saved.get(k),put:(_:string,k:string,v:unknown)=>saved.set(k,v)} as unknown as RunStore;
  const page={id:'R',kind:'replay' as const,entry:focus.entry};
  const build=(candidateId:string,revision='same')=>finalWalk({input,runs,candidateId,revision,spec:'view',
    verifier:{model:{capabilities:{vision:true}}} as ModelPair,
    plan:{commands:[],noCommands:true,browser:true,replay:true,pages:[page]},
  });
  const first=build('current').replay!(page);
  expect(first).toEqual({focus:[focus],pass:1});
  expect(build('changed','edited').replay!(page)).toEqual({focus:[],pass:0});
  saved.set('project-rework/2',{...decision,from:'unrelated'});
  expect(build('current').replay!(page)).toEqual(first);
  expect(build('newer').replay!(page).focus).toEqual([]);
});

it('shares a large interaction checklist across two independent planners within budget, with stable replay',async()=>{
  const page={id:'K1',kind:'browser' as const,entry:'room.html'};
  const acceptance=Array.from({length:9},(_,i)=>({id:'C'+i,text:'trace '+i,met:false,
    checks:[{...page,id:'K'+(i+1),entry:i===8?'other.html':page.entry}]}));
  const saved=new Map<string,unknown>();
  const runs={get:(_:string,k:string)=>saved.get(k),put:(_:string,k:string,v:unknown)=>saved.set(k,v)} as unknown as RunStore;
  const issued:string[][]=[];
  let active=0,peak=0,budget=500000;
  const input={
    task:{runtime:{runId:'q',requirementVersion:1,requirement:{acceptance}}},
    run:{budget:{timeLeft:()=>budget,exhausted:()=>false}},
    inference:async(_s:string,_m:unknown,_t:string,_sys:string,text:string,_i:unknown,_e:unknown,op:string)=>{
      expect(structuralStep(op)).toBe(true);
      const request=JSON.parse(text.split('\n').at(-1)!);
      const focus:string[]=request.focus??[];
      issued.push(focus);
      active++;
      peak=Math.max(peak,active);
      await Promise.resolve();
      active--;
      return JSON.stringify({flows:focus.slice(0,4).map(id=>({goal:id,steps:[{act:'click',target:id}]}))});
    },
  } as unknown as DeliveryInput;
  const build=(id:string,lanes:number)=>finalWalk({
    input,runs,candidateId:id,revision:'r',spec:'open room',
    verifier:{model:{id:'mm',modelId:'mm',providerId:'mm',capabilities:{vision:false},maxConcurrency:lanes}} as ModelPair,
    plan:{commands:[],noCommands:true,browser:true,replay:false,pages:[page]},
  });
  const opening:Evidence={id:'E9',kind:'browser',ok:true,label:'view',log:JSON.stringify({
    evalResult:{controls:[{role:'button'},{role:'button'}]}})};
  const first=await build('a',2).extend!(page,opening,[]);
  expect(issued).toHaveLength(2);
  expect(peak).toBe(2);
  expect(issued.flat().sort()).toEqual(acceptance.slice(0,8).map(a=>a.id));
  expect(first).toHaveLength(8);
  budget=1;
  expect(await build('a',2).extend!(page,opening,[])).toEqual(first);
  expect(issued).toHaveLength(2);
  budget=500000;
  await build('b',1).extend!(page,opening,[]);
  expect(issued).toHaveLength(3);
  budget=210000;
  await build('c',2).extend!(page,opening,[]);
  expect(issued).toHaveLength(4);
});
