// @vitest-environment node
import {expect,it} from 'vitest';
import {summarize,telemetry,type TrialSet,type TrialOutcome,type Telemetry} from '../../scripts/evaluation/paired/development';
import {digest} from '../../server/runStore';
import {newBoard} from '../../server/lifecycle';
import {INITIAL_TASKS} from './initialTasks';
import {recordTrials} from '../../server/engineeringEvidence';
import type {TaskRecord} from '../types/domain';

const profile=digest('platform-equivalent'),matched=digest('frozen-solver-resources');
const plan:TrialSet={version:'dev.v1',split:'development',baseline:'one',treatment:'team',profile,matched,
  cases:['a','b','c','d'].map((id,i)=>({id,repository:digest('r'+id),family:digest('f'+id),
    category:'repository',difficulty:i<2?'easy':'hard',prompt:digest(id),base:digest('b'+id)}))};
function sample(id:string,arm:string,published:boolean,qualified:boolean|null,ms:number):TrialOutcome{
  const t:Telemetry={run:digest([id,arm]),request:digest(id),base:digest('b'+id),inputCount:1,
    state:published?'Completed':'Failed',ms,calls:3,tokens:200,cost:arm==='team'&&id==='b'?null:0,unknown:0,
    checks:2,repaired:1,confirmedDefects:2,repairVersions:1,repeatedReviews:1,regressions:1,
    repeatedDispatches:1,conflicts:1,takeovers:2,completedTakeovers:1,interfaceChanges:2,
    candidates:[{revision:digest('a'),passed:published},{revision:digest('b'),passed:false}],
    choice:digest('a'),published:published?digest('a'):null};
  return {id,arm,profile,matched,telemetry:t,help:0,
    external:{independent:true,frozen:true,delivered:published?{passed:qualified,score:qualified?79:null}:null,
      candidates:[{revision:digest('a'),passed:true,score:81},{revision:digest('b'),passed:true,score:94}]}};
}
it('keeps denominators, distinguishes selection loss, false rejection and delivery, and pairs within each difficulty',()=>{
  const series=[sample('a','one',false,null,10),sample('a','team',true,true,5),
    sample('b','one',true,true,12),sample('b','team',true,false,18),sample('c','one',true,true,20)];
  const report=summarize(plan,series);
  expect(report.total).toMatchObject({assigned:4,comparable:2,gains:1,harms:1,missing:2});
  expect(report.byDifficulty.easy).toMatchObject({assigned:2,comparable:2,medianMs:0.5,p95Ms:6});
  expect(report.byDifficulty.hard.comparable).toBe(0);
  expect(report.arms.team).toMatchObject({delivered:2,qualified:1,unknownCosts:1,selectionLoss:13,
    falseRelease:1,repairRate:.5,takeoverRate:.5,publishedLoss:2});
  expect(report.arms.one.falseBlock).toBe(1);
  expect(report.arms.one.coverage).toBe(.75);
  expect(report.unavailable.map(r=>r.id)).toEqual(['c','d']);
  expect(report.arms.team.cost).toBeNull();
});
it('rejects duplicated, foreign, mismatched and retrospective comparisons; never counts undisclosed grades as zero',()=>{
  const good=sample('a','team',true,null,5);
  expect(summarize(plan,[good]).arms.team).toMatchObject({qualified:0,known:0,selectionLoss:13,publishedLoss:null});
  for(const bad of [[good,good],[{...good,profile:digest('new')}],[{...good,arm:'unknown'}],
    [{...good,external:{...good.external!,independent:false}}],[{...good,external:{...good.external!,frozen:false}}],
    [{...good,telemetry:{...good.telemetry,choice:digest('other')}}]])
    expect(()=>summarize(plan,bad)).toThrow();
  expect(()=>summarize({...plan,split:'holdout' as never},[good])).toThrow();
  const incomplete=structuredClone(good);incomplete.external!.candidates.pop();
  expect(summarize(plan,[incomplete]).arms.team.selectionLoss).toBeNull();
});
it('derives repair evidence and redacts raw prompts, private logs and local paths before export',()=>{
  const t:TaskRecord={...structuredClone(INITIAL_TASKS[0]),running:false,ledger:[],stream:[],delivery:undefined};
  t.runtime=newBoard(t,'private-id','/local/home',digest('start'));
  const b=t.runtime;
  b.state='Failed';
  const e={id:'E1',label:'run',kind:'command' as const,command:'node --test',log:'secret-location',ok:false};
  recordTrials(b,'bad','baseline',[e],'work');
  recordTrials(b,'new','acceptance',[{...e,ok:true}],'work');
  const metrics=telemetry(t,['model/example']);
  expect(metrics).toMatchObject({unknown:1,cost:null,confirmedDefects:1,repaired:1,repairVersions:1});
  expect(JSON.stringify(metrics)).not.toMatch(/private-id|secret-location|local\/home/);
});
