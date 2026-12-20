// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,beforeEach,expect,it } from 'vitest';
import { atPointer, boxRelation, parseProbes, runProbe, type Probe } from '../../server/probes';
import { SecretVault } from '../../server/keychain';
import { Snapshots } from '../../server/snapshots';
import { collectEvidence } from '../../server/verification';
import { supportsCheck, assess, rankReports } from '../../server/delivery';
import type { ToolExecutionContext } from '../../server/tools';

import type { CheckSpec, ProbeSpec } from '../types/verification';
import type { Evidence, AcceptanceCheck } from '../types/domain';

const criterion = (text:string, ...specs: CheckSpec[]): AcceptanceCheck => ({
  id:'C1',text,met:false,checks:specs.map((k,i)=>({...k,id:'K'+(i+1)})),
});
const cmd = (command:string): CheckSpec => ({kind:'command',command});
const probeCheck = (probe:ProbeSpec): CheckSpec => ({kind:'assertion',probe});
const boxes: Evidence['observation'] = {
  left:{min:[0,2,0],max:[1,3,1]}, right:{min:[0,0,0],max:[1,1,1]},
};
const sample = (probe:ProbeSpec, observation:Evidence['observation']={}, id='E1'): Evidence => ({
  id,kind:'assertion',criterion:'C1',validator:probe.kind,probe,observation,
  label:'display',log:'translated log',checkIds:['K1'],ok:true,
});

let root:string, ctx:ToolExecutionContext;
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-probe-test-'));
  ctx={workspacePath:root,roleTitle:'验证',modelName:'本地',vault:new SecretVault(root),
    requestPermission:async()=>false,mode:'frankenstein',rules:[],
    touchedFiles:new Set(),taskApprovedResources:new Set(),activeTier:'turbo',signal:new AbortController().signal};
});
afterEach(()=>fs.rmSync(root,{recursive:true,force:true}));

it('validates literal targets and JSON pointers and compares real world-space extents',async()=>{
  expect(atPointer({'x/y':{'~':false}},'/x~1y/~0')).toBe(false);
  expect(()=>atPointer({},'/__proto__')).toThrow();
  const a={min:[0,1,0],max:[1,3,1]},b={min:[0,0,0],max:[1,1,1]};
  expect(boxRelation(a,b,'above')).toBe(true);
  expect(boxRelation(a,b,'separated')).toBe(true);
  expect(boxRelation(a,b,'contains')).toBe(false);
  expect(()=>boxRelation({min:[0,1,0],max:[0,0,0]},a,'contains')).toThrow();
  fs.writeFileSync(path.join(root,'scene.json'),JSON.stringify({a,b,objects:2}));
  const data={criterion:'C1',file:'scene.json',kind:'data',pointer:'/objects',expected:2};
  for (const invalid of [{file:'../other.json'},{file:'.env.json'},{criterion:'C2'},{script:'foo'},{expected:{}}])
    expect(()=>parseProbes([{...data,...invalid}],root,['C1'])).toThrow();
  const probes=parseProbes([data,{kind:'spatial',file:'scene.json',criterion:'C1',left:'/a',right:'/b',relation:'above'}],root,['C1']);
  for (const probe of probes) expect((await runProbe(probe,ctx,root,[],true)).ok).toBe(true);
  const assertion={...await runProbe(probes[0],ctx,root,[],true),id:'E1'};
  expect(supportsCheck({id:'C1',text:'objects',met:false},[assertion],['E1'])).toBe(true);
  expect(supportsCheck({id:'C2',text:'other',met:false},[assertion],['E1'])).toBe(false);
});

it.each([124, 126, 127, 130, -1, 1])('classifies exit %i consistently across commands, timing and API checks', async exitCode => {
  fs.writeFileSync(path.join(root, 'handler.mjs'), 'export const handle = () => new Response()');
  const pool = new Snapshots(root);
  const probe = { file: 'handler.mjs', criterion: 'C1' };
  const isolatedCommand = async (command: string) => ({
    command, exitCode, durationMs: 10, lines: ['translated diagnostic, HTTP 500, 权限、网络、预算'],
  });
  try {
    const records = await collectEvidence(pool, pool.fork(), undefined, [], {
      commands: [], noCommands: false, browser: false, replay: false,
      probes: [
        { ...probe, kind: 'performance', command: 'node --check handler.mjs', maxMs: 100 },
        { ...probe, kind: 'api', method: 'GET', url: '/health', status: 200 },
      ],
    }, { ...ctx, isolatedCommand }, root, async () => {});
    const cause = exitCode === 1 ? undefined : exitCode === 126 ? 'permission' : 'environment';
    expect(records.map(e => [e.kind, e.ok, !!e.blocked, e.blockedBy])).toEqual(
      ['command', 'assertion', 'assertion'].map(kind => [kind, false, !!cause, cause]));
  } finally { pool.close(); }
});

it.runIf(process.platform==='darwin')('exercises the offline Request handler and command time threshold in disposable forks',async()=>{
  fs.writeFileSync(path.join(root,'handler.mjs'),'export async function handle(req){return Response.json({path:new URL(req.url).pathname},{status:202})}');
  const pool=new Snapshots(root);
  const api:Probe={kind:'api',file:'handler.mjs',criterion:'C1',url:'/order',method:'GET',status:202,pointer:'/path',expected:'/order'};
  const speed:Probe={kind:'performance',criterion:'C2',file:'handler.mjs',command:'node --check handler.mjs',maxMs:5000};
  try {
    const data=await collectEvidence(pool,pool.fork(),undefined,[],{commands:[],noCommands:false,
      browser:false,replay:false,probes:[api,speed,{...api,status:403}]},ctx,root,async()=>{});
    expect(data.map(e=>e.ok),JSON.stringify(data)).toEqual([true,true,true,false]);
    const result=JSON.parse(data.find(e=>e.validator==='api')!.log);
    expect(result).toMatchObject({url:'/order',status:202,actual:'/order'});
    expect(result.actualMs).toBeGreaterThanOrEqual(0);
    const statusOnly=parseProbes([{kind:'api',file:'handler.mjs',url:'/item',method:'PUT',status:202,criterion:'C1'}],root,['C1']);
    const direct=await runProbe(statusOnly[0],{...ctx,workspacePath:pool.fork()},root,[],false);
    expect(direct.ok,direct.log).toBe(true);
    expect((await runProbe(api,ctx,root,[],true)).blocked).toBe(true);
    expect(fs.readdirSync(root)).toEqual(['handler.mjs']);
  } finally {pool.close();}
});

it.runIf(process.platform === 'darwin')('runs only the confirmed handler when command consent is limited to local API verification', async () => {
  fs.writeFileSync(path.join(root, 'handler.mjs'), 'export const handle = () => new Response()');
  const pool = new Snapshots(root);
  const probe = {kind:'api', file:'handler.mjs', method:'GET', url:'/stock', status:200} as const;
  const approved = {...probe, criterion:'C1'};
  try {
    const records = await collectEvidence(pool, pool.fork(), undefined, [], {
      apiOnly:true, noCommands:true, browser:false, replay:false,
      commands:['node --check handler.mjs'],
      obligations:[{criterion:'C1', check:{id:'K1', kind:'assertion', probe}}],
      probes:[approved, {...approved, url:'/other'}, {...approved, criterion:'C2'}],
    }, ctx, root, async () => {});
    expect(records.map(e => [e.kind, e.ok, e.blockedBy])).toEqual([
      ['assertion', true, undefined],
      ['assertion', false, 'permission'],
      ['assertion', false, 'permission'],
    ]);
    expect(records[0].checkIds).toEqual(['K1']);
  } finally { pool.close(); }
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('captures real narrow and wide Electron layouts, replays a UI edit and detects occlusion',async()=>{
  fs.writeFileSync(path.join(root,'index.html'),'<style>body{background:#e4f1ee}button{background:#487;color:white}</style>'+
    '<button id="add">Add</button><div id="notice">Ready</div><script>document.querySelector("#add").onclick=()=>document.querySelector("#notice").textContent="Saved"</script>');
  const base:Probe={kind:'desktop',criterion:'C1',file:'index.html',width:360,height:640,click:'#add',target:'#notice',text:'Saved',separateFrom:'#add'};
  const probes=parseProbes([base,{...base,kind:'interaction',width:1280},{...base,kind:'viewport',separateFrom:'#notice'}],root,['C1']);
  const results=[];
  for (const probe of probes) results.push(await runProbe(probe,ctx,root,[],true));
  expect(results.map(r=>r.ok),JSON.stringify(results)).toEqual([true,true,false]);
  expect(results.every(r=>!!r.screenshot && fs.statSync(r.screenshot).size>200)).toBe(true);
},90000);

it('requires historical failures before repairs, visual evidence for layout judgments and measured dimensions before cost',()=>{
  const answer=JSON.stringify({passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:['E1']}],
    quality:{stability:92,usability:999}});
  const visual=assess([criterion('截图布局无重叠',{kind:'browser',entry:'index.html',visualReview:true})],answer,
    [{id:'E1',label:'截图',kind:'browser',ok:true,log:'',screenshot:'local.png'}],false);
  expect(visual.passed).toBe(false);
  expect(visual.quality).toEqual({stability:92});
  const sequence=assess([criterion('根据报错修正',{kind:'history',repair:true})],answer,
    [{id:'E1',label:'初版',kind:'history',ok:true,log:'ok'}]);
  expect(sequence.passed).toBe(false);
  const report={...visual,id:'a',wave:1,evidence:[],costCny:1,passed:true};
  expect(rankReports(report,{...report,id:'b',costCny:0.1,quality:{stability:72}})).toBeLessThan(0);
  expect(rankReports(report,{...report,id:'b',costCny:0.1})).toBeGreaterThan(0);
});

it('checks cited commands by operation, combines multiple obligations, and rejects partial static context',async()=>{
  const {reviewProjection}=await import('../../server/context');
  const check=(text:string,expected:string[],labels:string[])=>{
    const actual=labels.map((command,i)=>({kind:'command' as const,id:'E'+i,command,
      label:'display',ok:true,log:'',exitCode:0,checkIds:['K'+(i+1)]}));
    return supportsCheck(criterion(text,...expected.map(cmd)),actual,actual.map(e=>e.id));
  };
  for (const [text,required] of [['单元测试通过','pnpm test'],['类型检查通过','pnpm exec tsc --noEmit'],
    ['编译通过','pnpm build'],['运行 pnpm test','pnpm test']])
    expect(check(text,[required],['node --check app.test.js','echo tsc','node typecheck.js'])).toBe(false);
  const both=['pnpm test','pnpm exec tsc --noEmit'];
  expect(check('单元测试与类型检查全部通过',both,['pnpm test'])).toBe(false);
  expect(check('单元测试与类型检查全部通过',both,both)).toBe(true);
  expect(check('运行命令 pnpm test',['pnpm test'],['npm test'])).toBe(false);
  const criteria=[{id:'C1',text:'说明用途',met:false}];
  const e={kind:'document' as const,id:'D',label:'readme',log:'段'.repeat(10000),ok:true};
  const projection=reviewProjection([e],criteria,4096);
  expect(projection.evidence[0].truncated).toBe(true);
  expect(supportsCheck(criteria[0],projection.evidence,['D'])).toBe(false);
  expect(supportsCheck({...criteria[0],requires:'browser',text:'截图显示红色按钮'},[
    {kind:'assertion',criterion:'C1',validator:'viewport',screenshot:'view.png',label:'可见',id:'A',ok:true,log:''}
  ],['A'],false)).toBe(false);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('rejects hidden and covered controls, misleading substrings, and a reset instead of accumulation',async()=>{
  const probe:Probe={kind:'interaction',criterion:'C1',file:'index.html',target:'#v',click:'#b',width:360,height:640,
    text:'合计 23',beforeText:'合计 0',repeatText:'合计 46',separateFrom:'#b'};
  for (const [style,update] of [['opacity:0','count+=23'],['position:absolute;z-index:-1','count+=23'],['','count+=230'],['','count=23'],['','count+=23']]) {
    fs.writeFileSync(path.join(root,'index.html'),'<meta charset="UTF-8"><style>body{background:#eef3ff;min-height:300px}</style>'+
      '<button style="'+style+'" id="b">累计</button><p id="v">合计 0</p><script>let count=0;'+
      'document.querySelector("#b").onclick=()=>{'+update+';document.querySelector("#v").textContent="合计 "+count}</script>');
    const result=await runProbe(probe,ctx,root,[],true);
    expect(result.ok,style+update+result.log).toBe(!style && update==='count+=23');
  }
},90000);

it('requires bound measurements for interactive and quantitative requirements',async()=>{
  const {bindEvidence}=await import('../../server/evidence');
  const screenshot=path.join(root,'frame.png');
  fs.writeFileSync(screenshot,Buffer.from('local-bound-artifact'));
  const binding={candidateId:'candidate',requirementVersion:1,workspaceRevision:'rev',verifiedAt:'2026-12-19'};
  const cases:[string,ProbeSpec, Evidence['observation']][]=[
    ['点击按钮后显示弹窗',{kind:'interaction',file:'index.html',target:'dialog',click:'button',text:'OK',
      width:360,height:640},{visible:true,changed:true,match:true,viewport:{width:360,height:640}}],
    ['GET /items 返回 200',{kind:'api',file:'api.js',url:'/items',method:'GET',status:200},{status:200}],
    ['处理耗时不超过 200 毫秒',{kind:'performance',file:'job.js',command:'node job.js',maxMs:200},{actualMs:120}],
    ['两个包围盒不重叠',{kind:'spatial',file:'boxes.json',left:'/a',right:'/b',relation:'separated'},boxes],
  ];
  const evidence=bindEvidence([
    {id:'E1',kind:'browser',label:'首页',ok:true,log:'',screenshot},
    {id:'E2',kind:'assertion',criterion:'C1',validator:'viewport',label:'小屏',ok:true,log:'',screenshot},
    ...cases.map(([,probe,observation],i)=>({...sample(probe,observation,'E'+(i+3)),screenshot:i?undefined:screenshot})),
  ],binding);
  for (const [i,[text,probe]] of cases.entries()) {
    const check=criterion(text,probeCheck(probe));
    const id='E'+(i+3);
    expect(supportsCheck(check,evidence,evidence.map(e=>e.id).filter(ref=>ref!==id),true)).toBe(false);
    expect(supportsCheck(check,evidence,[id],true)).toBe(true);
    expect(supportsCheck({...check,id:'C2'},evidence,[id],true)).toBe(false);
  }
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('applies approved checks once, records actual evidence, and respects a browser restriction',async()=>{
  const pool=new Snapshots(root);
  try {
    const dir=pool.fork();
    fs.writeFileSync(path.join(dir,'settings.json'),'{"ready":true}');
    fs.writeFileSync(path.join(dir,'index.html'),'<style>body{background:#caf}</style><h1>Approved page check</h1>');
    const recipes=(['json','page'] as const).map(kind=>({
      id:kind,kind,file:kind==='json'?'settings.json':'index.html',version:2,state:'active' as const,
      permission:'isolated-read' as const,created:'2026',tests:[],evidence:[],reviewedAt:'2026',
    }));
    for (const noBrowser of [true,false]) {
      const used:string[]=[];
      const records=await collectEvidence(pool,dir,undefined,pool.diff(dir),{commands:[],noCommands:true,
        parseJson:['settings.json'],recipes,browser:false,noBrowser,replay:false},ctx,root,async()=>{},undefined,r=>used.push(r));
      const bound=records.filter(e=>e.recipe);
      expect(bound.every(e=>e.ok),JSON.stringify(bound)).toBe(true);
      expect(bound.filter(e=>e.label==='settings.json JSON')).toHaveLength(1);
      expect(used).toEqual(noBrowser?['json settings.json v2']:['json settings.json v2','page index.html v2']);
      expect(bound.map(e=>e.recipe)).toEqual(used);
      expect(records.some(e=>e.screenshot)).toBe(!noBrowser);
    }
  } finally {pool.close();}
},60000);

it('binds real validator parameters, command targets and file paths before qualifying a delivery',async()=>{
  const {bindEvidence,qualifies}=await import('../../server/evidence');
  const {reviewProjection}=await import('../../server/context');
  const canShip=(text:string,spec:CheckSpec,record:Evidence)=>{
    const binding={candidateId:'bound',requirementVersion:1,workspaceRevision:'v',verifiedAt:'t'};
    const criteria=[criterion(text,spec)];
    const evidence=bindEvidence([record],binding);
    const visible=reviewProjection(evidence,criteria,8192);
    const verdict=assess(criteria,JSON.stringify({passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:['E1']}]}),visible.evidence);
    return qualifies({...verdict,...binding,id:binding.candidateId,wave:1,evidence,
      checks:verdict.checks.map(c=>({...c,...binding}))},criteria,1);
  };
  const api={kind:'api',file:'handler.js',url:'/items',method:'GET',status:200} as const;
  const title='GET /items 返回 200';
  expect(canShip(title,probeCheck(api),sample({...api,url:'/ping'},{status:404}))).toBe(false);
  expect(canShip(title,probeCheck(api),sample({...api,method:'POST'},{status:200}))).toBe(false);
  expect(canShip(title,probeCheck(api),sample(api,{status:403}))).toBe(false);
  expect(canShip(title,probeCheck(api),sample(api,{status:200}))).toBe(true);
  const perf={kind:'performance',command:'node proc.js',file:'proc.js',maxMs:380} as const;
  for (const [maxMs,comparison,ok] of [[200,'lte',false],[380,'lt',false],[380,'lte',true]] as const) {
    const measured={...perf,maxMs,comparison};
    expect(canShip('耗时阈值',probeCheck(measured),sample(measured,{actualMs:380}))).toBe(ok);
  }
  const command=(label:string):Evidence=>({id:'E1',checkIds:['K1'],kind:'command',label,command:label,exitCode:0,log:'ok',ok:true});
  for (const [text,wrong,correct] of [['运行 pnpm build','node --version','pnpm build'],
    ['运行 node --check a.js','node --check b.js','node --check a.js'],
    ['类型检查通过','pnpm exec tsc --version','pnpm exec tsc --noEmit'],
    ['单元测试通过','pnpm exec vitest --help','pnpm exec vitest run']]) {
    expect(canShip(text,cmd(correct),command(wrong)),text).toBe(false);
    expect(canShip(text,cmd(correct),command(correct)),text).toBe(true);
  }
  const json={kind:'json',file:'result.json'} as const;
  expect(canShip('输出 result.json 的 amount 等于 42',
    probeCheck({kind:'data',file:'result.json',pointer:'/amount',expected:42}),sample(json))).toBe(false);
  expect(canShip('result.json 是合法 JSON',probeCheck(json),sample(json))).toBe(false);
  expect(canShip('JSON',probeCheck(json),sample(json,{jsonValid:true}))).toBe(true);
  const edit={kind:'diff',target:'a.txt'} as const;
  const record:Evidence={...edit,label:'display',id:'E1',checkIds:['K1'],ok:true,log:'final'};
  expect(canShip('将 a.txt 内容改为 final',edit,{...record,target:'b.txt'})).toBe(false);
  expect(canShip('将 a.txt 内容改为 final',edit,record)).toBe(true);
});

it('rejects unrelated named JSON, API latency and spatial targets even when every supplied sample passed',async()=>{
  const {bindEvidence,qualifies}=await import('../../server/evidence');
  const approve=(probe:ProbeSpec,...rows:Evidence[])=>{
    const binding={candidateId:'bound',requirementVersion:1,workspaceRevision:'v',verifiedAt:'t'};
    const criteria=[criterion('同一展示文字',probeCheck(probe))];
    const evidence=bindEvidence(rows.map((e,i)=>({...e,id:'E'+(i+1)})),binding);
    const review=assess(criteria,JSON.stringify({passed:true,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:evidence.map(e=>e.id)}]}),evidence);
    return qualifies({...review,...binding,id:'bound',wave:1,evidence,checks:review.checks.map(c=>({...c,...binding}))},criteria,1);
  };
  const timed={kind:'api',file:'api.js',method:'GET',url:'/orders',status:200,maxMs:100,comparison:'lt'} as const;
  const api=(file:string,actualMs?:number)=>sample({...timed,file},{status:200,actualMs});
  expect(approve(timed,api('other.js',10))).toBe(false);
  expect(approve(timed,api('api.js'),sample({kind:'performance',file:'api.js',command:'node job.js',maxMs:100},{actualMs:23}))).toBe(false);
  expect(approve(timed,api('api.js',320),api('other.js',3))).toBe(false);
  expect(approve(timed,api('api.js',99))).toBe(true);
  const field={kind:'data',file:'settings.json',pointer:'/count',expected:7} as const;
  const data=(pointer:string,actual:number|string)=>sample({...field,pointer},{actual});
  expect(approve(field,data('/other',1))).toBe(false);
  expect(approve(field,data('/count','7'))).toBe(false);
  expect(approve(field,data('/nested/count',7))).toBe(false);
  expect(approve(field,data('/count',7))).toBe(true);
  expect(approve({...field,pointer:'/nested/count'},data('/nested/count',7))).toBe(true);
  expect(approve({...field,pointer:'/nested/count'},data('/count',7))).toBe(false);
  const relation={kind:'spatial',file:'scene.json',left:'/A',right:'/B',relation:'above'} as const;
  expect(approve(relation,sample({...relation,relation:'contains'}))).toBe(false);
  expect(approve(relation,sample({...relation,left:'/B',right:'/A'}))).toBe(false);
  expect(approve(relation,sample(relation))).toBe(false);
  expect(approve(relation,sample(relation,boxes))).toBe(true);
});

it('requires both a requested change and its mandatory verification, while allowing read-only checks',async()=>{
  const {bindEvidence}=await import('../../server/evidence');
  const evidence=bindEvidence([
    {id:'E1',kind:'command',command:'pnpm test',label:'tests',checkIds:['K2'],ok:true,exitCode:0,log:'passed'},
    {id:'E2',kind:'diff',label:'app.js',target:'app.js',checkIds:['K1'],ok:true,log:'changed'},
    {id:'E3',kind:'command',command:'node --check app.js',label:'syntax',checkIds:['K1'],ok:true,exitCode:0,log:'ok'},
    {id:'E4',kind:'command',command:'pytest -v',label:'test',checkIds:['K1'],ok:true,exitCode:0,log:'1 passed'},
  ],{candidateId:'bound',requirementVersion:1,workspaceRevision:'v',verifiedAt:'t'});
  const edit=(target:string)=>criterion('创建并测试',{kind:'diff',target},cmd('pnpm test'));
  expect(supportsCheck(edit('app.js'),evidence,['E1'])).toBe(false);
  expect(supportsCheck(edit('app.js'),evidence,['E1','E2'])).toBe(true);
  expect(supportsCheck(edit('README.md'),evidence,['E1','E2'])).toBe(false);
  expect(supportsCheck(criterion('语法检查',cmd('node --check app.js')),evidence,['E3'])).toBe(true);
  expect(supportsCheck(criterion('测试',cmd('pytest -v')),evidence,['E4'])).toBe(true);
});

it('fails closed when a page probe lacks a real screenshot or a non-blank verdict',async()=>{
  const { renderedPage }=await import('../../server/headlessInspect');
  const screenshotSaved=path.join(root,'fixture.png');
  const probe={ok:true,mode:'electron-webgl' as const,entryPath:'index.html',consoleErrors:[],consoleWarnings:[],
    notFoundPaths:[],loadErrors:[],pageErrors:[],screenshotSaved,visualCheck:{width:120,height:80,uniqueColorsSampled:10,nonBlank:true}};
  expect(renderedPage(probe)).toBe(false);
  fs.writeFileSync(screenshotSaved,'fixture bytes');
  expect(renderedPage({...probe,visualCheck:null})).toBe(false);
  expect(renderedPage({...probe,mode:'static-fallback'})).toBe(false);
  expect(renderedPage({...probe,loadErrors:['load failed']})).toBe(false);
  expect(renderedPage({...probe,visualCheck:{...probe.visualCheck,nonBlank:false}})).toBe(false);
});
