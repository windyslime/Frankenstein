import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { collectEvidence } from '../../server/verification';
import { reviewProjection } from '../../server/context';
import { Snapshots } from '../../server/snapshots';
import type { ToolExecutionContext } from '../../server/tools';
import { citationIndex, supportsCheck } from '../../server/proof';

it('passes the full changed source to a capable reviewer, without silently qualifying partial views', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'proof-content-'));
  const pool = new Snapshots(root);
  const criteria = [{ id:'A',text:'long source',met:false,requires:'diff' as const }];
  try {
    const dir = pool.fork();
    const text = 'int f();\n'.repeat(2000) + 'int f(){return 42;}\n';
    fs.writeFileSync(path.join(dir,'answer.cpp'),text);
    const ctx = { vault:{ redact:(s:string) => s },signal:new AbortController().signal } as ToolExecutionContext;
    const evidence = await collectEvidence(pool,dir,undefined,pool.diff(dir),{
      commands:[],noCommands:true,browser:false,replay:false,
    },ctx,root,async()=>{});
    const full = reviewProjection(evidence,criteria,128000);
    expect(full.evidence[0].truncated).toBe(false);
    expect(JSON.parse(full.prompt)[0].log).toContain(text);
    expect(supportsCheck(criteria[0],full.evidence,['E1'])).toBe(true);
    const small = reviewProjection(evidence,criteria,4000);
    expect(small.evidence[0].truncated).toBe(true);
    expect(supportsCheck(criteria[0],small.evidence,['E1'])).toBe(false);
    expect(evidence[0].truncated).toBe(false);
  } finally {
    pool.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

it('redistributes unused context from short observations to longer files without reordering evidence', () => {
  const logs = ['x'.repeat(19000),'ok','ok','ok'];
  const result = reviewProjection(logs.map((log,i)=>({id:String(i),kind:'diff',ok:true,label:'source',log})),[],24000);
  expect(result.evidence.map(e=>e.id)).toEqual(['0','1','2','3']);
  expect(result.evidence.some(e=>e.truncated)).toBe(false);
  expect(JSON.parse(result.prompt)[0].log).toBe(logs[0]);
});

it('keeps large created sources once and scales a project review to the real window',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'proof-new-'));
  const pool=new Snapshots(root);
  try{
    const dir=pool.fork();
    const source=Array.from({length:8800},(_,i)=>'export const n'+i+' = '+i+';').join('\n');
    fs.writeFileSync(path.join(dir,'lib.mjs'),source);
    const ctx={vault:{redact:(s:string)=>s},signal:new AbortController().signal} as ToolExecutionContext;
    const rows=await collectEvidence(pool,dir,undefined,pool.diff(dir),{
      commands:[],noCommands:true,browser:false,replay:false
    },ctx,root,async()=>{});
    const proof=reviewProjection(rows,[],524288);
    expect(proof.evidence[0].truncated).toBe(false);
    expect(proof.evidence[0].log).toContain(source);
    expect(proof.evidence[0].log.split('export const n8799')).toHaveLength(2);
    expect(reviewProjection(rows,[],16000).evidence[0].truncated).toBe(true);
  }finally{pool.close();fs.rmSync(root,{recursive:true,force:true});}
});

it('gives the reviewer a per-criterion index without endorsing or substituting an observation',()=>{
  const criterion={id:'C1',text:'entry and test',met:false,checks:[
    {id:'X',kind:'diff' as const,target:'app.js'},{id:'Y',kind:'command' as const,command:'node --test'},
    {id:'Z',kind:'diff' as const,target:'absent.ts'}]};
  const base={label:'file',log:'ok',ok:true,kind:'diff' as const,checkIds:['X']};
  const files=[
    {...base,id:'E1',target:'other.js'},{...base,id:'E2',target:'app.js'},
    {...base,id:'E3',kind:'command' as const,command:'node --test',ok:false,exitCode:1,checkIds:['Y']},
    {...base,id:'E4',target:'app.js',checkIds:[]}];
  expect(citationIndex([criterion],files)).toEqual([{criterion:'C1',targets:[['X',['E2']],['Y',['E3']],['Z',[]]]}]);
  expect(supportsCheck(criterion,files,['E2','E3'])).toBe(false);
});

it('shows only already observed reference text and compares actual baseline bytes and modes',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'proof-read-'));
  fs.writeFileSync(path.join(root,'api.md'),'raw private text');
  const pool=new Snapshots(root);
  try{
    const dir=pool.fork();
    const check=async()=>collectEvidence(pool,dir,undefined,pool.diff(dir),{
      commands:[],noCommands:true,browser:false,replay:false,
      protectedInputs:[{file:'api.md',text:'prior redacted excerpt'}],
    },{vault:{redact:(s:string)=>s},signal:new AbortController().signal} as ToolExecutionContext,root,async()=>{});
    const first=await check();
    expect(first.find(e=>e.inputSnapshot)).toMatchObject({kind:'workflow',inputSnapshot:true,target:'api.md',ok:true});
    const shown=reviewProjection(first,[],4096);
    expect(shown.prompt).toContain('prior redacted excerpt');
    expect(shown.prompt).not.toContain('raw private text');
    expect(supportsCheck({id:'a',met:false,text:'',checks:[{id:'b',kind:'diff',target:'api.md'}]},first,['E1'])).toBe(false);
    const file=path.join(dir,'api.md');
    fs.chmodSync(file,0o700);
    expect((await check()).find(e=>e.inputSnapshot)?.ok).toBe(false);
    fs.chmodSync(file,fs.statSync(path.join(root,'api.md')).mode&0o777);
    fs.writeFileSync(file,'raw private edit');
    expect((await check()).find(e=>e.inputSnapshot)?.ok).toBe(false);
  }finally{pool.close();fs.rmSync(root,{recursive:true,force:true});}
});

it('keeps the final diagnostics when a small reviewer can only see a part of the command',()=>{
  const log='head\n'+'detail🎛'.repeat(16000)+'\nconclusion: 7 tests failed';
  const evidence=[{id:'E1',kind:'command' as const,log,label:'test',ok:false,exitCode:1}];
  const {prompt,evidence:partial}=reviewProjection(evidence,[],8000);
  const command=JSON.parse(prompt)[0];
  expect(command.log.endsWith('conclusion: 7 tests failed')).toBe(true);
  expect(command.truncated).toBe(true);
  expect(command.log).not.toContain('�');
  expect(partial[0].truncated).toBe(true);
  expect(partial[0].log).toBe(log);
  expect(evidence[0]).not.toHaveProperty('truncated');
});

function screen(id:string, value:string, entry='index.html', width=1280) {
  const controls=Array.from({length:88},(_,i)=>({index:'@'+i,role:'button',label:'Control '+i,value:i===11?value:'common',rect:[10,20,50,24]}));
  return {id, kind:'browser' as const, label:'screen',entry,ok:true,screenshot:'/private/'+id+'.png',
    log:JSON.stringify({mode:'electron',omittedControls:0,omittedText:0,readout:{id,value},
      evalResult:{trace:[{act:'click',ok:true,notice:id}],body:'view '+id,viewport:[width,768],complete:true,controls}})};
}

it('projects repeated controls once with exact per-step replacements and one-based screenshot numbers',()=>{
  const opening=screen('E1','off');
  const next=screen('E3','on');
  const rows=[opening,{id:'E2',kind:'command' as const,label:'command',log:'pass',ok:true},next,screen('E4','off')];
  const original=structuredClone(rows);
  const projection=reviewProjection(rows,[],128000,true);
  const visible=JSON.parse(projection.prompt);
  expect(visible.map((v:{screenshotNumber?:number})=>v.screenshotNumber)).toEqual([1,undefined,2,3]);
  expect(projection.prompt).not.toContain('/private/');
  const anchor=JSON.parse(visible[0].log).evalResult.controls;
  for(const i of [2,3]){
    const data=JSON.parse(visible[i].log);
    const delta=data.evalResult.controls;
    expect(delta.sameAs).toBe('E1');
    expect(delta.replaceAt).toHaveLength(i===2?1:0);
    const controls=anchor.slice(0,delta.count);
    for(const [at,v] of delta.replaceAt)controls[at]=v;
    data.evalResult.controls=controls;
    expect(data).toEqual(JSON.parse(original[i].log));
    expect(visible[i].log.length).toBeLessThan(original[i].log.length/4);
    expect(projection.evidence[i].truncated).toBeFalsy();
  }
  expect(projection.evidence).toEqual(original);
  expect(rows).toEqual(original);
  expect(reviewProjection(rows,[],128000).prompt).not.toContain('screenshotNumber');
});

it('does not build review references across different entries, viewports, revisions or incomplete observations',()=>{
  const check=(patch:object={}, second=screen('E2','on'),window=128000)=>{
    const p=reviewProjection([{...screen('E1','off'),...patch},second],[],window);
    expect(p.prompt).not.toContain('sameAs');
  };
  check({},screen('E2','on','other.html'));
  check({},screen('E2','on','index.html',1024));
  check({workspaceRevision:'different'});
  check({truncated:true});
  check({log:screen('E1','off').log.replace('"omittedControls":0','"omittedControls":3')});
  check({},screen('E2','on'),800);
});

it('uses a dense complete observation once when lossless deltas free enough space for it',()=>{
  const observations=Array.from({length:7},(_,i)=>screen('E'+i,i%2?'on':'off'));
  const rows=[...observations,{id:'E7',kind:'diff' as const,label:'file',log:'x'.repeat(11300),ok:true}];
  const report=reviewProjection(rows,[],24500,true);
  expect(report.evidence.some(row=>row.truncated)).toBe(false);
  const visible=JSON.parse(report.prompt);
  expect(visible[0].log).toBe(rows[0].log);
  expect(visible[7].log).toBe(rows[7].log);
  const first=JSON.parse(visible[0].log).evalResult.controls;
  for(let i=1;i<observations.length;i++){
    const frame=JSON.parse(visible[i].log);
    const {sameAs,count,replaceAt}=frame.evalResult.controls;
    expect(sameAs).toBe('E0');
    frame.evalResult.controls=first.slice(0,count);
    for(const [pos,value] of replaceAt)frame.evalResult.controls[pos]=value;
    expect(frame).toEqual(JSON.parse(observations[i].log));
  }
});

it('never leaves a reference to a clipped screen when other views also need their full anchor',()=>{
  const rows=Array.from({length:10},(_,i)=>screen('E'+i,'on','index.html',i%2?1300:1100));
  rows[1].log=rows[1].log.replace('view E1','x'.repeat(7500));
  for(const capacity of [2200,11000,18000,24000,31000,52000]){
    const projected=JSON.parse(reviewProjection(rows,[],capacity).prompt);
    for(let i=0;i<projected.length;i++){
      const entry=projected[i];
      if(entry.truncated){
        expect(entry.log).not.toContain('sameAs');
        continue;
      }
      const id=JSON.parse(entry.log).evalResult.controls.sameAs;
      if(!id)continue;
      const anchor=projected.findIndex((e:{id:string})=>e.id===id);
      expect(anchor).toBeGreaterThanOrEqual(0);
      expect(anchor).toBeLessThan(i);
      expect(projected[anchor].truncated).toBeFalsy();
      expect(projected[anchor].log).toBe(rows[anchor].log);
    }
  }
});

it('packs a dense control table and a later delta without losing field order, empty values or traces',()=>{
  const frames=['E0','E1','E2'].map((id,n)=>{
    const row=screen(id,'on','desk.html',n===2?1000:1280);
    const data=JSON.parse(row.log);
    data.evalResult.controls=Array.from({length:525},(_,i)=>{
      const button={index:'@'+i,rect:[1+i,3,2,4],role:'button',label:i===66?'视图\n'+n:'a"b'};
      if (i===7) return {...button,disabled:false,value:'',options:[]};
      if (i===50) return {...button,id:null};
      if (i===69) return {role:button.role,index:button.index,rect:button.rect,label:button.label};
      return button;
    });
    row.log=JSON.stringify(data);
    return row;
  });
  const receipt=JSON.stringify(frames);
  const packed=reviewProjection(frames,[],200000,true);
  expect(packed.evidence.some(e=>e.truncated)).toBe(false);
  expect(packed.prompt.length).toBeLessThan(receipt.length/2);
  const prior=new Map<string,object[]>();
  for(const [i,item] of JSON.parse(packed.prompt).entries()){
    const frame=JSON.parse(item.log);
    const ctrl=frame.evalResult.controls;
    if(i===1){
      expect(ctrl.sameAs).toBe('E0');
      expect(ctrl.replaceAt.map(([index]:[number])=>index)).toEqual([66]);
      frame.evalResult.controls=prior.get(ctrl.sameAs)!.slice(0,ctrl.count);
      for(const [index,value]of ctrl.replaceAt)frame.evalResult.controls[index]=value;
    }else{
      expect(ctrl.columns).toEqual(['index','rect','role','label']);
      frame.evalResult.controls=ctrl.rows.map((r:unknown)=>Array.isArray(r)?
        Object.fromEntries(ctrl.columns.map((key:string,index:number)=>[key,r[index]])):r);
    }
    prior.set(item.id,frame.evalResult.controls);
    expect(JSON.stringify(frame)).toBe(frames[i].log);
  }
  expect(JSON.stringify(frames)).toBe(receipt);
  expect(reviewProjection([{...frames[0],truncated:true}],[],200000).prompt).not.toContain('columns');
  expect(reviewProjection(frames,[],4000).prompt).not.toContain('sameAs');
});

it('lets repeated views pay for their own base screen without shortening unrelated evidence',()=>{
  const repeat=Array.from({length:6},(_,i)=>screen('E'+i,i%2?'on':'off'));
  const files=Array.from({length:7},(_,i)=>({id:'F'+i,kind:'diff' as const,label:'module',log:'x'.repeat(15000),ok:true}));
  const rows=[...repeat,...files];
  const cap=30000;
  const before=reviewProjection([...repeat.map((r,i)=>({...r,entry:i+'.html'})),...files],[],cap);
  const after=reviewProjection(rows,[],cap);
  const packed=JSON.parse(after.prompt), full=JSON.parse(before.prompt);
  expect(packed[0].log).toBe(repeat[0].log);
  expect(packed.slice(1,6).every((e:{log:string})=>JSON.parse(e.log).evalResult.controls.sameAs==='E0')).toBe(true);
  for(let j=6;j<packed.length;j++)expect(packed[j].log.length).toBeGreaterThanOrEqual(full[j].log.length);
  const tokens=packed.reduce((n:number,e:{log:string})=>n+e.log.length*.35,0);
  expect(tokens).toBeLessThanOrEqual(cap*.4);
});

it('references exact visible text prefixes only, with independent omission counts and no split Unicode',()=>{
  const base='👨🏽‍💻\n'+'visible\n'.repeat(240);
  const rows=[base,base.slice(0,-17),base.slice(0,-17)+'!',base.slice(0,-21)].map((text,i)=>{
    const row=screen('E'+i,'on','desk.html',i===3?800:1200);
    const data=JSON.parse(row.log);
    data.evalResult.body=text;
    data.omittedText=i*40;
    row.log=JSON.stringify(data);
    return row;
  });
  const visible=JSON.parse(reviewProjection(rows,[],200000).prompt).map((e:{log:string})=>JSON.parse(e.log));
  const prefix=visible[1].evalResult.body;
  expect(prefix).toEqual({prefixOf:'E0',characters:Array.from(base.slice(0,-17)).length});
  expect(Array.from(base).slice(0,prefix.characters).join('')).toBe(base.slice(0,-17));
  expect(visible[1].omittedText).toBe(40);
  expect(visible[2].evalResult.body).toBe(base.slice(0,-17)+'!');
  expect(visible[3].evalResult.body).toBe(base.slice(0,-21));
  expect(reviewProjection(rows,[],1000).prompt).not.toContain('prefixOf');
});
