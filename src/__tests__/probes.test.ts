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

let root:string, ctx:ToolExecutionContext;
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-probe-test-'));
  ctx={workspacePath:root,roleTitle:'验证',modelName:'本地',vault:new SecretVault(root),
    requestPermission:async()=>false,mode:'frankenstein',allowHostRepoEdits:false,rules:[],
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
  const visual=assess([{id:'C1',text:'截图布局无重叠',met:false}],answer,
    [{id:'E1',label:'截图',kind:'browser',ok:true,log:'',screenshot:'local.png'}],false);
  expect(visual.passed).toBe(false);
  expect(visual.quality).toEqual({stability:92});
  const sequence=assess([{id:'C1',text:'根据报错修正',met:false}],answer,
    [{id:'E1',label:'初版',kind:'history',ok:true,log:'ok'}]);
  expect(sequence.passed).toBe(false);
  const report={...visual,id:'a',wave:1,evidence:[],costCny:1,passed:true};
  expect(rankReports(report,{...report,id:'b',costCny:0.1,quality:{stability:72}})).toBeLessThan(0);
  expect(rankReports(report,{...report,id:'b',costCny:0.1})).toBeGreaterThan(0);
});

it('checks cited commands by operation, combines multiple obligations, and rejects partial static context',async()=>{
  const {reviewProjection}=await import('../../server/context');
  const check=(text:string,labels:string[])=>{
    const actual=labels.map((label,i)=>({kind:'command' as const,id:'E'+i,label,ok:true,log:'',exitCode:0}));
    return supportsCheck({id:'C1',text,met:false,requires:'command'},actual,actual.map(e=>e.id));
  };
  for (const text of ['单元测试通过','类型检查通过','编译通过','运行 pnpm test'])
    expect(check(text,['node --check app.test.js','echo tsc','node typecheck.js'])).toBe(false);
  expect(check('单元测试与类型检查全部通过',['pnpm exec vitest run'])).toBe(false);
  expect(check('单元测试与类型检查全部通过',['pnpm test','pnpm exec tsc --noEmit'])).toBe(true);
  expect(check('运行命令 '+String.fromCharCode(96)+'pnpm test'+String.fromCharCode(96),['npm test'])).toBe(false);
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
  const {requiredProof}=await import('../../server/delivery');
  const screenshot=path.join(root,'frame.png');
  fs.writeFileSync(screenshot,Buffer.from('local-bound-artifact'));
  const binding={candidateId:'candidate',requirementVersion:1,workspaceRevision:'rev',verifiedAt:'2026-12-19'};
  const evidence=bindEvidence([
    {id:'E1',kind:'browser',label:'首页',ok:true,log:'',screenshot},
    {id:'E2',kind:'assertion',criterion:'C1',validator:'viewport',label:'小屏',ok:true,log:'',screenshot},
    {id:'E3',kind:'assertion',criterion:'C1',validator:'interaction',label:'弹窗',ok:true,log:'{"measurement":{"changed":true}}',screenshot},
    {id:'E4',kind:'assertion',criterion:'C1',validator:'api',label:'接口',ok:true,log:'{"method":"GET","url":"/items","status":200}'},
    {id:'E5',kind:'assertion',criterion:'C1',validator:'performance',label:'耗时',ok:true,log:'{"actualMs":120}'},
    {id:'E6',kind:'assertion',criterion:'C1',validator:'spatial',label:'空间',ok:true,log:'{"relation":"separated"}'},
  ],binding);
  for (const [text,id] of [['点击按钮后显示弹窗','E3'],['GET /items 返回 200','E4'],
    ['处理耗时不超过 200 毫秒','E5'],['两个包围盒不重叠','E6']]) {
    const check={id:'C1',text,met:false};
    expect(requiredProof(text)).toBe(id==='E3'?'browser':'assertion');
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
  const canShip=(text:string,record:Omit<import('../types/domain').Evidence,'id'|'ok'>)=>{
    const binding={candidateId:'bound',requirementVersion:1,workspaceRevision:'v',verifiedAt:'t'};
    const criteria=[{id:'C1',text,met:false}];
    const evidence=bindEvidence([{...record,id:'E1',ok:true}],binding);
    const visible=reviewProjection(evidence,criteria,8192);
    const verdict=assess(criteria,JSON.stringify({passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:['E1']}]}),visible.evidence);
    return qualifies({...verdict,...binding,id:binding.candidateId,wave:1,evidence,
      checks:verdict.checks.map(c=>({...c,...binding}))},criteria,1);
  };
  const base={kind:'assertion' as const,criterion:'C1',label:'test'};
  const api=(url:string,status:number,method='GET')=>({...base,validator:'api' as const,log:JSON.stringify({url,status,method})});
  expect(canShip('GET /items 返回 200',api('/ping',404))).toBe(false);
  expect(canShip('GET /items 返回 200',api('/items',200,'POST'))).toBe(false);
  expect(canShip('GET /items 返回 200',api('/items',403))).toBe(false);
  expect(canShip('GET /items 返回 200',api('/items',200))).toBe(true);
  const perf={...base,validator:'performance' as const,log:'{"actualMs":380,"limitMs":5000}'};
  expect(canShip('耗时不超过 200ms',perf)).toBe(false);
  expect(canShip('耗时低于 0.38 秒',perf)).toBe(false);
  expect(canShip('耗时不超过 0.38 秒',perf)).toBe(true);
  expect(canShip('包围盒 A 在 B 上方',{...base,validator:'spatial',log:'{"relation":"contains"}'})).toBe(false);
  const command=(label:string)=>({kind:'command' as const,label,exitCode:0,log:'ok'});
  for (const [text,wrong,correct] of [['运行 pnpm build','node --version','pnpm build'],
    ['运行 node --check a.js','node --check b.js','node --check a.js'],
    ['类型检查通过','pnpm exec tsc --version','pnpm exec tsc --noEmit'],
    ['单元测试通过','pnpm exec vitest --help','pnpm exec vitest run']]) {
    expect(canShip(text,command(wrong)),text).toBe(false);
    expect(canShip(text,command(correct)),text).toBe(true);
  }
  const json={kind:'diff' as const,label:'result.json JSON',log:'JSON 可解析'};
  expect(canShip('输出 result.json 的 amount 等于 42',json)).toBe(false);
  expect(canShip('result.json 是合法 JSON',json)).toBe(true);
  expect(canShip('将 a.txt 内容改为 final',{...json,label:'b.txt',log:'final'})).toBe(false);
  expect(canShip('将 a.txt 内容改为 final',{...json,label:'a.txt',log:'final'})).toBe(true);
});

it('rejects unrelated named JSON, API latency and spatial targets even when every supplied sample passed',async()=>{
  const {bindEvidence,qualifies}=await import('../../server/evidence');
  const sample=(validator:NonNullable<import('../types/domain').Evidence['validator']>,file:string,data:object)=>({
    kind:'assertion' as const,validator,criterion:'C1',label:'C1 · '+validator+' · '+file,log:JSON.stringify(data),ok:true,
  });
  const approve=(text:string,...rows:ReturnType<typeof sample>[])=>{
    const binding={candidateId:'bound',requirementVersion:1,workspaceRevision:'v',verifiedAt:'t'};
    const criteria=[{id:'C1',text,met:false}];
    const evidence=bindEvidence(rows.map((e,i)=>({...e,id:'E'+(i+1)})),binding);
    const review=assess(criteria,JSON.stringify({passed:true,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:evidence.map(e=>e.id)}]}),evidence);
    return qualifies({...review,...binding,id:'bound',wave:1,evidence,checks:review.checks.map(c=>({...c,...binding}))},criteria,1);
  };
  const api=(file:string,actualMs?:number)=>sample('api',file,{method:'GET',url:'/orders',status:200,actualMs});
  expect(approve('api.js 的 GET /orders 返回 200',api('other.js'))).toBe(false);
  const timed='api.js 的 GET /orders 响应状态码 200、响应时间低于 100ms';
  expect(approve(timed,api('api.js'),sample('performance','api.js',{command:'node --version',actualMs:23}))).toBe(false);
  expect(approve(timed,api('api.js',320),api('other.js',3))).toBe(false);
  expect(approve(timed,api('api.js',99))).toBe(true);
  const field='settings.json 中 count 字段值为 7';
  const data=(pointer:string,actual:unknown)=>sample('data','settings.json',{pointer,actual,expected:actual});
  expect(approve(field,data('/other',1))).toBe(false);
  expect(approve(field,data('/count','7'))).toBe(false);
  expect(approve(field,data('/nested/count',7))).toBe(false);
  expect(approve(field,data('/count',7))).toBe(true);
  expect(approve('settings.json 中 nested.count 等于 7',data('/nested/count',7))).toBe(true);
  expect(approve('settings.json 中 nested.count 等于 7',data('/count',7))).toBe(false);
  const relation='scene.json 包围盒 A 在 B 上方';
  const ab=(left:string,right:string)=>sample('spatial','scene.json',{leftPointer:left,rightPointer:right,relation:'above'});
  expect(approve(relation,ab('/B','/A'))).toBe(false);
  expect(approve(relation,ab('/A','/B'))).toBe(true);
});

it('requires both a requested change and its mandatory verification, while allowing read-only checks',async()=>{
  const {bindEvidence}=await import('../../server/evidence');
  const evidence=bindEvidence([
    {id:'E1',kind:'command',label:'pnpm test',ok:true,exitCode:0,log:'passed'},
    {id:'E2',kind:'diff',label:'app.js',ok:true,log:'changed'},
    {id:'E3',kind:'command',label:'node --check app.js',ok:true,exitCode:0,log:'ok'},
    {id:'E4',kind:'command',label:'pytest -v',ok:true,exitCode:0,log:'1 passed'},
  ],{candidateId:'bound',requirementVersion:1,workspaceRevision:'v',verifiedAt:'t'});
  const check=(text:string,refs:string[])=>supportsCheck({id:'C1',text,met:false},evidence,refs);
  expect(check('创建 app.js 并确保测试通过',['E1'])).toBe(false);
  expect(check('创建 app.js 并确保测试通过',['E1','E2'])).toBe(true);
  expect(check('把 README.md 改为中文并运行测试',['E1','E2'])).toBe(false);
  expect(check('运行 node --check app.js',['E3'])).toBe(true);
  expect(check('运行 pytest -v 测试通过',['E4'])).toBe(true);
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
