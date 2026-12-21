// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {Snapshots} from '../../server/snapshots';
import {refineBuild,readFindings,minimumReworkTime} from '../../server/projectIntegration';
import type {Candidate} from '../../server/tournament';

const close:(()=>void)[]=[];
afterEach(()=>{for(const fn of close.splice(0))fn();});
const read=(c:Candidate)=>fs.readFileSync(path.join(c.dir,'app.js'),'utf8');
function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'integrate-'));
  const pool=new Snapshots(root);
  close.push(()=>{pool.close();fs.rmSync(root,{force:true,recursive:true});});
  const initial={dir:pool.fork(),authors:['writer'],authorIds:['model'],operations:['app.js']};
  fs.writeFileSync(path.join(initial.dir,'app.js'),'v0');
  fs.writeFileSync(path.join(initial.dir,'helper.js'),'constant');
  const inspected:string[]=[];
  const options={
    pool,initial,files:['app.js','helper.js'],rounds:4,
    ready:async()=>{},admit:()=>true,
    observe:async(c:Candidate)=>{
      inspected.push(read(c));
      return {failures:read(c)==='v0'?1:0,feedback:read(c)==='v0'?'call mismatch':'',blocking:0};
    },
    edit:async(dir:string,feedback:string,i:number)=>{
      fs.writeFileSync(path.join(dir,'app.js'),'v'+i);
      return {dir,authors:['integrator'],authorIds:['other'],operations:[feedback]};
    },
  };
  return {options,pool,inspected,initial};
}

it('repairs a complete merged tree and retests the changed revision without touching a passing sibling',async()=>{
  const {options,inspected,initial}=fixture();
  const result=await refineBuild(options);
  expect(inspected).toEqual(['v0','v1']);
  expect(read(initial)).toBe('v0');
  expect(read(result)).toBe('v1');
  expect(fs.readFileSync(path.join(result.dir,'helper.js'),'utf8')).toBe('constant');
  expect(result.authors).toEqual(['writer','integrator']);
  expect(result.authorIds).toEqual(['model','other']);
  expect(result.operations).toEqual(['app.js','call mismatch']);
});

it('keeps the last working revision if a refinement breaks the build',async()=>{
  const {options}=fixture();
  const result=await refineBuild({...options,rounds:1,observe:async c=>({
    failures:read(c)==='v1'?1:0,blocking:0,feedback:'polish'
  })});
  expect(read(result)).toBe('v0');
});

it('retains the verified version on a cycle and does not do unpaid work after a budget stop',async()=>{
  const {options,inspected}=fixture();
  const result=await refineBuild({...options,edit:async dir=>({dir,authors:[]})});
  expect(read(result)).toBe('v0');
  expect(inspected).toEqual(['v0']);
  await refineBuild({...options,admit:()=>false});
  expect(inspected).toEqual(['v0']);
});

it('rejects scope changes including deleted files, even in a repair',async()=>{
  for(const file of ['app.js','other.js']){
    const {options}=fixture();
    await expect(refineBuild({...options,edit:async dir=>{
      const target=path.join(dir,file);
      if(file==='app.js')fs.unlinkSync(target);else fs.writeFileSync(target,'stray');
      return {dir,authors:[]};
    }})).rejects.toThrow(/范围|删除/);
  }
});

it('uses only concrete, scoped review findings as advice, never as a release verdict',()=>{
  const issue={files:['app.js'],level:'blocking',evidence:'start() calls missing init()',action:'call boot()',test:'reload'};
  expect(readFindings(JSON.stringify({issues:[issue,{...issue,files:['elsewhere']},'passed',{...issue,level:'ok'}]}),['app.js'])).toEqual([issue]);
  expect(readFindings('{"score":100}',[])).toEqual([]);
});

it('keeps a reviewed clean version over an uninspected edit with identical automatic results',async()=>{
  const {options}=fixture();
  const checked=await refineBuild({...options,rounds:1,observe:async c=>({
    failures:0,blocking:0,reviewed:read(c)==='v0',feedback:'review'
  })});
  expect(read(checked)).toBe('v0');
  const fixed=await refineBuild({...options,rounds:1,observe:async c=>({
    failures:read(c)==='v0'?1:0,blocking:0,reviewed:read(c)==='v0',feedback:'repair'
  })});
  expect(read(fixed)).toBe('v1');
});
it('reserves enough time for independent verification and factors in observed command and model latency',async()=>{
  const {developmentTime}=await import('../../server/projectIntegration');
  const t=developmentTime(3600000,true,{check:71000,inspect:220000,edit:170000});
  expect(t.edit).toBeGreaterThanOrEqual(71000*2+220000+170000);
  expect(t.check).toBeGreaterThanOrEqual(71000*2+220000);
  expect(t.inspect).toBeGreaterThanOrEqual(71000+2*220000);
  expect(t.walk).toBeGreaterThanOrEqual(t.inspect);
  expect(developmentTime(3600000,false,{}).check).toBeLessThan(t.check);
  expect(developmentTime(60000,false,{}).edit).toBeGreaterThan(60000);
});

const throughput=(value:number)=>({
  id:'samples-v2',label:'items/second',samples:8,direction:'max' as const,value,feedback:'checked'
});

it('keeps the best fully checked measurement rather than the last polish, including ties and absent observations',async()=>{
  for(const tail of [throughput(1),throughput(20),undefined,{...throughput(30),samples:7},{...throughput(30),id:'other'}]){
    const {options}=fixture();
    const result=await refineBuild({...options,rounds:2,observe:async c=>({
      failures:0,blocking:0,feedback:'improve',reviewed:true,
      measurement:read(c)==='v0'?throughput(3):read(c)==='v1'?throughput(20):tail
    })});
    expect(read(result)).toBe('v1');
  }
});

it('repairs correctness before maximizing a verified objective and respects lower-is-better costs',async()=>{
  const {options}=fixture();
  const result=await refineBuild({...options,rounds:3,observe:async c=>({
    failures:read(c)==='v0'?1:0,blocking:read(c)==='v3'?1:0,feedback:'improve',reviewed:true,
    measurement:{...throughput([1,20,17,5][Number(read(c)[1])]),direction:'min' as const}
  })});
  expect(read(result)).toBe('v2');
});

it('does not admit another unchanged verification when no check and blind decision fit',()=>{
  const observed={check:85000,inspect:60000,walk:27000,edit:400000};
  expect(minimumReworkTime(true,observed,145000)).toBeGreaterThan(230000);
  // Missing evidence can be addressed without a full code rewrite.
  expect(minimumReworkTime(true,observed,145000)).toBeLessThan(400000);
  expect(minimumReworkTime(false,{},0)).toBeLessThan(minimumReworkTime(true,{},0));
});

it('directs a follow-up check to actual changed files, including the last permitted pass', async()=>{
  const {options}=fixture();
  const seen:string[][]=[];
  await refineBuild({...options,rounds:2,observe:async(_candidate,pass,_revision,_final,changed)=>{
    seen.push(changed);
    return {failures:0,blocking:0,feedback:pass<2?'improve':''};
  },edit:async(dir,_message,pass)=>{
    fs.writeFileSync(path.join(dir,pass===1?'helper.js':'app.js'),'new-'+pass);
    return {...options.initial,dir};
  }});
  expect(seen).toEqual([[],['helper.js'],['app.js']]);
});

it('preserves blind reviewer timings but reserves all serial checks for the same revision',async()=>{
  const {reviewTime,developmentTime}=await import('../../server/projectIntegration');
  const report={id:'one',reviewDurationMs:92000};
  const events=[
    {type:'usage',runId:'r',operation:'history/one',latencyMs:30000},
    {type:'usage',runId:'r',operation:'regression/one',latencyMs:140000},
    {type:'usage',runId:'r',operation:'blind/one/supplement',latencyMs:20000},
    {type:'usage',runId:'r',operation:'history/one-plus',latencyMs:99000},
    {type:'usage',runId:'old',operation:'history/one',latencyMs:70000},
    {type:'state',runId:'r',operation:'regression/one',latencyMs:30000},
  ] as const;
  const elapsed=reviewTime(events,'r',report);
  expect(elapsed).toBe(262000);
  expect(report.reviewDurationMs).toBe(92000);
  expect(reviewTime([],'r',report)).toBe(92000);
  expect(reviewTime(events,'r')).toBe(0);
  expect(developmentTime(900000,true,{},elapsed).edit)
    .toBeGreaterThan(developmentTime(900000,true,{}).edit+120000);
});

it('prefers complete review over an earlier interrupted observation with the same verified metric',async()=>{
  const {options}=fixture();
  const result=await refineBuild({...options,rounds:1,observe:async (_c,i)=>({
    failures:0,blocking:0,reviewed:i>0,measurement:throughput(20),feedback:'improve'
  })});
  expect(read(result)).toBe('v1');
});

it('allows a correction of a broken build with room for one verified handoff but not another optional review',async()=>{
  const {developmentTime}=await import('../../server/projectIntegration');
  const {options,inspected}=fixture();
  const gate=developmentTime(2400000,false,{check:34000,inspect:169000,edit:86000},122000);
  expect(gate.repair).toBeGreaterThanOrEqual(34000+86000+122000);
  expect(gate.repair).toBeLessThan(gate.edit);
  const remaining=Math.floor((gate.repair+gate.edit)/2);
  const can=(stage:keyof typeof gate)=>remaining>gate[stage];
  const result=await refineBuild({...options,admit:can});
  expect(read(result)).toBe('v1');
  expect(inspected).toEqual(['v0','v1']);
  const optional=await refineBuild({...options,admit:can,observe:async()=>({failures:0,blocking:0,feedback:'wording'})});
  expect(read(optional)).toBe('v0');
});

it('can start with a verified failure of these exact bytes and still checks all newly edited bytes',async()=>{
  const {workspaceRevision}=await import('../../server/snapshots');
  for (const stale of [false,true]) {
    const {options,inspected,initial}=fixture();
    const priorFailure={revision:workspaceRevision(initial.dir),check:{failures:1,blocking:0,feedback:'previous runtime failure'}};
    if(stale)fs.writeFileSync(path.join(initial.dir,'helper.js'),'changed');
    const result=await refineBuild({...options,priorFailure});
    expect(inspected).toEqual(stale?['v0','v1']:['v1']);
    expect(result.operations).toEqual(['app.js',stale?'call mismatch':'previous runtime failure']);
    expect(read(result)).toBe('v1');
  }
});

it.each([
  ['no observable gain',['save'],undefined,'v0'],
  ['drops a working path',['reload'],throughput(50),'v0'],
  ['keeps the previous path and adds a verified assertion',['save','reload'],undefined,'v1'],
] as const)('preserves the best usable tree if an optional change %s',async(_why,second,measurement,expected)=>{
  const {options}=fixture();
  const decisions:{selected:boolean;reason:string}[]=[];
  const best=await refineBuild({...options,rounds:1,observe:async (_candidate,i)=>({
    failures:0,blocking:0,reviewed:true,feedback:i?'':'check persistence',
    observations:i?[...second]:['save'],measurement:i?measurement:measurement&&throughput(10),
  }),decide:row=>decisions.push(row)});
  expect(read(best)).toBe(expected);
  expect(decisions.at(-1)?.selected).toBe(expected==='v1');
  expect(decisions.at(-1)?.reason).toBeTruthy();
});

it('keeps the usable version when a later review sees less but reports fewer issues',async()=>{
  const {options}=fixture();
  const result=await refineBuild({...options,rounds:1,observe:async (_c,i)=>({
    failures:0,blocking:0,reviewed:!i,feedback:'test an option',
    observations:i?['saved']:['saved','restored']
  })});
  expect(read(result)).toBe('v0');
});

it('requires complete state observations and a controlled measurement before counting a gain',async()=>{
  const {gainEvidence,firstUse}=await import('../../server/refinementEvidence');
  const {measureSeries}=await import('../../server/performanceSeries');
  const {digest}=await import('../../server/runStore');
  const {createHash}=await import('node:crypto');
  const p={file:'app.js',kind:'performance' as const,command:'node app.js',maxMs:50,expectedOutput:'yes',
    statistic:'median' as const,samples:3,warmups:1};
  const result=await measureSeries(p,async i=>({exitCode:0,elapsed:[5,18,7,12][i],rss:10000,
    output:createHash('sha256').update('yes').digest('hex')}));
  const run={id:'E1',...result};
  const row={id:'E2',kind:'browser' as const,ok:true,entry:'main.html',label:'open',log:'The saved value',
    observation:{flowComplete:true,assertions:[{scenario:digest('save'),step:3,expected:'2',actual:'2',passed:true}]}};
  const material=[row,run,{...row,id:'E3',kind:'diff' as const,log:'internal source'}];
  const gain=gainEvidence(material,[p]);
  expect(gain.observations).toEqual([digest('save')]);
  expect(gain.measurement).toMatchObject({samples:3,direction:'min',value:12});
  expect(gainEvidence([run],[{...p,expectedOutput:'no'}]).measurement).toBeUndefined();
  expect(gainEvidence([{...row,observation:{...row.observation,flowComplete:false}}],[]).observations).toEqual([]);
  expect(firstUse(material).map(r=>r.id)).toEqual(['E2','E1']);
});

it('requires an exact observed transition in the same command and installation',async()=>{
  const {recheckOutputs}=await import('../../server/refinementEvidence');
  const probe=recheckOutputs();
  const issue={files:['one.js'],level:'important' as const,evidence:'negative value',action:'normalize',test:'verify',
    recheck:{command:'node --test',before:'count=-2',after:'count=0'}};
  const a={id:'E2',kind:'command' as const,command:'node --test',install:'locked',exitCode:0,ok:true,label:'checks',log:'count=-2'};
  const b={...a,log:'count=0'};
  expect(probe([b],[])).toEqual([]);
  expect(probe([a],[issue])).toEqual([]);
  for(const fake of [{...b,truncated:true},{...b,blocked:true},{...b,log:'count=02'},
    {...b,log:'count=0\ncount=-2'},{...b,install:'changed'},{...b,command:'node one.js'},{...b,ok:false}])
    expect(probe([fake],[])).toEqual([]);
  expect(probe([b],[])).toHaveLength(1);
  expect(probe([a],[])).toEqual([]);
  expect(readFindings(JSON.stringify({issues:[issue]}),['one.js'])).toEqual([issue]);
});

it('keeps repairing a merged project while real failed requirements fall and finish time is reserved',async()=>{
  const {options,inspected}=fixture();
  const result=await refineBuild({...options,rounds:undefined,observe:async(c,i)=>{
    inspected.push(read(c));
    return {failures:Math.max(0,7-i),feedback:i<7?'new failing behavior':'',blocking:0};
  }});
  expect(inspected).toEqual(Array.from({length:8},(_,i)=>'v'+i));
  expect(read(result)).toBe('v7');
  const cutoff=await refineBuild({...options,rounds:undefined,
    admit:(_stage,i)=>i<=3,observe:async(_c,i)=>({failures:10-i,blocking:0,feedback:'next confirmed failure'})});
  expect(read(cutoff)).toBe('v3');
});

it('does not spend remaining time changing bytes for the same failure or for an unmeasured preference',async()=>{
  for(const failures of [0,1]){
    const {options,inspected}=fixture();
    const result=await refineBuild({...options,rounds:undefined,admit:(_stage,i)=>i<=10,
      observe:async(c,i)=>{
        inspected.push(read(c));
        return {failures,feedback:'new wording '+i,blocking:0,reviewed:true};
      }});
    expect(inspected).toEqual(failures?['v0','v1','v2']:['v0','v1']);
    expect(read(result)).toBe('v0');
  }
});

it('takes newly exposed failures to their owning module but does not chase changing line numbers',async()=>{
  const {options,inspected}=fixture();
  const result=await refineBuild({...options,rounds:undefined,admit:(_stage,i)=>i<=12,
    observe:async(c,i)=>{
      inspected.push(read(c));
      return {failures:1,feedback:'changed trace at '+i,blocking:0,sites:[i<2?'first.js':'next.js']};
    }});
  expect(inspected).toEqual(['v0','v1','v2','v3','v4']);
  expect(read(result)).toBe('v0');
});
