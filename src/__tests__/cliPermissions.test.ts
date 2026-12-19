// @vitest-environment node
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { parseRun, permissionQueue } from '../../bin/runOptions';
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

it('only accepts explicit well-formed policy and workspace options',()=>{
  expect(parseRun([' draft ','--workspace','project dir','--policy=review'])).toEqual({
    prompt:'draft',workspace:'project dir',policy:'review',
  });
  for(const args of [[],['--policy','review'],['x','--policy'],['x','--policy','typo'],['x','--policy','--workspace','x'],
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
