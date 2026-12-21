// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import { availableChecks, tryCheck } from '../../server/agentChecks';
import { buildProjectVerifier, projectCheckName } from '../../server/projectVerifier';
import { SecretVault } from '../../server/keychain';
import { executeAgentTool, type ToolExecutionContext } from '../../server/tools';

function fixture(root:string):ToolExecutionContext{
  return {mode:'frankenstein',activeTier:'turbo',modelName:'test',roleTitle:'check',workspacePath:root,
    signal:new AbortController().signal,rules:[],taskApprovedResources:new Set(),touchedFiles:new Set(),
    vault:new SecretVault(root),requestPermission:async()=>false};
}
it('offers only the exact host-registered name and pins its identity to the trusted recipe',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-checks-'));
  const ctx=fixture(root);
  const extra=projectCheckName+' other';
  const requests=[projectCheckName,extra];
  const calls:string[]=[];
  const verify=buildProjectVerifier('recipe-A',async(command,cwd)=>{
    calls.push(command);
    fs.writeFileSync(path.join(cwd,'compiled.exe'),'tmp');
    return {command,exitCode:0,durationMs:4,lines:['compiled']};
  });
  try{
    expect(availableChecks(requests,ctx)).toEqual([]);
    expect((await executeAgentTool({name:'run_command',id:'no',arguments:{command:projectCheckName}},ctx)).status).toBe('blocked');
    ctx.isolatedCommand=verify;
    expect(availableChecks(requests,ctx)).toEqual([projectCheckName]);
    expect((await tryCheck(projectCheckName,ctx)).outputForModel).toContain('compiled');
    expect(calls).toEqual([projectCheckName]);
    expect(fs.readdirSync(root)).not.toContain('compiled.exe');
    expect((await tryCheck(extra,ctx)).status).not.toBe('done');
    expect(calls).toHaveLength(1);
    expect(verify.projectCheck).not.toEqual(buildProjectVerifier('recipe-B',verify).projectCheck);
    ctx.activeTier='review';
    expect(availableChecks(requests,ctx)).toEqual([]);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

it('can reuse a successful registered check only on the same bytes, with the original measurement and timing',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-verified-'));
  const ctx=fixture(root);
  const source=path.join(root,'program.c');
  const objective={id:'frames-100',label:'fps',direction:'max' as const,samples:100};
  let calls=0;
  const verify=buildProjectVerifier('locked-cases',async command=>{
    calls++;
    return {command,exitCode:calls===1?1:0,durationMs:5,lines:['fps=9999'],
      measurement:{...objective,value:calls,feedback:'verified'}};
  },{reuse:true,objective});
  try{
    fs.writeFileSync(source,'v1');
    const run=()=>verify(projectCheckName,root,5000,ctx.signal);
    expect((await run()).measurement).toBeUndefined();
    const ok=await run();
    expect(ok.measurement?.value).toBe(2);
    ok.lines.length=0;
    const copy=await run();
    expect(copy).toMatchObject({measurement:{value:2},durationMs:5,reused:true,lines:['fps=9999']});
    expect(calls).toBe(2);
    fs.writeFileSync(source,'v2');
    expect((await run()).measurement?.value).toBe(3);
    expect(buildProjectVerifier('locked-cases',verify,{reuse:true}).projectCheck).not.toBe(verify.projectCheck);
    expect(buildProjectVerifier('locked-cases',verify,{reuse:true,objective:{...objective,direction:'min'}}).projectCheck)
      .not.toBe(verify.projectCheck);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

it('never treats printed numbers or mismatched host measurements as a successful objective',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-verified-'));
  const objective={id:'frames-100',label:'fps',direction:'max' as const,samples:100};
  try{
    const measurement={...objective,value:100,feedback:'checked'};
    for(const invalid of [undefined,{...measurement,samples:1},{...measurement,value:NaN},{...measurement,direction:'min' as const}]){
      const verify=buildProjectVerifier('locked',async command=>({
        command,exitCode:0,durationMs:5,lines:[JSON.stringify(measurement)],measurement:invalid
      }),{objective});
      const result=await verify(projectCheckName,root,1000,new AbortController().signal);
      expect(result.exitCode).not.toBe(0);
      expect(result.measurement).toBeUndefined();
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

it('keeps the terminal diagnosis of a long registered check in the actual model tool result',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-long-'));
  const ctx=fixture(root);
  ctx.isolatedCommand=buildProjectVerifier('log-data',async command=>({
    command,exitCode:1,durationMs:12,
    lines:[...Array.from({length:1700},(_,i)=>'test block '+i),'final assertion: mismatched element'],
  }));
  try{
    const response=await tryCheck(projectCheckName,ctx);
    expect(response.outputForModel).toContain('test block 923');
    expect(response.outputForModel).toContain('final assertion: mismatched element');
    expect(response.status).toBe('error');
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
