// @vitest-environment node
import {it,expect} from 'vitest';

it.runIf(process.platform==='darwin')('learns a read-only diagnostic from two shipped repairs and ignores it during an isolated first run',async()=>{
  const {transferControl}=await import('../../scripts/evaluation/transferControl');
  const {first,second,cold,warm}=await transferControl();
  for(const run of [first,second,cold,warm]){
    expect(run.output,JSON.stringify(run.output)).toMatchObject({delivered:true,otherProject:false,passed:true});
    expect(run.record).toMatchObject({unknown:0,confirmedDefects:1,repaired:1});
  }
  expect(first.output.learned).toEqual({state:'candidate',successes:1});
  expect(first.output.at).toEqual({file:'mass.js',line:1,owner:'module'});
  expect(warm.output.at).toEqual({file:'train.js',line:1,owner:'module'});
  expect(second.output.learned).toEqual({state:'verified',successes:2});
  expect(cold.output.learned).toEqual(second.output.learned);
  expect(cold.output.used).toEqual([]);
  expect(cold.output.actions).toEqual(['fail','search','read','fix']);
  expect(warm.output.used).toEqual(['unbound']);
  expect(warm.output.actions).toEqual(['fail','read','fix']);
  expect(warm.record.request).toEqual(cold.record.request);
  expect(warm.record.base).toEqual(cold.record.base);
  expect(warm.record.published).toEqual(cold.record.published);
  expect(warm.record.calls).toBe(cold.record.calls-1);
},60000);
