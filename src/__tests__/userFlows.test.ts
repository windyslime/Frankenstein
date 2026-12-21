// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect,it } from 'vitest';
import { readFlows, pageSurvey, type WalkPage } from '../../server/userFlows';
import { inspectWorkspaceWebpage, renderedPage } from '../../server/headlessInspect';

it('admits only short, typed operations on the open document',()=>{
  const flow=(steps:unknown)=>JSON.stringify({flows:[{goal:'test',steps}]});
  expect(readFlows(flow([{act:'click',target:'新记录'},{act:'fill',target:'#memo',value:'draft'},
    {act:'drag',target:'@2',from:[0,0],to:[0.8,0.9]},{act:'key',value:'Escape'},{act:'wait',ms:500}]))).toHaveLength(1);
  for(const step of [{act:'script',value:'noop'},{act:'click',target:'ok',source:'x'},
    {act:'click',target:''},{act:'drag',target:'x',from:[0,0],to:[1.1,0.2]},
    {act:'wait',ms:200000},{act:'key',value:'Control+V'},{act:'fill',target:'@1',value:12}]) {
    expect(readFlows(flow([step]))).toEqual([]);
  }
  expect(readFlows(flow(Array(50).fill({act:'click',target:'@1'})))).toEqual([]);
  expect(readFlows('text')).toEqual([]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('walks a real isolated input, transition and modal, with action text treated as data',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-flows-'));
  try{
    fs.writeFileSync(path.join(dir,'index.html'),'<title>QA</title><style>body{background:linear-gradient(45deg,red,white)}button{padding:20px}</style><input id="text" placeholder="Memo"><button onclick="document.querySelector(\'dialog\').showModal()">New</button><dialog><button id="ok">Confirm</button></dialog><output></output><script>document.getElementById("ok").onclick=()=>{document.querySelector("output").textContent=document.querySelector("input").value;document.querySelector("dialog").close()}</script>');
    const value="ok');throw Error('injected";
    const flow=readFlows(JSON.stringify({flows:[{goal:'fill dialog',steps:[{act:'fill',target:'Memo',value},
      {act:'click',target:'New'},{act:'click',target:'#ok'}]}]}))[0];
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      screenshotAbsPath:path.join(dir,'image.png'),waitMs:320,isolatedWorld:true,driveInput:true,evalScript:pageSurvey(flow.steps)});
    expect(renderedPage(result),JSON.stringify(result)).toBe(true);
    expect(result.evalResult).toMatchObject({complete:true,body:expect.stringContaining(value),trace:expect.any(Array)});
    const missing=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      waitMs:320,isolatedWorld:true,driveInput:true,evalScript:pageSurvey([{act:'click',target:'unknown'}])});
    expect(missing.evalResult).toMatchObject({complete:false});
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},30000);

it.skipIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE!=='1')('records real interactions separately without replacing a required page observation',async()=>{
  const {Snapshots}=await import('../../server/snapshots');
  const {collectEvidence}=await import('../../server/verification');
  const {SecretVault}=await import('../../server/keychain');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-walk-'));
  const out=fs.mkdtempSync(path.join(os.tmpdir(),'frank-shots-'));
  const pool=new Snapshots(root);
  try{
    const dir=pool.fork();
    fs.writeFileSync(path.join(dir,'index.html'),'<body style="background:linear-gradient(#234,#fff)"><button onclick="this.textContent=\'Updated\'">Publish</button></body>');
    const ctx={workspacePath:root,mode:'frankenstein' as const,roleTitle:'QA',modelName:'test',activeTier:'turbo' as const,
      rules:[],taskApprovedResources:new Set<string>(),touchedFiles:new Set<string>(),vault:new SecretVault(out),
      signal:new AbortController().signal,requestPermission:async()=>false};
    const page={kind:'browser' as const,id:'K1',entry:'index.html',visualReview:true};
    const plan={commands:[],noCommands:true,browser:true,replay:false,pages:[page],obligations:[{criterion:'C1',check:page}]};
    let calls=0;
    const walk:WalkPage=async(check,opening)=>{
        calls++;
        expect(check.entry).toBe('index.html');
        expect(JSON.parse(opening.log).evalResult.controls[0].label).toBe('Publish');
        return [{goal:'Press',steps:[{act:'click',target:'Missing'}]}];
      };
    walk.repair=async(_check,_opening,failed)=>{
      expect(failed).toHaveLength(1);
      expect(failed[0].flow.goal).toBe('Press');
      expect(JSON.parse(failed[0].evidence.log).evalResult.complete).toBe(false);
      return [{goal:'Press',steps:[{act:'click',target:'Publish'}]}];
    };
    walk.extend=async(_check,_opening,attempts)=>{
      expect(attempts).toHaveLength(2);
      expect(attempts[0].evidence.observation?.flowComplete).toBe(false);
      return [{goal:'duplicate',steps:[{act:'click',target:'Publish'}]},
        {goal:'same steps with a different field order',steps:[{target:'Publish',act:'click'}]},
        {goal:'alternate',steps:[{act:'click',target:'Publish'},{act:'key',value:'Escape'}]}];
    };
    walk.revisit=async(_check,_opening,recent)=>{
      expect(recent.map(a=>a.flow.goal)).toEqual(['alternate']);
      return [{goal:'same path',steps:[{act:'click',target:'Publish'}]},
        {goal:'changed',steps:[{act:'key',value:'Tab'},{act:'key',value:'Enter'}]}];
    };
    const evidence=await collectEvidence(pool,dir,undefined,pool.diff(dir),plan,ctx,out,async()=>{},undefined,undefined,walk);
    expect(calls).toBe(1);
    const shots=evidence.filter(e=>e.kind==='browser');
    expect(shots).toHaveLength(5);
    expect(JSON.parse(shots[4].log).evalResult.body).toBe('Updated');
    expect(JSON.parse(shots[3].log).evalResult.trace).toHaveLength(2);
    expect(shots[3].checkIds).toEqual([]);
    expect(shots[0]).toMatchObject({ok:true,checkIds:['K1']});
    expect(shots[1]).toMatchObject({ok:true,checkIds:[]});
    expect(JSON.parse(shots[1].log).evalResult).toMatchObject({complete:false});
    expect(shots[2]).toMatchObject({ok:true,checkIds:[]});
    expect(JSON.parse(shots[2].log).evalResult).toMatchObject({complete:true,body:'Updated'});
    expect(shots.every(e=>e.screenshot&&fs.existsSync(e.screenshot))).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['index.html']);
    await collectEvidence(pool,dir,undefined,[],{...plan,noBrowser:true},ctx,out,async()=>{},undefined,undefined,
      async()=>{calls++;return [];});
    expect(calls).toBe(1);
  }finally{pool.close();fs.rmSync(root,{recursive:true,force:true});fs.rmSync(out,{recursive:true,force:true});}
},45000);

it('uses authenticated compact images when the full evidence is too large to send together',async()=>{
  const {bindEvidence,checkEvidence,reviewImages}=await import('../../server/evidence');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-proof-'));
  try{
    const screenshot=path.join(dir,'full.png');
    fs.writeFileSync(screenshot,Buffer.alloc(8192));
    fs.writeFileSync(screenshot+'.review.jpg','preview');
    const binding={requirementVersion:1,workspaceRevision:'abc',candidateId:'r',verifiedAt:'t'};
    const raw={id:'E1',kind:'browser' as const,label:'page',screenshot,ok:true,log:'ok',reviewPreview:true as const};
    const evidence=bindEvidence([raw,{...raw,id:'E2'}],binding);
    expect(checkEvidence(evidence,binding)).toBe(true);
    expect(reviewImages(evidence).every(s=>s.startsWith('data:image/png;base64,'))).toBe(true);
    expect(reviewImages(evidence,12000)).toEqual(Array(2).fill('data:image/jpeg;base64,'+Buffer.from('preview').toString('base64')));
    fs.appendFileSync(screenshot+'.review.jpg','!');
    expect(checkEvidence(evidence,binding)).toBe(false);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('keeps lossless evidence with a smaller visual review image only when requested',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-review-photo-'));
  try{
    fs.writeFileSync(path.join(dir,'index.html'),'<canvas width="1280" height="720"></canvas><script>const ctx=document.querySelector("canvas").getContext("2d"),buf=ctx.createImageData(1280,720);for(let i=0;i<buf.data.length;i++)buf.data[i]=i%4===3?255:Math.random()*256;ctx.putImageData(buf,0,0)</script>');
    const screenshotAbsPath=path.join(dir,'original.png');
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      screenshotAbsPath,reviewPreview:true,waitMs:340});
    expect(renderedPage(result)).toBe(true);
    expect(result.reviewPreview).toBe(true);
    const jpeg=fs.readFileSync(screenshotAbsPath+'.review.jpg');
    expect(jpeg.readUInt16BE(0)).toBe(0xffd8);
    expect(jpeg.length).toBeLessThan(fs.statSync(screenshotAbsPath).size);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},25000);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('uses real local pointer capture, hit testing, hover and keyboard interaction',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-canvas-input-'));
  try{
    fs.writeFileSync(path.join(dir,'index.html'),[
      '<!doctype html><body style="background:linear-gradient(60deg,red,#efe)">',
      '<style>canvas:hover{background:#333}</style><canvas id="surface" tabindex="0"></canvas><output id="result"></output>',
      '<button style="position:absolute;top:260px;left:40px" id="hidden">Do not click</button>',
      '<div style="position:absolute;top:240px;left:0;width:180px;height:100px;background:#eee"></div>',
      '<script>const c=document.getElementById("surface"),o=document.getElementById("result");',
      'c.onpointerdown=e=>{ c.setPointerCapture(e.pointerId);o.textContent=!e.isTrusted?"synthetic":c.matches(":hover")&&getComputedStyle(c).backgroundColor==="rgb(51, 51, 51)"?"press":"nohover" };',
      'c.onpointermove=e=>{if(e.buttons===1&&e.isTrusted&&c.hasPointerCapture(e.pointerId))o.textContent+="+"};',
      'c.onpointerup=e=>o.textContent+="/release";window.onkeydown=e=>{if(e.isTrusted)o.textContent+=e.key};',
      'document.getElementById("hidden").onclick=()=>o.textContent="BAD";</script>'].join('\n'));
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      screenshotAbsPath:path.join(dir,'real.png'),waitMs:320,isolatedWorld:true,driveInput:true,evalScript:pageSurvey([
        {act:'hover',target:'#surface'},{act:'drag',target:'#surface',from:[.1,.1],to:[.9,.9]},
        {act:'key',value:'ArrowLeft'},{act:'click',target:'#hidden'}])});
    expect(result.pageErrors).toEqual([]);
    expect(result.evalError).toBeFalsy();
    expect(result.evalResult).toMatchObject({complete:false,body:expect.stringMatching(/press\++\/releaseArrowLeft/)});
    expect((result.evalResult as {trace:{notice?:string}[]}).trace.at(-1)?.notice).toContain('obscured');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},30000);

it('reuses action plans only for the same visible controls and viewport, never reusing test results',async()=>{
  const {flowLayout}=await import('../../server/userFlows');
  const controls=[{index:'@0',role:'button',id:'#test',label:'Try'}];
  const view={viewport:[1000,700],body:'counter 1',controls,trace:[],complete:true};
  const layout=(changes:Record<string,unknown>={},omittedControls=0)=>flowLayout(JSON.stringify({evalResult:{...view,...changes},omittedControls}));
  expect(layout()).toBeTruthy();
  expect(layout({body:'counter 2'})).toEqual(layout());
  expect(layout({viewport:[1600,980]})).not.toEqual(layout());
  expect(layout({controls:[{...controls[0],label:'Cancel'}]})).not.toEqual(layout());
  expect(layout({controls:[]})).toBeUndefined();
  expect(layout({},3)).toBeUndefined();
  expect(flowLayout('bad input')).toBeUndefined();
});

it('accepts only bounded wheel deltas and local double clicks',()=>{
  const read=(step:unknown)=>readFlows(JSON.stringify({flows:[{goal:'zoom',steps:[step]}]}));
  for(const step of [{act:'wheel',target:'Scene',dy:-160,at:[.75,.5]},{act:'doubleClick',target:'#log'}])
    expect(read(step)).toHaveLength(1);
  for(const dy of [0,2600,-6000,'55',null,3.5])expect(read({act:'wheel',target:'Scene',dy})).toHaveLength(0);
});
it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('plays trusted wheel, double click and field events on custom controls with observable values',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-input-'));
  try{
    fs.writeFileSync(path.join(dir,'index.html'),`<style>button,div{padding:30px;background:#aaa}body{background:linear-gradient(45deg,red,blue)}</style>
    <input type="password" value="NEVER-REPORT"><input type="text" placeholder="Search" value="start">
    <div data-action="choose">Canvas View</div><output id="out"></output>
    <script>const v=document.querySelector("div"),out=document.getElementById("out");
    v.addEventListener("wheel",e=>{if(e.isTrusted)out.innerText="zoom"+e.deltaY});
    v.addEventListener("dblclick",e=>{if(e.isTrusted)out.innerText+=" fit"})</script>`);
    const steps=readFlows(JSON.stringify({flows:[{goal:'zoom to selection',steps:[
      {act:'wheel',target:'Canvas View',dy:-150},{act:'doubleClick',target:'Canvas View'},
      {act:'fill',target:'Search',value:'now'}]}]}))[0].steps;
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,driveInput:true,
      screenshotAbsPath:path.join(dir,'image.png'),waitMs:240,isolatedWorld:true,evalScript:pageSurvey(steps)});
    expect(result.evalResult).toMatchObject({complete:true,body:expect.stringContaining('zoom-150 fit'),
      trace:[{act:'wheel',dy:-150},{act:'doubleClick'},{act:'fill',value:'now'}],
      controls:expect.arrayContaining([expect.objectContaining({label:'Search',value:'now',rect:expect.any(Array)})])});
    expect(JSON.stringify(result.evalResult)).not.toContain('NEVER-REPORT');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},20000);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('reports early inline failures before DOM readiness without a page-owned error array',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-early-'));
  try{
    fs.writeFileSync(path.join(dir,'index.html'),`<script>window.__probeErrors=[];throw Error('initial setup failed')</script>
      <p>UI</p><script>window.__probeErrors=[]</script>`);
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      screenshotAbsPath:path.join(dir,'image.png'),waitMs:250});
    expect(result.pageErrors.join(' ')).toContain('initial setup failed');
    expect(result.ok).toBe(false);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},20000);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1').each([0,1000])('records actual local resource loads and a blocked in-memory export with no file write (revoke %d)',async(delay)=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-export-'));
  try{
    fs.writeFileSync(path.join(dir,'data.json'),JSON.stringify({total:41}));
    fs.writeFileSync(path.join(dir,'index.html'),[
      '<body style="background:linear-gradient(#eee,blue)"><button>Export</button><script>',
      'fetch("./data.json?v=private").then(r=>r.json()).then(x=>document.querySelector("button").onclick=()=>{',
      'const a=document.createElement("a");a.download="report.json";',
      'a.href=URL.createObjectURL(new Blob([JSON.stringify({total:x.total+1})],{type:"application/json"}));',
      'a.click();'+(delay?'setTimeout(()=>URL.revokeObjectURL(a.href),1000)':'URL.revokeObjectURL(a.href)')+'});</script>',
    ].join('\n'));
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      screenshotAbsPath:path.join(dir,'shot.png'),waitMs:400,isolatedWorld:true,driveInput:true,
      evalScript:pageSurvey([{act:'click',target:'Export'}])});
    expect(renderedPage(result),JSON.stringify(result)).toBe(true);
    const {flowReport}=await import('../../server/userFlows');
    const report=JSON.parse(flowReport(result));
    expect(report.loaded).toContain('data.json');
    expect(JSON.stringify(report.loaded)).not.toContain('private');
    expect(report.exports,JSON.stringify(report.exports)).toMatchObject([
      {file:'report.json',blocked:true,bytes:12,...(delay?{preview:'{"total":42}',json:true}:{})}]);
    expect(fs.readdirSync(dir).sort()).toEqual(['data.json','index.html','shot.png']);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},30000);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('records real surface hits and visible control changes separately from step completion',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-hit-test-'));
  try{
    fs.writeFileSync(path.join(dir,'index.html'),[
      '<!doctype html><style>body{background:#eec}canvas{position:absolute;left:90px;top:60px;width:400px;height:240px;background:#456}</style>',
      '<canvas id="stage" width="800" height="480"></canvas><button aria-pressed="false" id="switch">Inspect</button>',
      '<input type="password" value="never-share"><input type="hidden" value="private">',
      '<script>document.querySelector("canvas").onclick=e=>{if(e.isTrusted&&e.offsetX>270){',
      'document.querySelector("button").setAttribute("aria-pressed","true");',
      'document.querySelector("input").value="never-share-either"}}</script>'
    ].join(''));
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      screenshotAbsPath:path.join(dir,'hit.png'),waitMs:250,isolatedWorld:true,driveInput:true,evalScript:pageSurvey([
        {act:'click',target:'#stage',at:[.2,.5]},{act:'click',target:'#stage',at:[.75,.25]}])});
    expect(result.evalError).toBeFalsy();
    expect(result.evalResult).toMatchObject({complete:true,trace:[
      {ok:true,hit:{role:'canvas',xy:[170,180]}},
      {ok:true,hit:{role:'canvas',xy:[390,120]},states:[{control:'#switch',key:'aria-pressed',from:'false',to:'true'}]}
    ]});
    const survey=JSON.stringify(result.evalResult);
    expect(survey).not.toContain('never-share');
    expect(survey).not.toContain('private');
    expect((result.evalResult as {trace:unknown[]}).trace[0]).not.toHaveProperty('states');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},25000);

it('accepts a separate local drag destination and only undo/redo key chords',()=>{
  const read=(step:unknown)=>readFlows(JSON.stringify({flows:[{goal:'transfer',steps:[step]}]}));
  const drag={act:'drag',target:'#a',toTarget:'#b',from:[.5,.5],to:[.9,.1]};
  expect(read(drag)).toHaveLength(1);
  for(const toTarget of [true,{},'',null,'x'.repeat(200)])expect(read({...drag,toTarget})).toEqual([]);
  for(const value of ['Control+z','Meta+z','Control+Shift+z','Meta+Shift+z','Control+y'])
    expect(read({act:'key',value})).toHaveLength(1);
  for(const value of ['Meta+o','Control+v','Control+Shift+i','Alt+Tab','Meta+w'])
    expect(read({act:'key',value})).toEqual([]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('records both ends of local dragging and actual text entry, then stops at a protected control',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-drag-test-'));
  try{
    fs.writeFileSync(path.join(root,'index.html'),'<body style="background:linear-gradient(white,teal)">'+
      '<button id="s">Item</button><button id="d" style="margin-left:200px">Box</button>'+
      '<input type="text" id="qty" value="old"><input id="locked" value="fixed" readonly><output id="display"></output>'+
      '<script>const say=s=>document.querySelector("output").append(s);let armed=false;'+
      's.onpointerdown=e=>{armed=e.isTrusted};d.onpointerup=e=>{if(armed&&e.isTrusted)say("dropped")};'+
      'qty.oninput=e=>{if(e.isTrusted)say(" typed "+qty.value)};window.onkeydown=e=>{if(e.isTrusted&&e.ctrlKey&&e.key==="z"){e.preventDefault();say(" undo")}}</script>');
    const steps=[{act:'drag',target:'#s',toTarget:'#d',from:[.4,.5],to:[.6,.5]},
      {act:'fill',target:'#qty',value:'abc字'}, {act:'key',value:'Control+z'},
      {act:'fill',target:'#locked',value:'other'}] as const;
    const result=await inspectWorkspaceWebpage({workspacePath:root,signal:new AbortController().signal,
      isolatedWorld:true,driveInput:true,evalScript:pageSurvey(readFlows(JSON.stringify({flows:[{goal:'test',steps}]}))[0].steps),
      screenshotAbsPath:path.join(root,'view.png'),waitMs:350});
    expect(result.evalResult).toMatchObject({complete:false,
      trace:[{ok:true,hit:{xy:expect.any(Array)},release:{xy:expect.any(Array)}},
        {ok:true,inputTrusted:true},{ok:true},{ok:false,notice:expect.stringContaining('read-only')}],
      body:expect.stringContaining('dropped typed abc字 undo'),
      controls:expect.arrayContaining([expect.objectContaining({id:'#locked',value:'fixed'})])});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
},20000);

it('keeps a UTF-8 page of controls and labels omitted items without losing observations',async()=>{
  const {flowLayout,flowReport}=await import('../../server/userFlows');
  const probe=(count:number,body:string,hidden=0)=>flowReport({
    ok:true,mode:'electron-webgl',entryPath:'index.html',consoleErrors:[],consoleWarnings:[],
    loadErrors:[],notFoundPaths:[],pageErrors:[],evalResult:{body,viewport:[900,800],complete:true,
      trace:[{act:'key',ok:true,value:'z'}],omittedControls:hidden,
      controls:Array.from({length:count},(_,i)=>({index:'@'+i,label:'展开详情🎟️'.repeat(4),role:'button'}))}});
  const body='说明'.repeat(3500);
  const ordinary=probe(125,body);
  expect(JSON.parse(ordinary).evalResult).toMatchObject({body,controls:expect.arrayContaining([expect.objectContaining({index:'@124'})])});
  expect(flowLayout(ordinary)).toBeDefined();
  for(const large of [probe(1200,body,12),probe(3,'💡'.repeat(40000)),probe(1,'',8)]){
    expect(Buffer.byteLength(large)).toBeLessThanOrEqual(50*1024);
    const obj=JSON.parse(large);
    expect(obj.evalResult.trace).toEqual([{act:'key',ok:true,value:'z'}]);
    expect(obj.evalResult.body).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(obj.omittedControls>0||obj.omittedText>0).toBe(true);
    if(obj.omittedControls)expect(flowLayout(large)).toBeUndefined();
  }
  expect(JSON.parse(probe(1,'',8)).omittedControls).toBe(8);
  const big=JSON.parse(probe(1200,body,12));
  expect(big.omittedControls+big.evalResult.controls.length).toBe(1212);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('observes large pages and stops at unavailable options and custom disabled controls',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-entries-'));
  try{
    fs.writeFileSync(path.join(root,'index.html'),'<body style="background:linear-gradient(white,teal)">'+
      '<select id="size"><option value="s">Small</option><optgroup disabled><option value="l">Large</option></optgroup></select>'+
      '<div aria-disabled="true"><button id="disabled" onclick="throw Error(1)">Locked</button></div>'+
      '<div id="edit" role="textbox" contenteditable="true">Original</div>'+
      '<script>edit.oninput=e=>{if(e.isTrusted)document.title="updated"}</script>'+
      '<div>PROBE_RESULT_JSON:</div>'+Array.from({length:206},(_,i)=>'<button>编号 '+i+'</button>').join('')+
      '<div>'+('任意长段落包含标点📑。'.repeat(1350))+'</div>');
    const visit=(steps:Parameters<typeof pageSurvey>[0])=>inspectWorkspaceWebpage({workspacePath:root,
      signal:new AbortController().signal,isolatedWorld:true,driveInput:true,evalScript:pageSurvey(steps),waitMs:250});
    const r=await visit([{act:'fill',target:'#edit',value:'新文本'}, {act:'select',target:'#size',value:'Large'}]);
    expect(r.unavailable).not.toBe(true);
    expect(r.evalResult).toMatchObject({complete:false,body:expect.stringContaining('新文本'),
      trace:[{ok:true,inputTrusted:true},{ok:false,notice:expect.stringContaining('option')}],
      controls:expect.arrayContaining([expect.objectContaining({label:'编号 205'}),expect.objectContaining({id:'#size',value:'s'})])});
    expect(JSON.stringify(r.evalResult)).not.toContain('�');
    const blocked=await visit([{act:'click',target:'#disabled'}]);
    expect(blocked.pageErrors).toEqual([]);
    expect(blocked.evalResult).toMatchObject({complete:false,trace:[{ok:false,notice:expect.stringContaining('disabled')}]});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
},30000);

it('admits visual checkpoints only between actual interactions, with no model-provided file path',()=>{
  const flow=(steps:unknown[])=>readFlows(JSON.stringify({flows:[{goal:'inspect before undo',steps}]}));
  const act={act:'click',target:'toggle'}, snap={act:'capture'}, pause={act:'wait',ms:200};
  expect(flow([act,pause,snap,act])).toHaveLength(1);
  expect(flow([act,snap,act,snap,act])).toHaveLength(1);
  for(const steps of [[snap,act],[act,snap],[pause,snap,act],[act,snap,pause],[act,snap,snap,act],
    [act,snap,pause,snap,act],[act,snap,act,snap,act,snap,act],
    [act,{...snap,path:'external.png'},act],[act,{...snap,script:'noop'},act]])expect(flow(steps)).toEqual([]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('retains actual intermediate frames through undo, review and authenticated evidence replay',async()=>{
  const {Snapshots}=await import('../../server/snapshots');
  const {collectEvidence}=await import('../../server/verification');
  const {SecretVault}=await import('../../server/keychain');
  const {reviewProjection}=await import('../../server/context');
  const {reviewImages,bindEvidence,checkEvidence}=await import('../../server/evidence');
  const {repairFrames}=await import('../../server/projectRepair');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-capture-'));
  const out=fs.mkdtempSync(path.join(os.tmpdir(),'frank-history-'));
  const pool=new Snapshots(root);
  try{
    const dir=pool.fork();
    fs.writeFileSync(path.join(dir,'index.html'),'<style>body{background:linear-gradient(50deg,white,blue)}body.active{background:linear-gradient(50deg,white,red)}</style><button id="switch" onclick="document.body.classList.toggle(\'active\')">Toggle</button>');
    const ctx={workspacePath:root,mode:'frankenstein' as const,roleTitle:'QA',modelName:'test',activeTier:'turbo' as const,
      rules:[],taskApprovedResources:new Set<string>(),touchedFiles:new Set<string>(),vault:new SecretVault(out),
      signal:new AbortController().signal,requestPermission:async()=>false};
    const page={kind:'browser' as const,id:'K1',entry:'index.html',visualReview:true};
    const plan={commands:[],noCommands:true,browser:true,replay:false,pages:[page],obligations:[{criterion:'C1',check:page}]};
    const walk:WalkPage=async()=>[{goal:'toggle and return',steps:[
      {act:'click',target:'#switch'},{act:'capture'},{act:'click',target:'#switch'}
    ]}];
    const results=await collectEvidence(pool,dir,undefined,pool.diff(dir),plan,ctx,out,async()=>{},undefined,undefined,walk);
    const visual=results.filter(e=>e.kind==='browser');
    expect(visual).toHaveLength(2);
    const [initial,flow]=visual;
    expect(flow).toMatchObject({ok:true,observation:{flowComplete:true},moments:[{step:2}]});
    expect(flow.log).not.toContain(out);
    expect(JSON.parse(flow.log).evalResult.trace[1]).toMatchObject({act:'capture',ok:true});
    const middle=flow.moments![0];
    expect(path.dirname(middle.screenshot)).toBe(out);
    const bytes=fs.readFileSync(middle.screenshot);
    expect(bytes.equals(fs.readFileSync(flow.screenshot!))).toBe(false);
    const binding={requirementVersion:1,workspaceRevision:'abc',candidateId:'A',verifiedAt:new Date().toISOString()};
    const evidence=bindEvidence(visual,binding);
    expect(checkEvidence(evidence,binding)).toBe(true);
    const urls=reviewImages(evidence);
    expect(urls).toHaveLength(3);
    expect(urls[1]).toBe('data:image/png;base64,'+bytes.toString('base64'));
    const p=reviewProjection(evidence,[],128000,true);
    expect(p.prompt).not.toContain(out);
    const shown=JSON.parse(p.prompt);
    expect(shown[0]).toMatchObject({id:initial.id,screenshotNumber:1});
    expect(shown[1]).toMatchObject({id:flow.id,moments:[{step:2,screenshotNumber:2}],screenshotNumber:3});
    expect(repairFrames(evidence,'abc',flow.id).some(frame=>frame.label.includes('第 2 步'))).toBe(true);
    fs.appendFileSync(middle.screenshot,'tampered');
    expect(checkEvidence(evidence,binding)).toBe(false);
  }finally{pool.close();fs.rmSync(root,{recursive:true,force:true});fs.rmSync(out,{recursive:true,force:true});}
},30000);

it('binds pointer options to their own gesture without enabling arbitrary button or keyboard actions',()=>{
  const drag={act:'drag',target:'#track',from:[.2,.2],to:[.8,.3]};
  const read=(step:object)=>readFlows(JSON.stringify({flows:[{goal:'gesture',steps:[step]}]}));
  expect(read({...drag,button:'right',modifiers:['Shift','Alt']})).toHaveLength(1);
  expect(read({act:'click',target:'tile',modifiers:['Control']})).toHaveLength(1);
  for(const button of ['back','forward','Shift',null,0,{},['middle']])
    expect(read({...drag,button})).toHaveLength(0);
  for(const modifiers of [null,12,{},['Backspace'],['Shift','Shift'],['Meta','KeyA'],['Alt','Alt']])
    expect(read({...drag,modifiers})).toHaveLength(0);
  for(const step of [{act:'hover',target:'x'},{act:'key',value:'z'},{act:'fill',target:'#m',value:'a'}])
    expect(read({...step,button:'right'})).toEqual([]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('delivers trusted pan and modified selection and releases each before the next gesture',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-pan-'));
  try{
    fs.writeFileSync(path.join(root,'index.html'),'<body style="background:linear-gradient(white,pink)">'+
      '<canvas id="pad" width="400" height="250" style="background:indigo"></canvas><output id="o"></output>'+
      '<script>const pad=document.querySelector("canvas"),o=document.querySelector("output");'+
      'pad.oncontextmenu=e=>e.preventDefault();pad.onauxclick=e=>e.preventDefault();'+
      'let moved=false;pad.onpointerdown=e=>{moved=false;if(e.isTrusted)o.append("D"+e.button+":"+e.buttons+(e.shiftKey?"S":"-")+" ")};'+
      'pad.onpointermove=e=>{if(e.isTrusted&&e.buttons&&!moved){moved=true;o.append("M"+e.buttons+" ")}};'+
      'pad.onpointerup=e=>{if(e.isTrusted)o.append("U"+e.button+":"+e.buttons+(e.shiftKey?"S":"-")+" ")}</script>');
    const drag={act:'drag',target:'#pad',from:[.1,.1],to:[.9,.9]};
    const click={act:'click',target:'#pad'};
    const steps=[{...drag,button:'middle'},{...drag,button:'right'},{...click,modifiers:['Shift']},click];
    const flows=readFlows(JSON.stringify({flows:[{goal:'pan',steps}]}));
    expect(flows).toHaveLength(1);
    const result=await inspectWorkspaceWebpage({workspacePath:root,signal:new AbortController().signal,
      isolatedWorld:true,driveInput:true,evalScript:pageSurvey(flows[0].steps),
      screenshotAbsPath:path.join(root,'view.png'),waitMs:150});
    expect(result.evalResult).toMatchObject({complete:true,
      trace:[{ok:true,button:'middle',release:{xy:expect.any(Array)}},{ok:true,button:'right'},
        {ok:true,modifiers:['Shift']},{ok:true}],
      body:expect.stringContaining('D1:4- M4 U1:0- D2:2- M2 U2:0- D0:1S U0:0S D0:1- U0:0-')});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
},18000);

it('bounds key holds with the same total wait budget, excluding chords and editing keys',()=>{
  const read=(...steps:unknown[])=>readFlows(JSON.stringify({flows:[{goal:'continuous input',steps}]}));
  const hold={act:'key',value:'ArrowDown',holdMs:2500};
  expect(read(hold,hold,{act:'wait',ms:1000})).toHaveLength(1);
  expect(read(hold,hold,{act:'wait',ms:1001})).toHaveLength(0);
  for(const value of ['w',' ','ArrowLeft','4'])expect(read({...hold,value})).toHaveLength(1);
  for(const value of ['Meta+z','Control+y','Tab','Enter','Backspace','Delete','Escape'])
    expect(read({...hold,value})).toEqual([]);
  for(const holdMs of [-50,0,49,2501,'500',800.5,null])
    expect(read({...hold,holdMs})).toEqual([]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('keeps a trusted key down across time, observes release, and leaves the next step unaffected',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'held-control-'));
  try{
    fs.writeFileSync(path.join(dir,'index.html'),`<main>Ready</main><script>
      let active=0, released=false;
      const out=document.querySelector('main');
      window.onkeydown=e=>{
        if(!e.isTrusted)return;
        if(e.code==='ArrowRight')active=performance.now();
        if(e.code==='KeyW')out.textContent+=(!active&&released?' clean':' stuck');
      };
      window.onkeyup=e=>{
        if(e.isTrusted&&e.code==='ArrowRight'&&active){
          released=performance.now()-active>=125;
          active=0;
          out.textContent+=released?' advanced':' tap';
        }
      };
    </script>`);
    const result=await inspectWorkspaceWebpage({workspacePath:dir,signal:new AbortController().signal,
      screenshotAbsPath:path.join(dir,'key.png'),waitMs:200,isolatedWorld:true,driveInput:true,
      evalScript:pageSurvey([{act:'key',value:'ArrowRight',holdMs:225},{act:'key',value:'w'}])});
    expect(result.evalError).toBeFalsy();
    expect(result.evalResult).toMatchObject({complete:true,body:'Ready advanced clean',
      trace:[{keyHit:{code:'ArrowRight'},keyRelease:{code:'ArrowRight'},holdMs:225,ok:true},{keyHit:{code:'KeyW'},ok:true}]});
    const [first]=(result.evalResult as {trace:{heldMs:number}[]}).trace;
    expect(first.heldMs).toBeGreaterThanOrEqual(125);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
},30000);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('uses only the exposed part of a clipped control for an implicit pointer position',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-clip-'));
  try{
    fs.writeFileSync(path.join(root,'index.html'),[
      '<style>.list{width:180px;height:12px;overflow:auto}.row{display:block;width:100%;height:36px}',
      '.cover{position:absolute;inset:0;background:#ddd}</style>',
      '<div class="list"><button id="one" class="row">One</button><button id="two" class="row">Two</button></div>',
      '<div style="position:relative;width:180px"><div class="list"><button id="blocked" class="row">Locked</button></div><div class="cover"></div></div>',
      '<div class="list"><label class="row" id="secret" for="pass">Secret</label></div><input id="pass" type="password">',
      '<div class="list"><label class="row" id="color" for="pick">Color</label></div><input id="pick" type="color">',
      '<output></output><script>document.onclick=e=>{if(e.isTrusted)document.querySelector("output").append(e.target.id+(e.shiftKey?"+":"-"))}</script>',
    ].join(''));
    const visit=async(steps:Parameters<typeof pageSurvey>[0])=>{
      const r=await inspectWorkspaceWebpage({workspacePath:root,signal:new AbortController().signal,
        isolatedWorld:true,driveInput:true,evalScript:pageSurvey(steps),waitMs:150});
      expect(r.pageErrors).toEqual([]);
      return r.evalResult;
    };
    const ok=await visit([{act:'click',target:'#one'},{act:'click',target:'#two',modifiers:['Shift']}]);
    expect(ok).toMatchObject({complete:true,body:expect.stringContaining('one-two+'),trace:[
      {ok:true,visibleFraction:expect.closeTo(1/3,2),hit:{role:'submit'}},
      {ok:true,visibleFraction:expect.closeTo(1/3,2),hit:{role:'submit'}},
    ]});
    const blocked:NonNullable<Parameters<typeof pageSurvey>[0]>[]=[
      [{act:'click',target:'#one',at:[.5,.5]}],
      [{act:'drag',target:'#one',from:[.5,.5],to:[.5,.1]}],
      [{act:'click',target:'#blocked'}],
    ];
    for(const steps of blocked){
      const result=await visit(steps);
      expect(result).toMatchObject({complete:false,trace:[{ok:false,notice:expect.stringContaining('target obscured or unavailable')}]});
    }
    expect(await visit([{act:'click',target:'#secret'}])).toMatchObject({complete:false,trace:[{ok:false,notice:expect.stringContaining('unsupported')}]});
    expect(await visit([{act:'click',target:'#color'}])).toMatchObject({complete:false,trace:[{ok:false,notice:expect.stringContaining('native picker requires fill')}]});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
},30000);

it('limits the reopen and state assertions to the registered document and observable, typed fields',()=>{
  const flows=(steps:object[])=>readFlows(JSON.stringify({flows:[{goal:'persist a change',steps}]}));
  const save={act:'click',target:'Save'};
  const check={act:'assert',target:'#result',field:'text',equals:'delta'};
  expect(flows([save,{act:'reopen'},check])).toHaveLength(1);
  for(const step of [{act:'reopen',url:'https://example.invalid'},{act:'assert',field:'cookie',target:'#result',equals:'abc'},
    {act:'resize',width:20,height:900},{...check,extra:'script'},{...check,equals:''}]){
    expect(flows([save,step])).toEqual([]);
  }
  expect(flows([save,{act:'reopen'}])).toEqual([]);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('checks focus and saved values in a fresh window and catches a session-only mutant on the same path',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-reopen-'));
  try {
    const steps=readFlows(JSON.stringify({flows:[{goal:'store a value for next time',steps:[
      {act:'key',value:'Tab'},{act:'assert',target:'#memo',field:'focused',equals:true},
      {act:'fill',target:'#memo',value:'delta'},{act:'click',target:'Save'},
      {act:'assert',target:'#saved',field:'text',equals:'delta'},{act:'reopen'},
      {act:'resize',width:412,height:820},{act:'assert',target:'#saved',field:'text',equals:'delta'},
    ]}]}))[0].steps;
    for(const storage of ['localStorage','sessionStorage']){
      fs.writeFileSync(path.join(root,'index.html'),'<style>body{background:linear-gradient(blue,white);min-height:95vh}button{padding:12px}</style>'+
        '<input id="memo" aria-label="Memo"><button>Save</button><output id="saved"></output><script>'+
        'const out=document.querySelector("output");out.textContent='+storage+'.value||"empty";'+
        'document.querySelector("button").onclick=()=>{out.textContent='+storage+'.value=document.querySelector("input").value}</script>');
      const result=await inspectWorkspaceWebpage({workspacePath:root,signal:new AbortController().signal,
        waitMs:240,isolatedWorld:true,driveInput:true,screenshotAbsPath:path.join(root,storage+'.png'),evalScript:pageSurvey(steps)});
      expect(renderedPage(result),JSON.stringify(result)).toBe(true);
      expect(result.accessibility?.some(n=>n.role==='button'&&n.name==='Save')).toBe(true);
      expect(result.viewport).toEqual({width:412,height:820});
      expect(result.evalResult,JSON.stringify(result.evalResult)).toMatchObject({complete:storage==='localStorage'});
      const trace=(result.evalResult as {trace:{ok:boolean;actual?:unknown}[]}).trace;
      expect(trace).toHaveLength(8);
      expect(trace[4].ok).toBe(true);
      expect(trace[7].actual).toBe(storage==='localStorage'?'delta':'empty');
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
},30000);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')('binds a persistence counterexample to the final walk and rejects a convincing default without touching the candidate',async()=>{
  const {Snapshots,workspaceRevision}=await import('../../server/snapshots');
  const {collectEvidence}=await import('../../server/verification');
  const {SecretVault}=await import('../../server/keychain');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-control-'));
  const pool=new Snapshots(root);
  try{
    const dir=pool.fork();
    const ctx={workspacePath:root,mode:'frankenstein' as const,roleTitle:'QA',modelName:'test',activeTier:'turbo' as const,
      rules:[],taskApprovedResources:new Set<string>(),touchedFiles:new Set<string>(),vault:new SecretVault(root),
      signal:new AbortController().signal,requestPermission:async()=>false,cleanPackage:true};
    const page={kind:'browser' as const,id:'K1',entry:'index.html',visualReview:true};
    const plan={commands:[],noCommands:true,browser:true,replay:false,pages:[page],obligations:[{criterion:'C1',check:page}]};
    const walk:WalkPage=async()=>[{goal:'keep the choice',steps:[{act:'fill',target:'#title',value:'Winter'},
      {act:'click',target:'Save'},{act:'reopen'},{act:'assert',target:'#title',field:'value',equals:'Winter'}]}];
    for (const initial of ['','Winter']){
      fs.writeFileSync(path.join(dir,'index.html'),'<body style="background:linear-gradient(#eee,#345)"><input id="title">'+
        '<button>Save</button><script>const titleBox=document.querySelector("input");titleBox.value=localStorage.entry||'+
        JSON.stringify(initial)+';document.querySelector("button").onclick=()=>localStorage.entry=titleBox.value</script>');
      const before=workspaceRevision(dir);
      const rows=await collectEvidence(pool,dir,undefined,pool.diff(dir),plan,ctx,root,async()=>{},undefined,undefined,walk);
      const record=rows.find(r=>r.observation?.flowComplete);
      expect(record?.observation?.negativeControl).toMatchObject({detected:!initial,kind:'clearStorage'});
      expect(record?.ok).toBe(!initial);
      expect(workspaceRevision(dir)).toBe(before);
    }
  }finally{pool.close();fs.rmSync(root,{force:true,recursive:true});}
},60000);
