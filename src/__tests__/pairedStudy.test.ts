// @vitest-environment node
import {describe,expect,it} from 'vitest';
import {analyze,compareBatches,designSize,wilson,groups, type Observation} from '../../scripts/evaluation/paired/statistics';

const row=(i:number,d=12):Observation=>({
  id:'t'+i,family:'f'+i,repository:'r'+i,category:groups[i%6],difficulty:['easy','medium','hard'][Math.floor(i/6)%3] as Observation['difficulty'],
  outcome:d>2?'win':d< -2?'loss':'tie',diff:d,accepted:[true,true],severity:false,subjective:true,margin:2,
  missing:[null,null],undelivered:[false,false],
});
const batch=(n:number,start=0)=>Array.from({length:n},(_,i)=>row(i+start));
const design={seed:9781,rounds:2500,minPairs:10,coverage:.85,regression:4,replication:60,planned:60};
describe('task-level statistics with mandatory denominators',()=>{
  it('reproduces both Wilson examples and a finite power calculation',()=>{
    expect(wilson(36,60)?.[0]).toBeCloseTo(.474,3);
    expect(wilson(38,60)?.[0]).toBeCloseTo(.507,3);
    expect(wilson(0,0)).toBeNull();
    const sizing=designSize({win:.68,sd:19,lift:11,power:.8});
    expect(sizing.total%6).toBe(0);
    expect(sizing.total).toBeGreaterThanOrEqual(60);
    expect(sizing.winPower).toBeGreaterThanOrEqual(.8);
    expect(()=>designSize({win:.50,sd:15,lift:8,power:.8})).toThrow();
  });
  it('does not convert missing or unscored outcomes into zero or a win',()=>{
    const data=batch(60);
    Object.assign(data[3],{outcome:'unavailable',diff:null,accepted:[true,null],missing:[null,'no result']});
    Object.assign(data[4],{outcome:'both-failed',diff:null,accepted:[false,false],undelivered:[true,true]});
    Object.assign(data[5],{outcome:'win',diff:null,accepted:[true,false],undelivered:[false,true]});
    const r=analyze(data,design);
    expect(r.overall).toMatchObject({n:60,wins:58,bothFailed:1,unavailable:1,scored:57,mean:12,undelivered:[1,2]});
    expect(r.overall.winRate).toBe(58/60);
    expect(r.overall.coverage).toBe(57/60);
    expect(r.pending.map(p=>p.id)).toEqual(['t3']);
    expect(r.gates).toMatchObject({complete:false,majority:false,eligible:false});
    expect(r.overall.qualified).toEqual([59/60,57/60]);
  });
  it('uses class means, paired resampling, and family components for repeated projects',()=>{
    const data=batch(60);
    for(let i=0;i<12;i++)data.push({...row(i+60,-6),category:groups[0]});
    const r=analyze(data,design);
    expect(r.overall.mean).toBeCloseTo(9);
    expect(r.equalWeight.mean).toBeCloseTo((60+(120-72)/22)/6);
    expect(r.equalWeight.interval).toEqual(analyze(data,design).equalWeight.interval);
    data[0].family=data[1].family;
    data[1].repository=data[2].repository;
    const c=analyze(data,design);
    expect(c.overall.independent).toBe(70);
    expect(c.overall.method).toBe('cluster');
    expect(c.gates.eligible).toBe(false);
  });
  it('does not promote overlapping cohorts, sensitive margins or a single excellent submission',()=>{
    const x=batch(60),y=batch(60,60);
    const a=analyze(x,design),b=analyze(y,design);
    expect(a.gates.eligible).toBe(true);
    expect(compareBatches(a,a).stable).toBe(false);
    expect(compareBatches(a,b)).toMatchObject({stable:true,allCategories:true});
    const high=batch(60).map((r,i)=>({...r,diff:i===0?100:4.9}));
    const r=analyze(high,design);
    expect(r.sensitivity.omitOne).toBeLessThan(5);
    expect(r.gates.eligible).toBe(false);
    const marginal=batch(60).map((r,i)=>({...r,diff:i<28?3:12}));
    expect(analyze(marginal,design).sensitivity.conservativeWins).toBe(32);
    expect(analyze(marginal,design).gates.eligible).toBe(false);
    x[3].severity=true;
    expect(analyze(x,design).gates.engineering).toBe(false);
  });
  it('does not hide a losing domain or infer a mean from absent pairs',()=>{
    const data=batch(60);
    for(const r of data)if(r.category===groups[1])Object.assign(r,{diff:null,outcome:'loss',accepted:[false,true]});
    const out=analyze(data,design);
    expect(out.byCategory[groups[1]].mean).toBeNull();
    expect(out.equalWeight.mean).toBeNull();
    expect(out.gates.eligible).toBe(false);
    expect(()=>analyze([row(0),row(0)],design)).toThrow();
  });
});
