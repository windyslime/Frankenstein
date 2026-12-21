// @vitest-environment node
import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { replayProbe, replayShots, publicReplay } from '../../server/replayChecks';
import { checkEvidence, bindEvidence } from '../../server/evidence';
import { decideChecks } from '../../server/proof';
import { collectEvidence } from '../../server/verification';
import { Snapshots } from '../../server/snapshots';
import { SecretVault } from '../../server/keychain';

it('recognizes an explicit export lifecycle without guessing from a request for an ordinary animation', () => {
  expect(publicReplay('制作完整演示网页，支持播放、导出 SVG。')).toBe(false);
  expect(publicReplay('提供 window.videoExport.begin(id,options) 及 window.videoExport.frame(i)')).toBe(true);
  expect(publicReplay('window.videoExport.runs')).toBe(false);
});
it('chooses safe samples from the declared playlist and rejects an explicitly malformed one', async () => {
  const run = async (api: unknown, i = 0) =>
    new Function('window', 'return (async()=>{' + replayProbe(0.5, i) + '})()')({ videoExport: api });
  const history: number[] = [];
  const api = {
    runs: ['setup', 'space " day'],
    begin: (id: string) => ({ frames: id === 'space " day' ? 20 : 12 }),
    frame: (n: number) => history.push(n),
  };
  expect(await run(api, 1)).toMatchObject({ frame: 10, frames: 20, run: 'space " day' });
  expect(history).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(await run({ ...api, runs: undefined })).toMatchObject({ frame: 6, frames: 12 });
  await expect(run({ ...api, runs: [] })).rejects.toThrow();
  await expect(run({ ...api, runs: ['x', 'x'] })).rejects.toThrow();
  await expect(run({ ...api, frame: (i: number) => i !== 2 })).rejects.toThrow();
  await expect(run({ ...api, runs: ['one'] }, 2)).rejects.toThrow();
  expect(() => replayProbe(NaN, 0)).toThrow();
  expect(() => replayProbe(0, 2.4)).toThrow();
  expect(replayShots(['setup', 'ride', 'final']).map((s) => s.index)).toEqual([0, 0, 0, 1, 2]);
  expect(
    replayShots(
      Array(500)
        .fill('x')
        .map((v, i) => v + i),
    ).length,
  ).toBeLessThanOrEqual(8);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'verifies declared local segments including a later broken run instead of assuming a fixed run name',
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-multi-frame-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-multi-shot-'));
    const pool = new Snapshots(root);
    try {
      const dir = pool.fork();
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        '<!doctype html><body style="background:linear-gradient(#abcdff,#444)"><script>let last=-1;window.videoExport={runs:["one","two"],begin(id){if(id==="two")throw Error("bad segment");if(id!=="one")throw Error("wrong name");return {frames:12}},frame(i){if(i!==last+1)throw Error("skipped");last=i;document.body.textContent=i}}</script>',
      );
      const ctx = {
        workspacePath: root,
        mode: 'frankenstein' as const,
        roleTitle: 'QA',
        modelName: 'test',
        activeTier: 'turbo' as const,
        rules: [],
        taskApprovedResources: new Set<string>(),
        touchedFiles: new Set<string>(),
        vault: new SecretVault(out),
        signal: new AbortController().signal,
        requestPermission: async () => false,
      };
      const page = { kind: 'replay' as const, id: 'K1', entry: 'index.html' };
      const plan = {
        commands: [],
        noCommands: true,
        browser: true,
        replay: true,
        pages: [page],
        obligations: [{ criterion: 'C1', check: page }],
      };
      const evidence = await collectEvidence(pool, dir, undefined, pool.diff(dir), plan, ctx, out, async () => {});
      const shots = evidence.filter((e) => e.kind === 'browser');
      expect(shots.map((e) => e.ok)).toEqual([true, true, true, true, false]);
      expect(shots.at(-1)?.log).toContain('bad segment');
      const bound = { candidateId: 'a', workspaceRevision: '1', requirementVersion: 2, verifiedAt: 't' };
      expect(checkEvidence(bindEvidence(evidence, bound), bound)).toBe(true);
      const checks = decideChecks(
        { id: 'C1', text: 'replay', met: false, checks: [page] },
        evidence,
        evidence.map((e) => e.id),
      );
      expect(checks[0].status).toBe('failed');
    } finally {
      pool.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  },
  60000,
);

it('reserves the export protocol for the ordered verifier instead of planning arbitrary method probes', async () => {
  const { publicMethods } = await import('../../server/publicSurface');
  const target = [
    'window.videoExport.runs, window.videoExport.begin(id,options), window.videoExport.frame(n), window.videoExport.end() and window.studio.state()',
  ];
  expect(publicMethods(target, true)).toEqual(['studio.state']);
  expect(publicMethods(['window.player.frame(i)'], true)).toEqual(['player.frame']);
  expect(publicMethods(target)).toContain('videoExport.begin');
});

it('walks the entire export in order, returns capture points and checks cleanup', async () => {
  const { replaySession } = await import('../../server/replayChecks');
  const run = async (api: Record<string, unknown>, ratios = [0, 0.5, 0.95]) => {
    const generator = new Function('window', 'return ' + replaySession(ratios, 0, true))({ videoExport: api });
    const shots = [];
    for (;;) {
      const r = await generator.next();
      if (r.done) return { done: r.value, shots };
      shots.push(r.value);
    }
  };
  const ticks: number[] = [];
  const api = {
    runs: ['a'],
    begin: () => ({ frames: 42 }),
    frame: (i: number) => {
      ticks.push(i);
    },
    end: () => ticks.push(-1),
  };
  const result = await run(api);
  expect(result.shots.map((r) => r.frame)).toEqual([0, 21, 39]);
  expect(ticks).toEqual([...Array.from({ length: 42 }, (_, i) => i), -1]);
  expect(result.done).toMatchObject({ frames: 42, steps: 42, ended: true });
  expect((await run({ ...api, begin: () => ({ frames: 1 }) })).shots.map((r) => r.frame)).toEqual([0, 0, 0]);
  await expect(run({ ...api, end: undefined })).rejects.toThrow();
  await expect(run({ ...api, end: () => false })).rejects.toThrow();
  await expect(run({ ...api, frame: (i: number) => i !== 41 })).rejects.toThrow();
  for (const v of [[], [NaN], [2], [0.4, 0.3], [0, 0], [-1]]) expect(() => replaySession(v, 0, true)).toThrow();
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'captures a segment on one real page, observes distinct pixels, and rejects a failed last frame or cleanup',
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-segment-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-segment-results-'));
    const pool = new Snapshots(root);
    try {
      const dir = pool.fork();
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        String.raw`<body style="background:linear-gradient(#caf,#345)">
      <script>
        const runs=['opening','late','cleanup'];
        let current='',last=-1;
        window.videoExport={runs,
          begin(id){if(current)throw Error('repeated begin');current=id;return {frames:41}},
          frame(i){if(i!==last+1)throw Error('out of order');last=i;
            document.body.style.background='linear-gradient(#caf,hsl('+i*7+'deg,90%,44%))';
            document.body.textContent=current+' '+i;
            if(i===40 && current==='late')throw Error('last frame defect')},
          end(){if(last!==40)throw Error('missed tail');if(current==='cleanup')throw Error('end defect')}
        }
      </script>`,
      );
      const ctx = {
        workspacePath: root,
        mode: 'frankenstein' as const,
        roleTitle: 'QA',
        modelName: 'test',
        activeTier: 'turbo' as const,
        rules: [],
        taskApprovedResources: new Set<string>(),
        touchedFiles: new Set<string>(),
        vault: new SecretVault(out),
        signal: new AbortController().signal,
        requestPermission: async () => false,
      };
      const page = { kind: 'replay' as const, id: 'K8', entry: 'index.html' };
      const plan = {
        commands: [],
        noCommands: true,
        browser: true,
        replay: true,
        pages: [page],
        obligations: [{ criterion: 'C1', check: page }],
      };
      const receipts = await collectEvidence(pool, dir, undefined, pool.diff(dir), plan, ctx, out, async () => {});
      const frames = receipts.filter((e) => e.replay);
      expect(frames.map((e) => e.ok)).toEqual([true, true, true, false, false]);
      expect(frames.slice(0, 3).map((e) => e.observation?.frame)).toEqual([0, 20, 38]);
      expect(new Set(frames.slice(0, 3).map((e) => fs.readFileSync(e.screenshot!).toString('base64'))).size).toBe(
        3,
      );
      expect(frames[3].log).toContain('last frame defect');
      expect(frames[4].log).toContain('end defect');
    } finally {
      pool.close();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  },
  65000,
);

it('passes the requested sampling rate to the page and binds that input to each frame and the tail', async () => {
  const {replaySession}=await import('../../server/replayChecks');
  for(const fps of [undefined, 1, 12, 23.976, 48]) {
    const requestedFps=fps??3;
    const frames=Math.ceil(requestedFps*2);
    const rates:number[]=[];
    const api={
      runs:['chart'],
      begin(_id:string,opts:{fps:number}){rates.push(opts.fps);return {frames};},
      frame(){return true;}, end(){return true;},
    };
    const iterator=new Function('window','return '+replaySession([0,0.5],0,true,fps))({videoExport:api});
    expect((await iterator.next()).value).toMatchObject({requestedFps,frame:0,frames});
    expect((await iterator.next()).value).toMatchObject({requestedFps,frame:Math.floor(frames/2)});
    const tail=await iterator.next();
    expect(tail.done).toBe(true);
    expect(tail.value).toMatchObject({requestedFps,steps:frames,ended:true});
    expect(rates).toEqual([requestedFps]);
  }
  for(const rate of [0, -1, NaN, Infinity, '24', null, {toString:()=> '2'}])
    expect(()=>replaySession([0],0,true,rate as number)).toThrow();
});

it('never merges distinct playback rates or reuses screenshots from a different input rate', async () => {
  const {samePageTarget}=await import('../../server/proof');
  const low={id:'A',kind:'replay' as const,entry:'show.html',fps:12};
  const high={...low,id:'B',fps:48};
  expect(samePageTarget(low,high)).toBe(false);
  expect(samePageTarget(high,{...high,id:'C'})).toBe(true);
  const decide=(requestedFps?:number)=>{
    const records=[undefined,0,0.5,0.95].map((ratio,i)=>({
      id:'E'+i,ok:true,kind:'browser' as const,entry:'show.html',page:high,checkIds:['B'],
      log:'ok',label:'replay',screenshot:'x.png',replay:!!i,frameRatio:ratio,
      observation:ratio===undefined?{}:{frame:Math.floor(96*ratio),frames:96,requestedFps},
    }));
    const ac={id:'C1',text:'Render',met:false,checks:[high]};
    return decideChecks(ac,records,records.map(e=>e.id))[0].status;
  };
  expect(decide(48)).toBe('passed');
  expect(decide(12)).not.toBe('passed');
  expect(decide()).not.toBe('passed');
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'runs two distinct schedules on an isolated time-series view and rejects missing coverage',
  async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-schedules-'));
    const out=fs.mkdtempSync(path.join(os.tmpdir(),'frank-schedule-results-'));
    const pool=new Snapshots(root);
    try {
      const dir=pool.fork();
      fs.writeFileSync(path.join(dir,'trend.html'), `<body style="background:linear-gradient(#256,#eef)">
        <script>
          let next=0, n=0;
          window.videoExport={
            runs:['trend'],
            begin(id,{fps}) {
              if(id!=='trend'||![2,17.5].includes(fps)) throw Error('unexpected rate');
              n=fps*2; return {frames:n};
            },
            frame(i) { if(i!==next++) throw Error('order');document.body.textContent='sample '+i+' of '+n },
            end(){if(next!==n) throw Error('not walked')}
          }
        </script>`);
      const pages=[2,17.5,2].map((fps,i)=>({id:'K'+i,kind:'replay' as const,entry:'trend.html',fps}));
      const criteria=pages.map((page,i)=>({id:'C'+i,text:'trend '+i,met:false,checks:[page]}));
      const {compileVerification}=await import('../../server/verificationPlan');
      const spec={schemaVersion:2,acceptance:criteria,
        constraints:{browser:'permitted',commands:'forbidden',network:'forbidden'}};
      const plan=compileVerification(spec as Parameters<typeof compileVerification>[0]);
      expect(plan.pages).toHaveLength(2);
      const evidence=await collectEvidence(pool,dir,undefined,pool.diff(dir),{...plan,requireReplayEnd:true},{
        workspacePath:root,mode:'frankenstein',roleTitle:'QA',modelName:'test',activeTier:'turbo',rules:[],
        taskApprovedResources:new Set<string>(),touchedFiles:new Set<string>(),vault:new SecretVault(out),
        signal:new AbortController().signal,requestPermission:async()=>false,
      },out,async()=>{});
      const shots=evidence.filter(e=>e.replay);
      expect(shots.map(e=>e.observation?.requestedFps)).toEqual([2,2,2,17.5,17.5,17.5]);
      expect(shots.map(e=>e.observation?.frames)).toEqual([4,4,4,35,35,35]);
      for(const c of criteria) {
        expect(decideChecks(c,evidence,evidence.map(e=>e.id))[0].status).toBe('passed');
      }
      const first=evidence.filter(e=>e.page?.fps===2);
      expect(decideChecks(criteria[1],first,first.map(e=>e.id))[0].status).not.toBe('passed');
    } finally {
      pool.close();
      fs.rmSync(root,{recursive:true,force:true});
      fs.rmSync(out,{recursive:true,force:true});
    }
  },
  65000,
);

it('keeps required replay anchors and spends additional samples on distinct intervals and observed gaps',async()=>{
  const {reviewShots,readReplayFocus}=await import('../../server/replayChecks');
  const initial=reviewShots(['first']);
  const focused=readReplayFocus([
    {entry:'app.html',index:0,ratio:.22},{entry:'app.html',index:0,ratio:.22},
    {entry:'app.html',index:0,ratio:.89},{entry:'app.html',index:1,ratio:.1},
    {entry:'app.html',index:4,ratio:.67},{entry:'app.html',index:0,ratio:1},
    {entry:'app.html',index:0,ratio:NaN},{entry:'app.html',index:0,ratio:'0.5'},
    {entry:'app.html',index:-1,ratio:.7},{entry:'other.html',index:0,ratio:.45},
    {entry:'app.html',index:0,ratio:.02,script:'no'},null,
  ],['app.html']);
  expect(focused).toHaveLength(4);
  expect(initial.map(s=>s.ratio)).toEqual(expect.arrayContaining([0,.5,.95]));
  expect(initial.length).toBeGreaterThanOrEqual(6);
  const ordered=initial.map(s=>s.ratio);
  expect(Math.max(...ordered.slice(1).map((x,i)=>x-ordered[i]))).toBeLessThan(.25);
  const retry=reviewShots(['first','second'],focused,1);
  expect(retry.filter(s=>s.index===0).map(s=>s.ratio)).toEqual(expect.arrayContaining([0,.22,.5,.89,.95]));
  expect(retry.filter(s=>s.index===1).map(s=>s.ratio)).toEqual(expect.arrayContaining([.1,.5]));
  expect(retry.some(s=>s.index===4)).toBe(false);
  expect(reviewShots(undefined,[],1).some(s=>!ordered.includes(s.ratio))).toBe(true);
  expect(readReplayFocus({ratio:.4},[])).toEqual([]);
  const many=Array.from({length:200},(_,i)=>String(i));
  const sample=reviewShots(many,Array.from({length:80},(_,i)=>({entry:'a',ratio:i/80,index:0})));
  expect(sample.length).toBeLessThanOrEqual(16);
  expect(sample).toEqual(expect.arrayContaining(replayShots(many)));
  for(const index of new Set(sample.map(s=>s.index))) {
    const ratios=sample.filter(s=>s.index===index).map(s=>s.ratio);
    expect(ratios.length).toBeLessThanOrEqual(8);
    expect(ratios).toEqual([...new Set(ratios)].sort((x,y)=>x-y));
  }
});

it('does not let a later segment stand in for a missing primary observation',()=>{
  const page={kind:'replay' as const,id:'R',entry:'app.html'};
  const rows=[undefined,0,.5,.95].map((frameRatio,i)=>({
    id:'E'+i,page,entry:page.entry,kind:'browser' as const,checkIds:['R'],ok:true,label:'view',log:'',screenshot:'test',
    replay:frameRatio!==undefined, frameRatio,observation:{segmentIndex:i===2?1:0,frame:(frameRatio??0)*100,frames:100},
  }));
  const rule={id:'A',text:'review',met:false,checks:[page]};
  expect(decideChecks(rule,rows,rows.map(x=>x.id))[0].status).toBe('unverified');
  rows[2].observation.segmentIndex=0;
  expect(decideChecks(rule,rows,rows.map(x=>x.id))[0].status).toBe('passed');
});

it('gives high-rate sequential exports more time only within the bounded replay host',async()=>{
  const {inspectionTimeout}=await import('../../server/headlessInspect');
  const replayCapture={index:0,ratios:[.5],fps:60};
  expect(inspectionTimeout({})).toBe(40000);
  expect(inspectionTimeout({timeoutMs:500000})).toBe(60000);
  expect(inspectionTimeout({replayCapture:{index:0,ratios:[.5]}})).toBe(60000);
  expect(inspectionTimeout({replayCapture})).toBeGreaterThan(100000);
  expect(inspectionTimeout({replayCapture,timeoutMs:15000})).toBe(15000);
  expect(inspectionTimeout({replayCapture:{...replayCapture,fps:Number.MAX_VALUE}})).toBeLessThanOrEqual(300000);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('records supplemental time points on the same ordered pass and retains every baseline anchor',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-check-times-'));
  const out=fs.mkdtempSync(path.join(os.tmpdir(),'frank-clock-results-'));
  const pool=new Snapshots(root);
  try{
    const dir=pool.fork();
    fs.writeFileSync(path.join(dir,'data.html'),`<body style="background:linear-gradient(#9de,#128)">
      <script>let next=0;
        window.videoExport={runs:['data'],begin(){return {frames:100}},
          frame(i){if(next++!==i)throw Error('not sequential');document.body.textContent='reading '+i},
          end(){if(next!==100)throw Error('stopped early')}};
      </script>`);
    const page={id:'R',entry:'data.html',kind:'replay' as const,fps:25};
    const walk=Object.assign(async()=>[],{replay:()=>({pass:1,focus:[{entry:page.entry,index:0,ratio:.64}]})});
    const evidence=await collectEvidence(pool,dir,undefined,pool.diff(dir),{
      commands:[],browser:true,noCommands:true,pages:[page],requireReplayEnd:true,replay:true,
      obligations:[{criterion:'C',check:page}],
    },{
      workspacePath:root,mode:'frankenstein',roleTitle:'QA',modelName:'test',activeTier:'turbo',rules:[],
      taskApprovedResources:new Set<string>(),touchedFiles:new Set<string>(),vault:new SecretVault(out),
      signal:new AbortController().signal,requestPermission:async()=>false,
    },out,async()=>{},undefined,undefined,walk);
    const captures=evidence.filter(e=>e.replay);
    expect(captures.map(e=>e.observation?.frame)).toEqual(expect.arrayContaining([0,50,64,95]));
    expect(captures.every(e=>e.ok&&e.observation?.segmentIndex===0&&e.observation.requestedFps===25&&
      JSON.parse(e.log).playback.steps===100&&JSON.parse(e.log).playback.ended)).toBe(true);
    expect(decideChecks({id:'C',text:'query',checks:[page],met:false},evidence,evidence.map(e=>e.id))[0].status).toBe('passed');
  }finally{
    pool.close();
    fs.rmSync(root,{recursive:true,force:true});
    fs.rmSync(out,{recursive:true,force:true});
  }
},30000);
