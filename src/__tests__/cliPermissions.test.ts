// @vitest-environment node
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { parseProviderAdd, parseRun, permissionQueue } from '../../bin/runOptions';
import { normalizeSecretKey } from '../../server/keychain';
import type { StreamItem } from '../types/domain';

function request(id:string):StreamItem {
  return {id,seq:1,kind:'permission',timestamp:'now',permission:{
    id,commandOrResource:'command '+id,roleTitle:'执行',modelName:'local',
    matchedRule:'operator',decision:'pending',expectedSideEffect:'write',scope:'once',
  }};
}

function terminal(interactive=true) {
  const input=new PassThrough();
  const output=new PassThrough();
  let printed='';
  output.on('data',chunk=>{ printed+=String(chunk); });
  const decisions:string[]=[];
  const update=permissionQueue(input,output,interactive,(id,value)=>decisions.push(id+'/'+value));
  return {input,decisions,update,text:()=>printed};
}

it('keeps gateway selection independent of the CLI display name',()=>{
  expect(parseProviderAdd(['WorkBuddy','https://example.test/v1']).gateway).toBeUndefined();
  const provider = parseProviderAdd(['团队 Alpha','http://127.0.0.1:5210/v1','--workbuddy']);
  expect(provider.gateway).toBe('workbuddy');
  expect(normalizeSecretKey(provider.apiKeyRef)).toBe(provider.id + '_API_KEY');
  const explicit = parseProviderAdd(['团队 Alpha','http://127.0.0.1:5210/v1','KEYCHAIN://TEAM_ALPHA']);
  expect(explicit.apiKeyRef).toBe('KEYCHAIN://TEAM_ALPHA');
  expect(()=>parseProviderAdd(['团队','http://127.0.0.1:5210/v1','KEYCHAIN://团队 Alpha'])).toThrow(/无效/);
  expect(()=>parseProviderAdd(['团队','http://127.0.0.1:5210/ui','--workbuddy'])).toThrow(/管理页/);
  expect(()=>parseProviderAdd(['团队','https://example.test/v1','--invalid'])).toThrow();
});

it('only accepts explicit well-formed policy and workspace options',()=>{
  expect(parseRun([' draft ','--workspace','project dir','--policy=review'])).toEqual({
    prompt:'draft',workspace:'project dir',policy:'review',
  });
  expect(parseRun(['draft','--provider','X1']).providerId).toBe('X1');
  for(const args of [[],['x','--provider='],['x','--provider','X1','--provider=X2'],['--policy','review'],['x','--policy'],['x','--policy','typo'],['x','--policy','--workspace','x'],
    ['x','--workspace='],['x','--policy=review','--policy','turbo'],['x','--workpace','y']])
    expect(()=>parseRun(args)).toThrow();
});

it('one terminal answer resolves only one of two pending permissions',async()=>{
  const t=terminal();
  const items=[request('first'),request('second')];
  const waiting=t.update(items);
  await t.update(items);
  expect(t.input.listenerCount('data')).toBe(1);
  expect(t.text()).not.toContain('command second');
  t.input.write('yes\n');
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(t.decisions).toEqual(['first/approved']);
  expect(t.text()).toContain('command second');
  t.input.write('\n');
  await waiting;
  await t.update(items);
  expect(t.decisions).toEqual(['first/approved','second/rejected']);
  expect(t.input.listenerCount('data')).toBe(0);
});

it('discards cancelled questions and denies outstanding requests on EOF',async()=>{
  const t=terminal();
  const waiting=t.update([request('old')]);
  await t.update([]);
  await waiting;
  expect(t.decisions).toEqual([]);
  expect(t.input.listenerCount('data')).toBe(0);
  const closing=t.update([request('first'),request('second')]);
  t.input.end();
  await closing;
  expect(t.decisions).toEqual(['first/rejected','second/rejected']);
  const batch=terminal(false);
  await batch.update([request('batch')]);
  expect(batch.decisions).toEqual(['batch/rejected']);
});

it('applies the same explicit token and wall limits to any CLI lane',()=>{
  expect(parseRun(['do','--tokens=170000','--timeout-ms','300000'])).toMatchObject({tokenLimit:170000,timeoutMs:300000});
  for(const opt of [['--tokens','0'],['--tokens','1e20'],['--timeout-ms=99'],['--timeout-ms=86400001'],['--tokens=1024','--tokens','1024']])
    expect(()=>parseRun(['do',...opt])).toThrow();
});

it('enrolls an explicit local CLI gateway under the locked free-channel key only',()=>{
  const local=parseProviderAdd(['本地','http://localhost:8317/v1','--workbuddy']);
  expect(local.id).toBe('workbuddy-gateway');
  expect(()=>parseProviderAdd(['远端','https://example.org/v1','--workbuddy'])).toThrow(/本机/);
  expect(parseProviderAdd(['WorkBuddy','http://localhost:8317/v1']).id).not.toBe(local.id);
});
