import { describe, expect, it } from 'vitest';
import { compareSuite, type Reference, type Measurement } from '../../scripts/evaluation/decathlon/compare';

const fixture: Reference = {
  categories: Array.from({ length: 10 }, (_, i) => ({ key: 'cat'+i, name: '分类'+i, score: 50, weight: 10 })),
  tasks: Array.from({ length: 13 }, (_, i) => ({
    key: 'job'+i, name: '任务'+i, category: 'cat'+(i%10), minutes: 60,
    weight: i%10<3 ? 5 : 10, score: 50, group: i < 7 ? 'standard' : 'design',
  })),
  total: 50,
};
function results(scores: number[]): Measurement[] {
  return scores.map((score,i)=>({key:'job'+i,score,method:i<7?'script':'paired',source:'receipt-'+i}));
}
describe('suite comparisons retain the full denominator',()=>{
  it('cannot turn a filtered set, an estimate, or rounding equality into a win',()=>{
    const r=results([90,90,90,51,52,49,50.04,100]);
    r[7].method='estimate';
    const s=compareSuite(fixture,r);
    expect(s.questions).toMatchObject({wins:5,ties:1,losses:1,missing:6,needed:7});
    expect(s.categories).toMatchObject({wins:2,ties:1,losses:1,missing:6,needed:6});
    expect(s.total).toBeNull();
    expect(s.passed).toBe(false);
    expect(s.tasks[7]).toMatchObject({score:null,estimate:100});
  });
  it('requires a strict majority on both axes and computes the weighted overall',()=>{
    const r=results([95,95,95,52,52,52,52,49,49,49,0,0,0]);
    expect(compareSuite(fixture,r)).toMatchObject({questions:{wins:7},categories:{wins:4},passed:false,total:49.8});
    const all=compareSuite(fixture,results([95,95,95,52,52,52,52,49,49,49,25,25,25]));
    expect(all).toMatchObject({questions:{wins:7},categories:{wins:7},passed:true,total:53.5});
  });
  it('keeps local design estimates separate even with two unofficial raters',()=>{
    const rows=results(Array(13).fill(99));
    for(const row of rows.slice(7)) row.method='estimate';
    expect(compareSuite(fixture, rows)).toMatchObject({questions:{wins:7},categories:{wins:4},passed:false});
    expect(compareSuite(fixture, rows, 'exploratory')).toMatchObject({questions:{wins:13},categories:{wins:10},passed:false});
  });
  it('will not accept duplicate, invalid, untraceable or unsupported summaries',()=>{
    const row=results([51])[0];
    for(const bad of [{...row,key:'unknown'},{...row,source:''},{...row,score:NaN},{...row,score:101},
      {...row,score:-0.1},{...row,key:'job8'}]) expect(()=>compareSuite(fixture,[bad])).toThrow();
    expect(()=>compareSuite(fixture,[row,row])).toThrow();
    expect(()=>compareSuite({...fixture,tasks:fixture.tasks.slice(1)},[])).toThrow();
  });
});

it('keeps the benchmark intact when a platform lacks one half of a category',()=>{
  const s=compareSuite(fixture,results(Array(12).fill(100)),'verified',['job12']);
  expect(s.questions).toMatchObject({wins:12,needed:7});
  expect(s.categories).toMatchObject({wins:9,needed:5});
  expect(s.groups[2]).toMatchObject({eligible:false,score:null});
  expect(s.total).toBeNull();
  expect(s.eligibleWeightedAverage).toEqual({weight:95,score:100,reference:50});
  expect(()=>compareSuite(fixture,results(Array(13).fill(100)),'verified',['job12'])).toThrow();
  expect(()=>compareSuite(fixture,[],'verified',['no-such-job'])).toThrow();
});
