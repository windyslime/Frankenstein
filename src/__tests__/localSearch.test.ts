// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { executeAgentTool, type ToolExecutionContext } from '../../server/tools';
import type { SecretVault } from '../../server/keychain';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';

const dirs:string[]=[];
afterEach(()=>dirs.splice(0).forEach(dir=>fs.rmSync(dir,{recursive:true,force:true})));
function searcher(){
  const workspacePath=fs.mkdtempSync(path.join(os.tmpdir(),'frank-lookup-'));
  dirs.push(workspacePath);
  fs.mkdirSync(path.join(workspacePath,'src'));
  fs.writeFileSync(path.join(workspacePath,'src/main.ts'),'word\n'+'x'.repeat(350)+' const render=true; comment\n');
  fs.writeFileSync(path.join(workspacePath,'src/other.ts'),'render();\n');
  fs.writeFileSync(path.join(workspacePath,'data.bin'),Buffer.from([0,1]));
  fs.writeFileSync(path.join(workspacePath,'.env'),'render');
  const context:ToolExecutionContext={workspacePath,mode:'frankenstein',roleTitle:'本地定位',modelName:'本地引擎',activeTier:'turbo',
    rules:INITIAL_POLICY_RULES,taskApprovedResources:new Set(),vault:{redact:(s:string)=>s.replaceAll('comment','removed')} as SecretVault,
    signal:new AbortController().signal,touchedFiles:new Set(),requestPermission:async()=>false};
  return (target:string,pattern='render')=>executeAgentTool({id:'search',name:'search_files',arguments:{path:target,pattern}},context);
}
it('finds an exact file with line numbers and surrounding text even on long lines',async()=>{
  const search=searcher();
  const single=await search('src/main.ts');
  expect(single.status).toBe('done');
  expect(single.outputForModel).toMatch(/src\/main\.ts:2: .*render=true; removed/);
  expect(single.outputForModel).not.toContain('other.ts');
  const directory=await search('src');
  expect(directory.outputForModel).toContain('src/other.ts:1: render');
  expect(directory.outputForModel).toContain('src/main.ts:2:');
  expect((await search('.','const\\s+RENDER')).detail).toContain('1');
});
it('distinguishes missing or skipped inputs from a genuine empty result',async()=>{
  const search=searcher();
  expect((await search('gone.ts')).status).toBe('error');
  expect((await search('data.bin')).status).toBe('error');
  expect((await search('.env')).status).toBe('blocked');
  expect((await search('src/main.ts','absent')).status).toBe('done');
  expect((await search('src/main.ts','absent')).detail).toContain('0');
});
