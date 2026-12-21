// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  flowLayout,
  flowReport,
  readFlows,
  pageSurvey,
  uncertainInteraction,
  type UserFlow,
} from '../../server/userFlows';
import { inspectWorkspaceWebpage } from '../../server/headlessInspect';

const read = (...steps: unknown[]) =>
  readFlows(JSON.stringify({ flows: [{ goal: 'load a saved record', steps }] }));
const literal = { act: 'importText', target: '@file0', format: 'csv', value: 'id,name\n2,hello' } as const;
const save = { act: 'click', target: 'Save' } as const;
const restore = { act: 'restoreExport', target: '#load' } as const;
it('admits only typed in-memory text with a bounded total size and an explicit file control', () => {
  expect(read(literal, save, restore)).toHaveLength(1);
  for (const step of [
    { ...literal, format: 'html' },
    { ...literal, target: 'input' },
    { ...literal, target: '@0' },
    { ...literal, target: '#' },
    { ...literal, path: 'local.txt' },
    { ...literal, filename: 'name' },
    { ...literal, value: 0 },
    { ...literal, value: 'a\0b' },
    { ...literal, value: '甲'.repeat(1366) },
    { ...restore, value: 'x' },
    { ...restore, format: 'json' },
  ])
    expect(read(save, step)).toHaveLength(0);
  expect(read(restore)).toEqual([]);
  expect(read({ ...literal, value: 'a'.repeat(4096) })).toHaveLength(1);
  expect(read({ ...literal, value: 'a'.repeat(4096) }, literal)).toEqual([]);
});

it('invalidates a cached walkthrough when file controls change, and keeps an unobserved restore uncertain', () => {
  const make = (accept: string) =>
    JSON.stringify({
      evalResult: {
        viewport: [900, 600],
        complete: true,
        controls: [{ index: '@0', label: 'Save' }],
        fileInputs: [{ index: '@file0', accept }],
        trace: [
          { ...save, ok: true },
          { ...restore, ok: true, inputTrusted: false },
        ],
      },
      omittedControls: 0,
      exports: [{ file: 'project.json' }],
    });
  expect(flowLayout(make('.json'))).not.toEqual(flowLayout(make('.txt')));
  expect(
    uncertainInteraction({ flow: read(save, restore)[0], evidence: { ok: true, log: make('.json') } as never }),
  ).toBe(true);
});

const real = it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1');
async function probe(html: string, steps: UserFlow['steps']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-memory-input-'));
  try {
    fs.writeFileSync(path.join(dir, 'index.html'), '<body style="background:linear-gradient(#eee,blue)">' + html);
    const result = await inspectWorkspaceWebpage({
      workspacePath: dir,
      signal: new AbortController().signal,
      waitMs: 360,
      isolatedWorld: true,
      driveInput: steps.length > 0,
      evalScript: pageSurvey(steps),
    });
    expect(fs.readdirSync(dir)).toEqual(['index.html']);
    expect(result.evalError).toBeFalsy();
    return JSON.parse(flowReport(result));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const fields =
  '<input type="file" disabled><input type="file" multiple><input type="file" webkitdirectory>' +
  '<input type="file" id="load" accept=".JSON, text/csv" aria-label="Read here" hidden>';
real(
  'identifies a hidden file input separately and delivers a synthetic File, never a path or a click',
  async () => {
    const value = "id,name\n1,字符');throw Error(4)";
    const result = await probe(
      fields +
        '<output></output><script>const f=document.querySelector("#load");' +
        'f.oninput=e=>document.querySelector("output").textContent=e.isTrusted+" ";' +
        'f.onchange=async()=>{const v=f.files[0];document.querySelector("output").textContent+=v.name+" "+v.type+" "+await v.text()}</script>',
      [
        { ...literal, value },
        { act: 'click', target: '#load' },
      ],
    );
    expect(result.evalResult.fileInputs).toEqual([
      { index: '@file0', id: '#load', accept: '.JSON, text/csv', label: 'Read here' },
    ]);
    expect(result.evalResult.trace).toMatchObject([
      { act: 'importText', ok: true, inputTrusted: false, bytes: Buffer.byteLength(value) },
      { ok: false },
    ]);
    expect(result.evalResult.trace[0]).not.toHaveProperty('value');
    expect(result.evalResult.body).toContain('false fixture.csv text/csv');
    expect(result.evalResult.body).toContain("字符');throw Error(4)");
  },
  20000,
);

real(
  'restores the complete same-page export after reset without trusting the download filename or evaluating its text',
  async () => {
    const result = await probe(
      fields +
        '<button>Save</button><button>Reset</button><output>start</output><script>' +
        'const out=document.querySelector("output"), buttons=document.querySelectorAll("button");' +
        'buttons[0].onclick=()=>{const a=document.createElement("a");a.download="state.json";' +
        'a.href=URL.createObjectURL(new Blob([JSON.stringify({padding:"a".repeat(3400),note:"测试 ) ; after"})],{type:"application/json;charset=utf-8"}));a.click()};' +
        'buttons[1].onclick=()=>{out.textContent="cleared"};' +
        'document.querySelector("#load").onchange=async e=>{const f=e.target.files[0];out.textContent=f.name+" "+JSON.parse(await f.text()).note}</script>',
      [save, { act: 'click', target: 'Reset' }, restore],
    );
    expect(result.exports).toMatchObject([{ blocked: true, truncated: true, json: true }]);
    expect(result.evalResult).toMatchObject({
      complete: true,
      body: expect.stringContaining('fixture.json 测试 ) ; after'),
    });
    expect(result.evalResult.trace[2]).toMatchObject({
      inputTrusted: false,
      ok: true,
      bytes: result.exports[0].bytes,
      format: 'json',
    });
    expect(JSON.stringify(result.evalResult)).not.toContain('a'.repeat(100));
  },
  20000,
);

real.each([
  [fields + '<button>Save</button>', [save, restore]],
  [fields, [{ ...literal, format: 'txt' }]],
  ['<input type="file" id="load" disabled>', [{ ...literal, target: '#load' }]],
  ['<input type="file" id="load"><input type="file" id="load">', [{ ...literal, target: '#load' }]],
  ['<input type="password" id="load">', [{ ...literal, target: '#load' }]],
] as const)(
  'refuses an unavailable export, mismatched type or ambiguous file input %#',
  async (html, steps) => {
    const result = await probe(html, [...steps]);
    expect(result.evalResult.complete).toBe(false);
    expect(result.evalResult.trace.at(-1)).toMatchObject({ ok: false, notice: expect.any(String) });
  },
  20000,
);

real.each([
  ['application/octet-stream', 16],
  ['application/json', 262145],
  ['text/html', 16],
  ['application/json-seq', 16],
] as const)(
  'does not replay unrelated or oversized downloads %s %i',
  async (mime, size) => {
    const result = await probe(
      '<input id="load" type="file"><button>Save</button><script>' +
        'document.querySelector("button").onclick=()=>{const a=document.createElement("a");a.download="untrusted.txt";' +
        'a.href=URL.createObjectURL(new Blob(["x".repeat(' +
        size +
        ')],{type:' +
        JSON.stringify(mime) +
        '}));a.click()}</script>',
      [save, restore],
    );
    expect(result.exports).toMatchObject([{ blocked: true }]);
    expect(result.evalResult.trace[1]).toMatchObject({
      ok: false,
      notice: expect.stringContaining('no verified'),
    });
  },
  20000,
);
