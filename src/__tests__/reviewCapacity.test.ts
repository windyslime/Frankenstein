import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { collectEvidence } from '../../server/verification';
import { reviewProjection } from '../../server/context';
import { Snapshots } from '../../server/snapshots';
import type { ToolExecutionContext } from '../../server/tools';
import { supportsCheck } from '../../server/proof';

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
