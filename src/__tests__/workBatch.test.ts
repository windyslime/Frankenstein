// @vitest-environment node
import { expect, it } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { runWorkBatch, type UnitRevision } from '../../server/workBatch';

const units=[1,2,3,4].map(i=>({id:'piece-'+i,inputHash:'source-'+i}));
const start={units,workers:2,maxAttempts:2,signal:new AbortController().signal,
  inspect:async()=>({value:'ok',settled:true}),store:()=>{}};

it('takes the next untouched unit as soon as one slot opens and reuses feedback only for its unit',async()=>{
  let slots=0,high=0;
  const trace:string[]=[];
  const result=await runWorkBatch({...start,
    async inspect(unit,attempt,prior) {
      ++slots; high=Math.max(high,slots);
      trace.push(unit.id+'/'+attempt);
      expect(prior.at(-1)?.value).toBe(attempt>1?unit.id:undefined);
      await delay(unit.id==='piece-1'?40:1);
      --slots;
      return {value:unit.id,settled:unit.id!=='piece-2'||attempt===2};
    }});
  expect(high).toBe(2);
  expect(trace).toEqual(['piece-1/1','piece-2/1','piece-3/1','piece-4/1','piece-2/2']);
  expect(result.get('piece-1')).toHaveLength(1);
  expect(result.get('piece-2')).toHaveLength(2);
});

it('keeps completed revisions on resume, never accepts source drift or skips an attempt',async()=>{
  const stored:UnitRevision<string>[]=[];
  await runWorkBatch({...start, store:r=>stored.push(r)});
  let count=0;
  const resume=(history:typeof stored)=>runWorkBatch({...start,history,
    inspect:async()=>{count++;return {value:'ok',settled:true};}});
  await resume(stored.slice(1));
  expect(count).toBe(1);
  await expect(resume([{...stored[0],inputHash:'new'}])).rejects.toThrow();
  await expect(resume([stored[0],stored[0]])).rejects.toThrow();
  await expect(resume([{...stored[0],attempt:2}])).rejects.toThrow();
  await expect(resume([stored[0],{...stored[0],attempt:2}])).rejects.toThrow();
  expect(count).toBe(1);
});

it('rejects conflicting registrations and never stores a reply after the cutoff',async()=>{
  for(const bad of [{units:[units[0],units[0]]},{workers:0},{maxAttempts:0}]){
    await expect(runWorkBatch({...start,...bad})).rejects.toThrow();
  }
  let count=0;
  let open=true;
  await runWorkBatch({...start,workers:1,open:()=>open,
    inspect:async()=>{open=false;return {value:'late',settled:true};},
    store:()=>{count++}});
  expect(count).toBe(0);
});

it('settles in-flight jobs and propagates unknown outcomes before dispatching further work',async()=>{
  const abort=new AbortController();
  const calls:string[]=[];
  let done=false;
  await expect(runWorkBatch({...start,signal:abort.signal,async inspect(unit){
    calls.push(unit.id);
    if(calls.length===1)throw Error('unknown');
    await delay(8);done=true;return {settled:false,value:'pending'};
  }})).rejects.toThrow('unknown');
  expect(done).toBe(true);
  expect(calls).toHaveLength(2);
});
