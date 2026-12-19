// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { validateManifest, type ShardManifest } from '../../scripts/swe-verified/sampler';
import { containerVerifier, validateVerifyRequest, verifyWorkerCopy } from '../../scripts/evaluation/container';
import { fingerprint, seal, openSeal, sha256 } from '../../scripts/evaluation/integrity';
import { compatibleShards, dispatchTrial, readAttempt, cachedTrial, gradeAttempt, saveAttempt, type Attempt } from '../../scripts/swe-verified/trials';

let dir:string;
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'eval-check-'));});
afterEach(()=>rmSync(dir,{recursive:true,force:true}));

it('matches every pre-registered field even in legacy manifests that only signed IDs',()=>{
  const body={shard:'shard-a' as const,seed:'fixed',repoQuotas:{test:1},excludedControlId:'calibration',
    entries:[{instance_id:'demo__1',repo:'demo',version:'1',base_commit:'abcd'}],count:1,
    createdAt:'2026-10-01T00:00:00.000Z',datasetSha256:'d'.repeat(64)};
  const full:ShardManifest={...body,manifestSha256:fingerprint(body)};
  const legacy={...body,manifestSha256:sha256(JSON.stringify(['demo__1']))};
  expect(validateManifest(legacy,full)).toEqual(legacy);
  expect(validateManifest(full,full)).toEqual(full);
  expect(()=>validateManifest({...legacy,datasetSha256:'e'.repeat(64)},full)).toThrow();
  expect(()=>validateManifest({...legacy,entries:[{...body.entries[0],base_commit:'other'}]},full)).toThrow();
  expect(()=>validateManifest({...full,manifestSha256:''},full)).toThrow();
});

it('keeps the submitted patch ungraded on infrastructure failure and rejects replays with different inputs or logs',()=>{
  const patch='test-patch-for-harness';
  const key={shard:'shard-a',mode:'solo-m4' as const,instance_id:'test__1',trial:1,profile:'fixed'};
  const attempt:Attempt={...key,patchBytes:patch.length,patchHash:sha256(patch),image:'sha256:'+'1'.repeat(64),
    repo:'test',version:'1',start:'',end:'',durationSec:1,tokens:1,spentCny:0,costUnknown:true,reworkWaves:0,
    arenaSelectedB:false,taskState:'PartiallyCompleted',modelsUsed:[]};
  expect(() => saveAttempt(dir,attempt,patch)).toThrow();
  dispatchTrial(dir, key, attempt.image);
  expect(() => dispatchTrial(dir, key, attempt.image)).toThrow();
  saveAttempt(dir,attempt,patch);
  expect(()=>gradeAttempt(dir,key,()=>{throw new Error('grader offline');})).toThrow(/未完成/);
  expect(cachedTrial(dir,key)).toBeUndefined();
  expect(()=>saveAttempt(dir,attempt,patch)).toThrow();
  const grade=gradeAttempt(dir,key,(id,image,patchFile)=>{
    expect(readFileSync(patchFile!,'utf8')).toBe(patch);
    const observed={instance_id:id,image,patch_exists:true,patch_successfully_applied:true,
      f2p_pass:0,f2p_fail:1,p2p_fail:0,p2p_pass:1,resolved:false,score:0 as const};
    writeFileSync(join(dir,'eval_report.json'),JSON.stringify(observed));
    writeFileSync(join(dir,'verifier.log'),'Failed one case');
    return observed;
  });
  expect(cachedTrial(dir,key)).toEqual(grade);
  expect(()=>cachedTrial(dir,{...key,profile:'different'})).toThrow();
  writeFileSync(join(dir,'verifier.log'),'changed');
  expect(()=>cachedTrial(dir,key)).toThrow();
  writeFileSync(join(dir,'model.patch'),'changed');
  expect(()=>cachedTrial(dir,key)).toThrow();
});

it('requires an immutable configuration and a verifier-owned directory',()=>{
  const file=join(dir,'frozen.json');
  seal(file,{a:1,b:2});
  expect(()=>seal(file,{a:2})).toThrow();
  expect(openSeal(file)).toEqual({a:1,b:2});
  writeFileSync(file,JSON.stringify({hash:'not-matching',value:{a:1,b:2}}));
  expect(()=>openSeal(file)).toThrow();
  expect(validateVerifyRequest({directory:'/tmp/frankenstein-X83P29/../../etc',command:'ls',workdir:'/app',timeoutMs:1})).toBe(false);
});

it.runIf(process.env.FRANKENSTEIN_REAL_DOCKER==='1')('uses a fresh offline image, copies only the worker snapshot and reaps a timed-out sandbox',async()=>{
  const image=process.env.FRANKENSTEIN_TEST_IMAGE || 'alpine:latest';
  const run=containerVerifier(image,{shell:'/bin/sh'});
  const signal=new AbortController().signal;
  writeFileSync(join(dir,'example'),'isolated');
  const result=await run('cat example && test ! -e /sys/class/net/eth0 && test -z "$SWEV_WB_KEY" && touch /tmp/once',dir,12000,signal);
  expect(result.exitCode,result.lines.join(' ')).toBe(0);
  expect(result.lines.join(' ')).toContain('isolated');
  expect((await run('test ! -e /tmp/once',dir,12000,signal)).exitCode).toBe(0);
  expect((await run('sleep 20',dir,1200,signal)).exitCode).toBe(124);
  const docker=(...args:string[])=>execFileSync('docker',args,{encoding:'utf8',timeout:15000}).trim();
  expect(docker('ps','--filter','name=frank-check-','--format','{{.ID}}')).toBe('');
  const id=docker('run','--pull=never','--network=none','--rm','-d','--entrypoint=/bin/sh',image,'-c','exec sleep 80');
  const directory='/tmp/frankenstein-abc123/00000000-1234-1234-1234-000000000000';
  try {
    docker('exec',id,'mkdir','-p',directory);
    docker('cp',join(dir,'example'),id+':'+directory+'/example');
    const request={directory,command:'cat example && touch scratch',timeoutMs:12_000,workdir:'/testbed'};
    const copy=await verifyWorkerCopy(id,image,request,signal,{shell:'/bin/sh'});
    expect(copy.exitCode,copy.lines.join(' ')).toBe(0);
    expect(copy.lines.join(' ')).toContain('isolated');
    docker('exec',id,'test','!','-e',directory+'/scratch');
  } finally { docker('rm','-f',id); }
},60000);

it('rejects inconsistent image pins, byte counts and incompatible shard versions', () => {
  const key = { shard: 'shard-a', mode: 'frankenstein' as const, instance_id: 'demo__1', trial: 1, profile: 'frozen' };
  const image = 'sha256:' + 'a'.repeat(64);
  dispatchTrial(dir, key, image);
  const attempt = { ...key, image, patchHash: sha256('交付物'), patchBytes: 3 };
  seal(join(dir, 'attempt.json'), attempt);
  writeFileSync(join(dir, 'model.patch'), '交付物');
  expect(() => readAttempt(dir, key)).toThrow(/补丁/);
  rmSync(join(dir, 'attempt.json'));
  seal(join(dir, 'attempt.json'), { ...attempt, image: 'sha256:' + 'b'.repeat(64), patchBytes: 9 });
  expect(() => readAttempt(dir, key)).toThrow(/派发/);
  const a = { shard: 'shard-a', manifest: [], limit: 3, hashes: { src: 'frozen' } };
  const b = { ...a, shard: 'holdout-b', manifest: ['other'] };
  expect(compatibleShards(a, b)).toBe(true);
  expect(compatibleShards(a, { ...b, limit: 4 })).toBe(false);
  expect(compatibleShards(a, { ...b, hashes: { src: 'next' } })).toBe(false);
});
