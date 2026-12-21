// @vitest-environment node
import {it,expect} from 'vitest';

it.runIf(process.platform==='darwin')('delivers after five distinct failed launches, inspecting each failure before changing the source',async()=>{
  const {revisionControl}=await import('../../scripts/evaluation/revisionControl');
  const run=await revisionControl();
  expect(run.output,JSON.stringify(run.output)).toMatchObject({passed:true,versions:6,delivered:true,
    observations:['trim','lower','spaces','slashes','dashes'],blockedPreviews:0,
    ownerSessions:1,negative:true});
  expect(run.record.inputCount).toBe(1);
  expect(run.record.published).toMatch(/^[0-9a-f]{64}$/);
  expect(run.record.unknown).toBe(0);
  expect(run.record).toMatchObject({confirmedDefects:1,repaired:1,repairVersions:1});
  expect(run.record.checks).toBeGreaterThanOrEqual(7);
  const trials=run.output.trials.filter(t=>t.phase==='preview');
  expect(trials.map(t=>t.code)).toEqual([1,1,1,1,1,0]);
  expect(trials.slice(0,5).map(t=>t.signal)).toEqual(run.output.observations);
  expect(new Set(trials.map(t=>t.revision)).size).toBe(6);
  expect(run.output.trials.some(t=>t.phase==='acceptance'&&t.code===0&&t.revision===run.record.published)).toBe(true);
},60000);
