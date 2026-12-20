// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect,it } from 'vitest';
import { readFlows, pageSurvey } from '../../server/userFlows';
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
    const evidence=await collectEvidence(pool,dir,undefined,pool.diff(dir),plan,ctx,out,async()=>{},undefined,undefined,
      async(check,opening)=>{
        calls++;
        expect(check.entry).toBe('index.html');
        expect(JSON.parse(opening.log).evalResult.controls[0].label).toBe('Publish');
        return [{goal:'Press',steps:[{act:'click',target:'Publish'}]}];
      });
    expect(calls).toBe(1);
    const shots=evidence.filter(e=>e.kind==='browser');
    expect(shots).toHaveLength(2);
    expect(shots[0]).toMatchObject({ok:true,checkIds:['K1']});
    expect(shots[1]).toMatchObject({ok:true,checkIds:[]});
    expect(JSON.parse(shots[1].log).evalResult).toMatchObject({complete:true,body:'Updated'});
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
