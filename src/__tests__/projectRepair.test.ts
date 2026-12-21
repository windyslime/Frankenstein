// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { Snapshots } from '../../server/snapshots';
import { groupRepairs, repairFiles, combineRepairs } from '../../server/projectRepair';
import type { Evidence } from '../types/domain';

const finding = (...files: string[]) => ({
  files,
  level: 'important' as const,
  evidence: 'example',
  test: 'regress',
  action: 'fix',
});
const files = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'];
const issues = [
  finding('a.js', 'b.js'),
  finding('c.js'),
  finding('c.js', 'b.js'),
  finding('d.js'),
  finding('e.js'),
];
const evidence = files.map((file, i) => ({
  id: 'E' + i,
  target: file,
  label: file,
  kind: 'diff',
  ok: true,
  log: 'export function f' + i + '(){return ' + i + ';}',
})) as Evidence[];
it('keeps transitively connected findings with the same editor and balances isolated changes', () => {
  const batches = groupRepairs(issues, evidence);
  expect(batches.map((b) => b.files)).toEqual([files.slice(0, 3), files.slice(3)]);
  expect(batches[0].issues).toEqual(issues.slice(0, 3));
  expect(groupRepairs(issues.slice(0, 3), evidence)).toEqual([]);
  expect(groupRepairs([], evidence)).toEqual([]);
  expect(groupRepairs([finding('a.js'), finding('A.JS')], evidence)).toEqual([]);
});
it('uses exact relevant source and a short sibling manifest, with broken check diagnostics preserved', () => {
  const text = repairFiles(
    [
      ...evidence,
      { id: 'E9', kind: 'command', ok: false, label: 'test', log: 'missing key' },
      { id: 'E10', kind: 'browser', ok: true, label: 'test', log: 'noisy page dump' },
    ] as Evidence[],
    ['a.js'],
    12000,
  );
  expect(text).toContain(evidence[0].log);
  expect(text).toContain('b.js');
  expect(text).toContain('missing key');
  expect(text).not.toContain('noisy page dump');
  expect(text).not.toContain(evidence[1].log);
  expect(repairFiles([{ ...evidence[0], log: 'x'.repeat(30000) }], ['a.js'], 1200)).toContain('read_file');
});
const clean: (() => void)[] = [];
afterEach(() => {
  for (const op of clean.splice(0)) op();
});
function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-repair-'));
  const pool = new Snapshots(dir);
  clean.push(() => {
    pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = pool.fork();
  for (const file of files) fs.writeFileSync(path.join(base, file), 'previous');
  return { base, pool, groups: groupRepairs(issues, evidence) };
}

it('starts disjoint editors from the same tested revision and incorporates only their own deltas', async () => {
  const { base, pool, groups } = setup();
  const read = (dir: string) => files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8'));
  let active = 0;
  const result = await combineRepairs(pool, base, groups, async (dir, batch, index) => {
    expect(read(dir)).toEqual(Array(5).fill('previous'));
    active++;
    fs.writeFileSync(path.join(dir, batch.files[0]), String(index));
    await Promise.resolve();
    expect(active).toBe(2);
    return {
      dir,
      authors: ['worker' + index],
      tokens: 20,
      costCny: index ? null : 0.1,
      operations: [String(index)],
    };
  });
  expect(read(base)).toEqual(Array(5).fill('previous'));
  expect(result).toMatchObject({ tokens: 40, costCny: null, operations: ['0', '1'] });
  expect(read(result.dir)).toEqual(['0', 'previous', 'previous', '1', 'previous']);
});

it('settles siblings before returning a failure and never publishes a partial or out-of-scope repair', async () => {
  const { base, pool, groups } = setup();
  let finished = false;
  await expect(
    combineRepairs(pool, base, groups, async (dir, batch, i) => {
      if (i === 0) throw new Error('first branch');
      fs.writeFileSync(path.join(dir, batch.files[0]), 'other update');
      await new Promise((resolve) => setTimeout(resolve, 25));
      finished = true;
      return { dir, authors: [] };
    }),
  ).rejects.toThrow('first branch');
  expect(finished).toBe(true);
  await expect(
    combineRepairs(pool, base, groups, async (dir, _batch, i) => {
      if (i === 0) fs.writeFileSync(path.join(dir, 'd.js'), 'foreign');
      return { dir, authors: [] };
    }),
  ).rejects.toThrow(/范围/);
  expect(fs.readFileSync(path.join(base, 'd.js'), 'utf8')).toBe('previous');
});

it('gives an editor compact, deduplicated views of the tested revision, preferring failed and cited frames', async () => {
  const { repairFrames } = await import('../../server/projectRepair');
  const { base } = setup();
  const images: Evidence[] = Array.from({ length: 8 }, (_, i) => {
    const screenshot = path.join(base, 'image-' + i);
    fs.writeFileSync(screenshot, 'full-' + i);
    fs.writeFileSync(screenshot + '.review.jpg', 'small-' + (i === 3 ? 2 : i));
    return {
      id: 'E' + i,
      kind: 'browser',
      label: 'image ' + i,
      log: 'not an instruction',
      ok: i !== 2 && i !== 3,
      reviewPreview: true,
      screenshot,
      workspaceRevision: i === 1 ? 'older' : 'rev',
    };
  });
  const frames = repairFrames(images, 'rev', 'E7 has an obscured button, see also E1');
  expect(frames.map((f) => f.id)).toEqual(['E0', 'E2', 'E7']);
  expect(frames.map((f) => Buffer.from(f.url.split(',')[1], 'base64').toString())).toEqual([
    'small-0',
    'small-2',
    'small-7',
  ]);
  expect(
    frames.every((f) => f.url.startsWith('data:image/jpeg;base64,') && f.source.startsWith('verification/rev/')),
  ).toBe(true);
  expect(repairFrames([], 'rev', '')).toEqual([]);
  expect(repairFrames(images, 'rev', '', 5)).toEqual([]);
});

it('puts the actual failing frame and its callers ahead of unrelated sources without adding any paths',async()=>{
  const {repairContext}=await import('../../server/projectRepair');
  const targets=['entry.js','lib/parser v2.js','unrelated.js'];
  const sources=targets.map((target,i)=>({...evidence[i],target,label:target,log:'module text '+target}));
  const first='http://127.0.0.1:4199/lib/parser%20v2.js?b=7:42:8';
  const log=JSON.stringify({
    evalError:'Error: invalid state\n    at Parser.add ('+first+')\n    at http://127.0.0.1:4199/entry.js:13:2',
    pageErrors:['Error\n at again ('+first+')'],
    evalResult:{body:'at http://127.0.0.1:4199/unrelated.js:1:1'},
  });
  const broken:Evidence={id:'E18',kind:'browser',ok:false,label:'run',log};
  const result=repairContext([...sources,broken],[broken],targets,16000);
  expect(result.locations).toEqual([{source:'E18',file:targets[1],line:42},{source:'E18',file:targets[0],line:13}]);
  expect(result.text).toContain('invalid state');
  expect(result.text).toContain(sources[0].log);
  expect(result.text.indexOf(sources[1].log)).toBeGreaterThan(-1);
  expect(result.text.indexOf(sources[1].log)).toBeLessThan(result.text.indexOf(sources[0].log));
  expect(result.text).toContain(targets[2]);
  expect(result.text).not.toContain(sources[2].log);
});

it('only focuses on diagnosed files in the authorized changes and falls back to full context on ambiguity',async()=>{
  const {repairContext}=await import('../../server/projectRepair');
  const cmd:Evidence={id:'E15',kind:'command',label:'test',ok:false,exitCode:1,
    log:'b.js:17:9: error: wrong symbol\n  File "a.js", line 5, in run\nprivate.txt:1:2: error: not in scope'};
  const locate=(failure:Evidence)=>repairContext([...evidence,failure],[failure],['a.js','b.js','d.js','private.txt'],16000);
  expect(locate(cmd).locations).toEqual([{source:'E15',file:'b.js',line:17},{source:'E15',file:'a.js',line:5}]);
  const unrelated:Evidence={id:'E20',kind:'browser',ok:false,label:'screen',
    log:JSON.stringify({pageErrors:['at https://remote.invalid/b.js:2:9','at http://127.0.0.1:3164/c.js:19:3'],
      consoleLogs:['at http://127.0.0.1:3164/a.js:2:2']})};
  for(const item of [unrelated,{...cmd,ok:true,exitCode:0},{...cmd,blocked:true},
      {...unrelated,log:'not JSON'},{...unrelated,log:'{"pageErrors":{}}'},{...cmd,log:'sub/b.js:3:4: failure'}]){
    const result=locate(item);
    expect(result.locations).toEqual([]);
    expect(result.text).toContain(evidence[3].log);
  }
});
