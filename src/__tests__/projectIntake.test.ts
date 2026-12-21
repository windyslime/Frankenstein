// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { inspectReading } from '../../server/alignment';
import { projectReadingResult } from '../../server/projectIntake';
import { allowedCall } from '../../server/protocol';
import { projectIntake } from '../../server/projectIntake';

const root = process.cwd();
const constraints = { network: 'forbidden', commands: 'forbidden', browser: 'permitted' };
const diff = { text: 'Create a document', kind: 'diff', target: 'blue.md', operation: 'create' };
const visual = {
  text: 'Render all three tabs',
  kind: 'browser',
  entry: 'view.html',
  width: 1280,
  height: 720,
  visualReview: true,
};
const form = { what: 'Create', why: 'test', constraints, requirements: [diff, visual], question: '', routing: {} };
const call = (change: Record<string, unknown> = {}) => ({
  id: 'read1',
  name: 'submit_requirements',
  arguments: { ...form, ...change },
});
const read = (patch: Record<string, unknown>) =>
  inspectReading(projectReadingResult([call(patch)], '', root), root);

it('binds a concrete project check to every requirement and preserves named permissions', () => {
  expect(allowedCall(call(), [projectIntake], root)).toBe(true);
  expect(read({})).toMatchObject({
    ok: true,
    reading: {
      constraints,
      acceptance: [
        { text: diff.text, checks: [{ kind: 'diff', target: 'blue.md', operation: 'create' }] },
        {
          text: visual.text,
          checks: [{ kind: 'browser', entry: 'view.html', width: 1280, height: 720, visualReview: true }],
        },
      ],
    },
  });
  expect(
    read({
      requirements: [
        { text: 'Verify', kind: 'command', command: 'node --test' },
        { text: 'No execution', kind: 'workflow', rule: 'noCommands' },
        { text: 'Export', kind: 'replay', entry: 'app.html' },
      ],
      routing: { highRisk: true, assignments: [{ slotId: 'head', modelId: 'model1', scope: 'task' }] },
    }),
  ).toMatchObject({
    ok: true,
    reading: {
      routing: { highRisk: true },
      acceptance: [
        { checks: [{ kind: 'command' }] },
        { checks: [{ kind: 'workflow' }] },
        { checks: [{ kind: 'replay' }] },
      ],
    },
  });
});

it('keeps bans and unresolved questions on malformed tool output without falling through to prose', () => {
  const question = 'Which workspace?';
  for (const invalid of [
    { text: 'no check' },
    { ...visual, entry: '../outside.html' },
    { ...diff, target: '../outside.md' },
    { ...diff, command: 'node --test' },
    { ...diff, text: '' },
    { ...visual, height: -4 },
    { ...diff, extra: true },
    { ...visual, kind: 'run' },
    { kind: 'diff', text: 'no path' },
  ]) {
    expect(read({ question, requirements: [diff, invalid] }), JSON.stringify(invalid)).toMatchObject({
      ok: false,
      bans: ['commands', 'network'],
      question,
    });
  }
  const prior = projectReadingResult([call()], '', root);
  expect(projectReadingResult([], prior, root)).toBe(prior);
  expect(inspectReading(projectReadingResult([call(), call()], prior, root), root).ok).toBe(false);
  expect(inspectReading(projectReadingResult([{ ...call(), name: 'something_else' }], prior, root), root).ok).toBe(
    false,
  );
});

it('retains the complete reading when only execution constraints need a correction', async () => {
  const { permissionRepair } = await import('../../server/projectIntake');
  const { constraints: _, ...args } = form;
  const draft = projectReadingResult([{ ...call(), arguments: args }], '', root);
  const issue = inspectReading(draft, root);
  expect(issue).toMatchObject({ ok: false, issues: [{ path: 'constraints' }] });
  expect(JSON.parse(draft).acceptance).toHaveLength(2);
  const fix = permissionRepair(draft, root)!;
  expect(fix?.tool.name).toBe('clarify_permissions');
  const answer = { id: 'fix', name: 'clarify_permissions', arguments: constraints };
  const result = fix.read([answer], '', root);
  expect(inspectReading(result, root)).toEqual(read({}));
  expect(fix.read([], result, root)).toBe(draft);
  expect(fix.read([{ ...answer, arguments: { ...constraints, acceptance: [] } }], '', root)).toBe(draft);
  expect(fix.read([{ ...answer, arguments: { commands: 'permitted' } }], '', root)).toBe(draft);
  expect(permissionRepair(result, root)).toBeUndefined();
  expect(permissionRepair(JSON.stringify({ ...JSON.parse(draft), extra: true }), root)).toBeUndefined();
  expect(permissionRepair('oops', root)).toBeUndefined();
});

describe('scope of the host browser', () => {
  const entry = { ...diff, target: 'view.html' };
  const offline = { ...form, requirements: [entry, visual] };
  const permits = { ...offline, constraints: { ...constraints, network: 'permitted' } };
  const decode = (data: typeof offline | Record<string, unknown>) => projectReadingResult([call(data)], '', root);
  const a = decode(offline),
    b = decode(permits);
  const onlyLocal = {
    id: 'network',
    name: 'classify_page_resources',
    arguments: { scope: 'workspace_origin', entries: ['view.html'] },
  };
  it('only narrows a permission after the reader identifies the same local entries', async () => {
    const { networkScopeRepair } = await import('../../server/projectIntake');
    for (const inputs of [
      [a, b],
      [b, a],
    ]) {
      const correction = networkScopeRepair(inputs, root)!;
      expect(correction.index).toBe(inputs.indexOf(b));
      const answer = correction.form.read([onlyLocal], '', root);
      expect(JSON.parse(answer)).toEqual(JSON.parse(a));
      expect(inspectReading(answer, root).ok).toBe(true);
      expect(inputs[correction.index]).toBe(b);
    }
  });
  it('leaves uncertainty, third-party resources, extra fields and mismatched entries for confirmation', async () => {
    const { networkScopeRepair } = await import('../../server/projectIntake');
    const correction = networkScopeRepair([a, b], root)!;
    for (const wrong of [
      { scope: 'external' },
      { scope: 'unclear' },
      { browser: 'permitted' },
      { network: 'forbidden' },
      { entries: [] },
      { entries: ['blue.md'] },
      { entries: ['view.html', 'view.html'] },
      { entries: ['../view.html'] },
    ]) {
      const answer = { ...onlyLocal, arguments: { ...onlyLocal.arguments, ...wrong } };
      expect(correction.form.read([answer], a, root)).toBe(b);
    }
    expect(correction.form.read([], a, root)).toBe(b);
    expect(correction.form.read([onlyLocal, onlyLocal], a, root)).toBe(b);
  });
  it('requires two valid local page plans with no other pending question or scope difference', async () => {
    const { networkScopeRepair } = await import('../../server/projectIntake');
    for (const other of [
      b,
      '{}',
      decode({ ...offline, question: 'Where is the data?' }),
      decode({ ...offline, constraints: { ...constraints, browser: 'forbidden' } }),
      decode({ ...offline, constraints: { ...constraints, commands: 'permitted' } }),
      decode({ ...offline, requirements: [diff, visual] }),
      decode({ ...offline, requirements: [entry] }),
      decode({ ...offline, requirements: [entry, visual, diff] }),
      decode({
        ...offline,
        requirements: [entry, visual, { kind: 'command', text: 'Run', command: 'node --test' }],
      }),
    ])
      expect(networkScopeRepair([other, b], root)).toBeUndefined();
    expect(networkScopeRepair([a], root)).toBeUndefined();
  });
});

it('keeps distinct playback settings and full sized display targets in the executable contract', () => {
  const view = { ...visual, width: 3840, height: 2160 };
  const rows = [
    ...[12, 23.976, 48].map(fps => ({ text: 'Render at ' + fps, entry: 'view.html', kind: 'replay', fps })),
    view,
  ];
  const result = read({requirements: rows});
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  for (const {text, ...spec} of rows)
    expect(result.reading.acceptance).toContainEqual({text, checks:[spec]});
});

it('keeps pointer views separate from playback and rejects invalid renderer parameters', () => {
  const replay = { text:'Render', kind:'replay', entry:'view.html' };
  for (const row of [
    ...[0, -1, '25', {}, null].map(fps => ({...replay,fps})),
    {...visual,fps:30}, {...visual,width:3841}, {...visual,height:2161},
  ]) expect(read({requirements:[row]}).ok).toBe(false);
});

it('keeps typed end-to-end, API sequence and measured checks in the ordinary project form',()=>{
  const save={method:'POST',url:'/api/entries',status:200,pointer:'/total',expected:1};
  const probes=[
    {kind:'fullstack',file:'index.html',width:800,height:560,handler:'service.mjs',url:'/api/entry',
      input:'#draft',click:'#commit',target:'#out',value:'SK71',beforeText:'Nothing',text:'Stored SK71',pointer:'/name',status:201},
    {kind:'api',file:'service.mjs',...save,next:[{...save,concurrent:true},{...save,method:'GET',restart:true}]},
    {kind:'performance',file:'speed.js',command:'node speed.js',maxMs:5000,samples:5,warmups:1,statistic:'p95',
      maxRssMiB:1024,expectedOutput:'0,4,-3'},
  ];
  const requirements=probes.map(probe=>({kind:'assertion',text:'Inspect '+probe.kind,probe}));
  const valid=read({requirements,constraints:{...constraints,commands:'permitted'}});
  expect(valid).toMatchObject({ok:true,reading:{acceptance:probes.map(probe=>({checks:[{kind:'assertion',probe}]}))}});
  for(const probe of [{...probes[0],handler:'../different.mjs'},{...probes[1],url:'https://wrong.invalid'},
      {...probes[1],next:[{...save,expected:[1]}]},{...probes[2],samples:1},{...probes[2],range:'custom'}]){
    expect(read({requirements:[{text:'Invalid',kind:'assertion',probe}]})).toMatchObject({ok:false,bans:['commands','network']});
  }
});
