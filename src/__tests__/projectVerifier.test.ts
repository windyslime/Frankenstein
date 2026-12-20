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
