// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readBenchmarkConfig } from '../../scripts/autonomy/config';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { countTests } from '../../scripts/autonomy/grade';
import { cases } from '../../scripts/autonomy/cases';
import { report } from '../../scripts/autonomy/report';

function batch(): Parameters<typeof report>[0][number] {
  const clients = ['frank', 'open', 'pi'] as const;
  const spec = cases.shipping;
  return {
    model: 'deepseek-flash',
    started: 'test',
    clients: [...clients],
    versions: { frank: 'test', open: 'test', pi: 'test' },
    repeats: 2,
    cases: [{ name: 'shipping', sha256: createHash('sha256').update(JSON.stringify(spec)).digest('hex') }],
    results: [1, 2].flatMap((round) =>
      clients.map((client, index) => {
        const fails = round === 2 && client === 'frank';
        return {
          name: 'shipping',
          round,
          client,
          ms: fails ? 10 : 100 * (index + 1),
          code: fails ? 1 : 0,
          expired: false,
          scope: true,
          testsPassed: true,
          catchesOriginal: true,
          passed: fails ? 42 : spec.count,
          count: spec.count,
          correct: !fails,
          calls: index + 1,
          state: fails ? 'Failed' : 'Completed',
          published: !fails,
          models: ['deepseek:deepseek-flash'],
          unknownModel: false,
        };
      }),
    ),
  };
}

it('counts a fast failure in elapsed time but never as a paired win', () => {
  const output = report([batch()]);
  expect(output.suites.simple.frank).toEqual({ n: 2, passed: 1, medianMs: 55, p90Ms: 100, calls: 2 });
  expect(output.tasks.shipping.fasterWhenBothPass).toEqual({ open: 1, pi: 1, both: 1 });
  expect(output.trials).toHaveLength(6);
});
it('rejects omitted, repeated, modified and mislabeled measurements', () => {
  const sample = batch();
  expect(() => report([sample, sample])).toThrow(/Duplicate/);
  sample.results[0].correct = false;
  expect(() => report([sample])).toThrow(/Inconsistent/);
  sample.results[0].correct = true;
  sample.results.pop();
  expect(() => report([sample])).toThrow(/Incomplete/);
  const changed = batch();
  changed.cases[0].sha256 = 'changed';
  expect(() => report([changed])).toThrow(/changed fixture/);
  const mixed = batch();
  mixed.model = 'unexpected';
  expect(() => report([mixed])).toThrow();
});

it('does not report a same-model victory when the response identity was missing or different', () => {
  for (const change of [{ unknownModel: true }, { models: ['other:flash'] }, { models: [] }]) {
    const data = batch();
    Object.assign(data.results[0], change);
    expect(() => report([data])).toThrow(/identity/);
  }
});

it('reads only the four configuration keys without migrating the live database', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'benchmark-config-'));
  const file = path.join(dir, 'frankenstein.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('create table kv_store (key text primary key,value_json text not null)');
    const insert = db.prepare('insert into kv_store values(?,?)');
    for (const [name, value] of Object.entries({
      models: [
        { id: 'deepseek:deepseek-flash', modelId: 'deepseek-flash', providerId: 'deepseek' },
        { id: 'workbuddy-gateway:minimax-m4', modelId: 'different', providerId: 'workbuddy-gateway' },
      ],
      providers: [{ id: 'deepseek' }],
      rig_slots: { head: { modelId: 'deepseek:deepseek-flash' } },
      policy_rules: [],
    }))
      insert.run(name, JSON.stringify(value));
    insert.run('unrelated', 'not-json');
    const before = fs.readFileSync(file);
    const snapshot = readBenchmarkConfig(dir);
    expect(snapshot.models.map((m) => m.id)).toEqual(['deepseek:deepseek-flash']);
    expect(snapshot.slots.head.modelId).toBe('deepseek:deepseek-flash');
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(
      db
        .prepare("select name from sqlite_master where type='table'")
        .all()
        .map((t) => t.name),
    ).toEqual(['kv_store']);
    expect(() => readBenchmarkConfig(path.join(dir, 'missing'))).toThrow();
    expect(fs.readdirSync(dir)).toEqual(['frankenstein.db']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('never replaces a failed paired run with a later unpaired repair', () => {
  const original = batch();
  const solo = {
    ...original,
    clients: ['frank' as const],
    repeats: 1,
    results: [{ ...original.results[0] }],
  };
  const r = report([original], [solo]);
  expect(r.followups[0].trials).toHaveLength(1);
  expect(r.suites.simple.frank.passed).toBe(1);
  expect(r.suites.simple.frank.n).toBe(2);
  expect(r.trials).toHaveLength(6);
  expect(() => report([original], [{ ...solo, cases: [{ name: 'shipping', sha256: 'new' }] }])).toThrow(
    /fixture/,
  );
  expect(() => report([original], [{ ...solo, results: [] }])).toThrow();
  expect(() =>
    report([original], [{ ...solo, results: [{ ...solo.results[0], unknownModel: true }] }]),
  ).toThrow(/identity/);
});

it('grades colored pytest summaries, actual unittest passes and Node tests from runner output', () => {
  expect(countTests(cases.streak, ['\x1b[32m\x1b[1m3 passed\x1b[0m in 0.00s'])).toBe(3);
  expect(countTests(cases.streak, ['3 skipped in 0.00s'])).toBe(0);
  expect(countTests(cases.python, ['Ran 3 tests in 0.01s', 'OK (skipped=2)'])).toBe(1);
  expect(countTests(cases.cartons, ['# pass 5'])).toBe(5);
});

it('rejects a successful fixture that lacks the regression control measurement', () => {
  const sample = batch();
  delete sample.results[0].catchesOriginal;
  expect(() => report([sample])).toThrow(/control/);
});

it('distinguishes simultaneous fastest from overall speed and keeps ties explicit', () => {
  const sample=batch();
  const first=report([sample]).suites.simple;
  expect(first.paired).toMatchObject({n:1,fastest:{frank:1,open:0,pi:0},ties:0,medianMs:{frank:100,open:200,pi:300}});
  sample.results[2].ms=100;
  expect(report([sample]).suites.simple.paired).toMatchObject({n:1,fastest:{frank:0,open:0,pi:0},ties:1});
  Object.assign(sample.results[2],{code:1,correct:false});
  expect(report([sample]).suites.simple.paired).toEqual({n:0,fastest:{frank:0,open:0,pi:0},ties:0,medianMs:null});
});

it('validates direct-only trials including failed attempts and separate role assignments',()=>{
  const b=batch();
  const direct={...b,directOnly:true,results:b.results.map(row=>({...row,userMessages:1,roles:{head:'deepseek:deepseek-flash'}}))};
  expect(report([direct]).batches[0]).toMatchObject({directOnly:true});
  for(const patch of [{userMessages:2},{roles:{head:'workbuddy-gateway:glm-5.4'}},{models:['deepseek:deepseek-flash','workbuddy-gateway:minimax-m4']}]){
    const changed=structuredClone(direct);
    Object.assign(changed.results[3],patch);
    expect(()=>report([changed])).toThrow(/direct/i);
  }
});

it('rejects impossible hidden-test counts even for an otherwise failed submission',()=>{
  for(const n of [-1,1.5,NaN,Number.MAX_SAFE_INTEGER]){
    const sample=batch();
    sample.results[3].passed=n;
    expect(()=>report([sample])).toThrow(/invalid/i);
  }
});
