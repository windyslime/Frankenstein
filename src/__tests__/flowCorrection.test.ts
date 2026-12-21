// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { correctedFlows } from '../../server/flowCorrection';
import type { ResponseForm } from '../../server/protocol';

const click = { act: 'click', target: '#save' };
const good = { goal: 'save', steps: [click] };
const broken = {
  goal: 'move',
  steps: [
    click,
    { act: 'wait', value: '200' },
    { act: 'drag', target: '#preview', start: [0, 0], end: [1, 1] },
    { act: 'key', value: 'Space' },
  ],
};
const plan = (...flows: unknown[]) => JSON.stringify({ flows });
function reply(form: ResponseForm, fixes: unknown[]) {
  return form.read([{ name: 'repair_flow_steps', id: 'test', arguments: { fixes } }], '{}', process.cwd());
}
it('repairs only invalid parameters using a single data-only tool and preserves valid steps and methods', async () => {
  const input = plan(good, broken);
  const repair = vi.fn(async (form: ResponseForm, data: string) => {
    expect(data).not.toContain('#save');
    expect(form.tool.name).toBe('repair_flow_steps');
    return reply(form, [
      { id: '2.2', ms: 200 },
      { id: '2.3', from: [0, 0], to: [1, 1] },
      { id: '2.4', value: ' ' },
    ]);
  });
  const result = await correctedFlows(input, [], repair);
  expect(repair).toHaveBeenCalledOnce();
  expect(result).toEqual([
    good,
    {
      goal: 'move',
      steps: [
        click,
        { act: 'wait', ms: 200 },
        { act: 'drag', target: '#preview', from: [0, 0], to: [1, 1] },
        { act: 'key', value: ' ' },
      ],
    },
  ]);
});
it('keeps validated paths on a malformed correction, duplicate references or changed targets', async () => {
  for (const patches of [
    [{ id: '1.1', ms: 50 }],
    [
      { id: '2.2', ms: 80 },
      { id: '2.2', ms: 200 },
    ],
    [{ id: '2.2', ms: 9000 }],
    [{ id: '2.2', ms: 400, target: '#other' }],
    [{ id: '2.2', act: 'click', ms: 100 }],
  ])
    expect(
      await correctedFlows(plan(good, { goal: 'x', steps: [click, { act: 'wait' }] }), [], async (form) =>
        reply(form, patches),
      ),
    ).toEqual([good]);
});
it('will not repair unknown actions, inject file inputs or relax the registered method restriction', async () => {
  const repair = vi.fn(async () => {
    throw Error('unexpected repair');
  });
  const input = plan(
    good,
    { ...broken, readout: 'window.unregistered' },
    { goal: 'unknown', steps: [{ act: 'navigate', url: 'outside' }] },
    { goal: 'files', steps: [{ act: 'importText', target: '#x', path: 'other.json' }] },
  );
  expect(await correctedFlows(input, [], repair)).toEqual([good]);
  expect(await correctedFlows(plan(good), [], repair)).toEqual([good]);
  expect(repair).not.toHaveBeenCalled();
});
it('can shorten a path only by omitting a wait and revalidates the entire sequence', async () => {
  const actions = Array(12).fill(click);
  const text = plan({ goal: 'long', steps: [...actions, { act: 'wait', ms: 50 }] });
  expect(await correctedFlows(text, [], async (f) => reply(f, [{ id: '1.13', omit: true }]))).toEqual([
    { goal: 'long', steps: actions },
  ]);
  expect(await correctedFlows(text, [], async (f) => reply(f, [{ id: '1.12', omit: true }]))).toEqual([]);
  const bad = plan({ goal: 'bad', steps: [{ act: 'drag', target: '#main' }] });
  expect(await correctedFlows(bad, [], async (f) => reply(f, [{ id: '1.1', omit: true }]))).toEqual([]);
  expect(await correctedFlows(bad, [], async (f) => reply(f, [{ id: '1.1', from: [-1, 0], to: [1, 1] }]))).toEqual(
    [],
  );
});
it('does not spend a retry when the flow allowance is already full', async () => {
  const repair = vi.fn();
  expect(await correctedFlows(plan(good, good, good, good, broken), [], repair)).toHaveLength(4);
  expect(repair).not.toHaveBeenCalled();
});

it('never substitutes a new gesture or a different key for an unsupported shortcut', async () => {
  const attempt = (row: unknown) => JSON.stringify({ fixes: [{ id: '1.1', ...(row as object) }] });
  for (const step of [{ act: 'key', value: 'Control+V' }, { act: 'key' }]) {
    const input = plan({ goal: 'no change', steps: [step] });
    for (const row of [{ value: 'Delete' }, { value: ' ' }, { act: 'click', target: '#send' }])
      expect(await correctedFlows(input, [], async () => attempt(row))).toEqual([]);
  }
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'plays a repaired drag and trusted keyboard gesture through the isolated document',
  async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { pageSurvey } = await import('../../server/userFlows');
    const { inspectWorkspaceWebpage } = await import('../../server/headlessInspect');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-flow-correction-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'index.html'),
        [
          '<body style="background:linear-gradient(white,teal)"><button id="save">Start</button>',
          '<div id="preview" tabindex="0" style="width:400px;height:200px;background:tomato"></div><output></output>',
          '<script>const el=document.querySelector("#preview"),out=document.querySelector("output");',
          'el.onpointerdown=e=>{el.focus();out.textContent="dragged"};',
          'el.onkeydown=e=>{if(e.isTrusted)out.textContent+=" "+e.code}</script>',
        ].join('\n'),
      );
      const [flow] = await correctedFlows(plan(broken), [], async (form) =>
        reply(form, [
          { id: '1.2', ms: 100 },
          { id: '1.3', from: [0.1, 0.15], to: [0.8, 0.6] },
          { id: '1.4', value: ' ' },
        ]),
      );
      const report = await inspectWorkspaceWebpage({
        workspacePath: dir,
        signal: new AbortController().signal,
        driveInput: true,
        waitMs: 320,
        isolatedWorld: true,
        evalScript: pageSurvey([...flow.steps, { act: 'key', value: 'Control+Shift+z' }]),
      });
      expect(report.evalResult).toMatchObject({
        complete: true,
        body: expect.stringContaining('dragged Space KeyZ'),
      });
      expect((report.evalResult as { trace: unknown[] }).trace.slice(-2)).toMatchObject([
        { inputTrusted: true, keyHit: { code: 'Space', role: 'div' } },
        { inputTrusted: true, keyHit: { code: 'KeyZ', role: 'div' } },
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  20000,
);
