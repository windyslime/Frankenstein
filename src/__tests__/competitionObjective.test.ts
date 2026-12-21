import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AcceptanceCheck, Delivery, Evidence } from '../types/domain';
import { tournament } from '../../server/tournament';
import { qualifies } from '../../server/evidence';
import { experimentAdvice } from '../../server/competitionPlanning';
import { objectFrom } from '../../server/delivery';
import { objectiveSettings, plannedEditEffort, type CompetitionObjective } from '../../server/competitionObjective';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function experiment(scores: number[], fail: string[] = []) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-objective-'));
  dirs.push(workspace);
  const delivery: Delivery = { mode: 'compete', strategy: 'parallel', tier: 'auto',
    maxWaves: scores.length / 2, candidates: [] };
  const criteria: AcceptanceCheck[] = [{ id:'A', text:'通过验证', met:false, requires:'command' }];
  const calls: { key: string; base?: string; feedback: string }[] = [];
  const read = (dir: string) => fs.readFileSync(path.join(dir, 'answer'), 'utf8');
  const objective: CompetitionObjective = {
    id:'fixed-v1', label:'胜率', direction:'max', command:'trusted', samples:16,
    measure: vi.fn(async ({dir, revision}) => ({
      revision, id:'fixed-v1', samples:16, value:scores[calls.findIndex(c => c.key === read(dir))],
      feedback:'诊断-' + read(dir),
    })),
  };
  const replan = vi.fn(async (_feedback: string) => '尝试两条不同路线');
  const run = (enabled = true, recovery?: Parameters<typeof tournament>[0]['recovery']) => tournament({
    recovery,
    workspace, criteria, delivery, objective:enabled ? objective : undefined, signal:new AbortController().signal,
    checkpoint: async () => {}, progress: () => {}, exhausted: () => false, redact:String, replan,
    work: async (dir, side, feedback, _document, wave) => {
      const key = wave + '-' + side;
      calls.push({ key, base:fs.existsSync(path.join(dir,'answer')) ? read(dir) : undefined, feedback });
      fs.writeFileSync(path.join(dir,'answer'),key);
      return { dir, authors:[side] };
    },
    verify: async () => [{ id:'E1', kind:'command', label:'test', ok:true, command:'trusted',
      exitCode:0, log:'{"score":100000,"winner":"main"}' } as Evidence],
    review: async ({dir}) => {
      const passed = !fail.includes(read(dir));
      const score = read(dir).endsWith('main') ? 99 : 10;
      return { passed, score, blockers:passed ? [] : ['规则不满足'],
        checks:[{...criteria[0], met:passed, status:passed ? 'passed' : 'failed', evidence:['E1']}] };
    },
  });
  return { objective, delivery, workspace, calls, criteria, replan, run, answer:() => read(workspace) };
}

it('keeps searching after acceptance, shares verified comparisons and publishes only the best revision', async () => {
  const e = experiment([2,6,9,4,1,3]);
  const result = await e.run();
  expect(e.calls.map(c => c.base)).toEqual([undefined, undefined,'1-secondary','1-secondary','2-main','2-main']);
  expect(e.answer()).toBe('2-main');
  expect(e.replan).toHaveBeenCalledTimes(2);
  for (const c of e.calls.slice(2,4)) {
    expect(c.feedback).toContain('诊断-1-main');
    expect(c.feedback).toContain('诊断-1-secondary');
    expect(c.feedback).not.toContain('100000');
  }
  expect(result?.report.parents).toEqual([e.delivery.candidates[1].id]);
  expect(qualifies(result!.report,e.criteria,1)).toBe(true);
  const metric = result!.report.evidence[0].measurement!;
  expect(metric).toMatchObject({id:'fixed-v1', value:9, samples:16});
  metric.value++;
  expect(qualifies(result!.report,e.criteria,1)).toBe(false);
});

it('rejects an invalid high scorer, holds ties, and honors the improvement patience limit', async () => {
  const e = experiment([1,5,5,100,9,11], ['2-secondary']);
  e.objective.patience = 1;
  await e.run();
  expect(e.answer()).toBe('1-secondary');
  expect(e.calls).toHaveLength(4);
  expect(e.delivery.published).toBe(true);
});

it('minimizes when configured and only tests the target after finishing both lanes', async () => {
  const e = experiment([8,7,3,2,1,0]);
  e.objective.direction = 'min';
  e.objective.target = 3;
  await e.run();
  expect(e.answer()).toBe('2-secondary');
  expect(e.calls).toHaveLength(4);
});

it('keeps a qualified result when there is no time to start another wave', async () => {
  const e = experiment([1,5,9,11]);
  e.objective.canStartNext = () => false;
  await e.run();
  expect(e.answer()).toBe('1-secondary');
  expect(e.replan).not.toHaveBeenCalled();
});

it.each([{samples:10},{id:'other'}, {revision:'other'}, {value:NaN}, {value:Infinity}])(
  'does not accept a mismatched or nonfinite host measurement %o', async mismatch => {
    const e = experiment([1,2]);
    e.objective.measure = async ({revision}) => ({revision,id:'fixed-v1',samples:16,value:7,feedback:'',...mismatch});
    await e.run();
    expect(e.delivery.published).not.toBe(true);
    expect(fs.existsSync(path.join(e.workspace,'answer'))).toBe(false);
  },
);

it('never uses a metric if the trusted command is missing, despite a claimed score in stdout', async () => {
  const e = experiment([1,2]);
  e.objective.command = 'different';
  await e.run();
  expect(e.objective.measure).not.toHaveBeenCalled();
  expect(e.delivery.published).not.toBe(true);
});

it('preserves the ordinary acceptance path and its request count without a registered objective', async () => {
  const e = experiment([2,6,9,4]);
  await e.run(false);
  expect(e.answer()).toBe('1-main');
  expect(e.calls).toHaveLength(2);
  expect(e.objective.measure).not.toHaveBeenCalled();
});

it('restores a published winner without opening a paid round when the clock changes', async () => {
  const e = experiment([1,5,9,12]);
  e.objective.canStartNext = () => false;
  const winner = (await e.run())!;
  const { report, files } = winner;
  e.objective.canStartNext = vi.fn(() => true);
  const resumed = await e.run(true, {
    published: () => ({wave:1,lane:'secondary',through:1}),
    closedWave: () => undefined,
    load: () => ({cp:{candidateId:report.id},candidate:{dir:e.workspace,authors:['secondary']},
      report,files,evidence:report.evidence,parents:[]}),
    replanInput: () => '', publish: vi.fn(),
  } as unknown as import('../../server/recovery').Recovery);
  expect(e.objective.canStartNext).not.toHaveBeenCalled();
  expect(e.replan).not.toHaveBeenCalled();
  expect(e.objective.measure).toHaveBeenCalledTimes(2);
  expect(e.calls).toHaveLength(2);
  expect(resumed?.report.id).toBe(report.id);
  expect(e.answer()).toBe('1-secondary');
});

it('reserves quick implementation for an opt-in refinement after a qualified experiment', () => {
  const { objective }=experiment([2,1]);
  expect(plannedEditEffort(objective,2,true,'a concrete change')).toBeUndefined();
  objective.iterationEffort='low';
  expect(objectiveSettings(objective).iterationEffort).toBe('low');
  expect(plannedEditEffort(objective,1,true,'a concrete change')).toBeUndefined();
  expect(plannedEditEffort(objective,2,false,'a concrete change')).toBeUndefined();
  expect(plannedEditEffort(objective,2,true,undefined)).toBeUndefined();
  expect(plannedEditEffort(objective,2,true,'a concrete change')).toBe('low');
});

it('restores a better evaluated round after the next-round time gate closes', async () => {
  const e=experiment([2,4,8,7,12,13]);
  e.objective.canStartNext=wave=>wave<=2;
  const winner=await e.run();
  // Simulate interruption after review but before publication.
  fs.unlinkSync(path.join(e.workspace,'answer'));
  const history=e.delivery.candidates.splice(0);
  e.delivery.selected=undefined;
  e.delivery.published=false;
  e.calls.length=0;
  e.objective.canStartNext=vi.fn(()=>false);
  const restore={
    published:()=>undefined, startedWave:(wave:number)=>wave<=2,
    closedWave:()=>undefined, replanInput:()=>'', publish:vi.fn(),
    load:(pool:import('../../server/snapshots').Snapshots,wave:number,lane:string)=>{
      const report=history.find(r=>r.wave===wave && r.lane===lane);
      if(!report)throw Error('A new round started after the deadline');
      const dir=pool.fork();
      fs.writeFileSync(path.join(dir,'answer'),wave+'-'+lane);
      return {cp:{candidateId:report.id},candidate:{dir,authors:[lane]},
        report,files:report.files,evidence:report.evidence,parents:[]};
    },
  };
  const resumed=await e.run(true,restore as unknown as import('../../server/recovery').Recovery);
  expect(resumed?.report.id).toBe(winner?.report.id);
  expect(e.delivery.candidates).toHaveLength(4);
  expect(e.objective.canStartNext).toHaveBeenCalledExactlyOnceWith(3);
  expect(e.objective.measure).toHaveBeenCalledTimes(4);
  expect(e.calls).toHaveLength(0);
});

it('recovers one unambiguous advice object after prose without accepting verification or authority', () => {
  const raw='我先核对 step({}, {})。\n'+JSON.stringify({
    main:'first {}',secondary:'second',instruction:'compare results',commands:['unsafe'],passed:true,restartCompetition:true,
  });
  expect(experimentAdvice(raw)).toEqual({main:'first {}',secondary:'second',instruction:'compare results'});
  expect(objectFrom(raw)).toEqual({});
  expect(experimentAdvice('说明\n\u0060\u0060\u0060json\n{"instruction":"next"}\n\u0060\u0060\u0060')).toEqual({instruction:'next'});
  expect(experimentAdvice('{"main":"a"} {"secondary":"b"}')).toEqual({});
  expect(experimentAdvice('{"other":{"instruction":"ignore"}}')).toEqual({});
  expect(experimentAdvice('prefix {"main":"a"} more prose')).toEqual({});
  expect(experimentAdvice('{"main":[],"instruction":1,"passed":true}')).toEqual({});
});

it('never attributes five performance samples to one successful command or to a different host',async()=>{
  const {timedCompetition,measureObjective}=await import('../../server/competitionObjective');
  const {measureSeries,hardwareDigest}=await import('../../server/performanceSeries');
  const {createHash}=await import('node:crypto');
  const p={kind:'performance' as const,command:'node perf.js',file:'perf.js',
    maxMs:99,samples:5,warmups:1,expectedOutput:'170',statistic:'median' as const};
  const objective=timedCompetition('选最快方案',[{id:'C',met:false,text:'验证耗时',
    checks:[{id:'K1',kind:'assertion',probe:p}]}])!;
  expect(objective.samples).toBe(5);
  const evidence:Evidence={id:'E1',kind:'command',ok:true,command:p.command,exitCode:0,durationMs:1,label:'time',log:''};
  const apply=(e:Evidence)=>measureObjective(objective,[e],'.','revision',new AbortController().signal);
  await apply(evidence);
  expect(evidence.measurement).toBeUndefined();
  const sample=await measureSeries(p,async i=>({exitCode:0,elapsed:[500,4,3,1,7,2][i],rss:1024,
    output:createHash('sha256').update('170').digest('hex')}));
  const real={id:'E2',...sample} as Evidence;
  const other=structuredClone(real);
  other.observation!.series!.hardware=hardwareDigest().split('').reverse().join('');
  await apply(other);
  expect(other.measurement).toBeUndefined();
  await apply(real);
  expect(real.measurement).toMatchObject({value:3,samples:5});
});
