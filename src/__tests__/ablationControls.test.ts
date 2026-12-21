// @vitest-environment node
import {expect,it} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {publicScope,singleScope,parsePublicScope} from '../../server/singleControl';

it('accepts public single-session creation only in an empty workspace with explicit source and test targets',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-public-'));
  try{
    const targets=['start.js','log.test.js'];
    const request='新建 start.js 和 log.test.js。运行 node --test。';
    const plan=publicScope(request,dir,'node --test',targets);
    expect(plan.fresh).toBe(true);
    expect(singleScope(plan,request,dir).checks.map(c=>c.kind==='diff'?c.operation:c.kind)).toEqual(['create','create','command']);
    expect(()=>publicScope(request,dir,'node --test',['start.js'])).toThrow();
    expect(()=>publicScope(request,dir,'node --test',['log.test.js'])).toThrow();
    expect(()=>publicScope(request,dir,'node --test',['start.js','other.test.js'])).toThrow();
    expect(()=>parsePublicScope({...plan,fresh:false})).toThrow();
    fs.writeFileSync(path.join(dir,'log.test.js'),'throw Error()');
    expect(()=>singleScope(plan,request,dir)).toThrow();
    fs.writeFileSync(path.join(dir,'start.js'),'');
    expect(()=>publicScope(request,dir,'node --test',targets)).toThrow();
  }finally{fs.rmSync(dir,{recursive:true,force:true})}
});

it.runIf(process.platform==='darwin')('measures a single session, an editor, independent copies and a collaborating team under identical host limits',async()=>{
  const {runAblation}=await import('../../scripts/evaluation/ablations');
  const control=await runAblation('single');
  expect(control.output.verified,JSON.stringify(control.output)).toBe(true);
  expect(control.output.sessions).toBe(1);
  for(const arm of ['one','independent','product'] as const){
    const row=await runAblation(arm);
    expect(row.record.request).toEqual(control.record.request);
    expect(row.record.base).toEqual(control.record.base);
    expect(row.output.verified,JSON.stringify(row.output)).toBe(true);
    expect(row.output.sessions).toBe(arm==='one'?1:arm==='independent'?2:4);
    expect(row.output.actionSet.includes('team_note')).toBe(arm==='product');
    expect(row.output.actionSet.includes('team_message')).toBe(arm==='product');
    expect(row.output.actionSet.includes('team_claim')).toBe(arm==='product');
    expect(row.output.mode).toBe(arm==='one'?'standard':arm==='independent'?'compete':'cooperate');
  }
},60000);
