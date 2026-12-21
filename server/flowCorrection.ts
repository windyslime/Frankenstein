import { objectFrom } from './delivery';
import { allowedCall, type ResponseForm } from './protocol';
import { registeredMethod } from './publicSurface';
import { readFlows, validFlowStep } from './userFlows';

function stepForm(ids: string[]): ResponseForm {
  const point = { type: 'array', items: { type: 'number' } };
  const tool = {
    name: 'repair_flow_steps',
    description:
      '只补齐指定步骤的参数。每项带原 id。wait 用整数 ms，key 用 value，drag 用 from 和 to，wheel 用 dy。可省略冗余等待。不要指定动作、控件或文件。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['fixes'],
      properties: {
        fixes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id'],
            properties: {
              id: { type: 'string', enum: ids },
              ms: { type: 'integer' },
              omit: { type: 'boolean' },
              value: { type: 'string' },
              dy: { type: 'integer' },
              from: point,
              to: point,
              at: point,
            },
          },
        },
      },
    },
  };
  return {
    tool,
    read(calls, _text, root) {
      return calls.length === 1 && allowedCall(calls[0], [tool], root) ? JSON.stringify(calls[0].arguments) : '';
    },
  };
}

const repairable = new Set(['key', 'wait', 'click', 'doubleClick', 'hover', 'drag', 'wheel']);
type Correction = (form: ResponseForm, invalid: string) => Promise<string>;
type Item = Record<string, unknown>;

// Only a malformed gesture's parameters can be resubmitted. Keep the original
// goal, readout, targets, buttons, modifiers and order. No new action, file
// import, text entry, public API or arbitrary page script can be proposed.
export async function correctedFlows(text: string, methods: string[], correct: Correction) {
  const admitted = readFlows(text, methods);
  const { flows } = objectFrom(text);
  if (!Array.isArray(flows) || admitted.length === 4 || flows.length === admitted.length || flows.length > 4)
    return admitted;
  const needed = new Map<string, Item>();
  for (const [i, f] of flows.entries()) {
    if (
      !f ||
      typeof f.goal !== 'string' ||
      !f.goal.trim() ||
      f.goal.length > 300 ||
      (f.readout !== undefined && !registeredMethod(f.readout, methods)) ||
      !Array.isArray(f.steps) ||
      f.steps.length > 24 ||
      JSON.stringify(f.steps).length > 10000 ||
      !f.steps.every((s: Item) => validFlowStep(s) || (typeof s?.act === 'string' && repairable.has(s.act)))
    )
      continue;
    if (readFlows(JSON.stringify({ flows: [f] }), methods).length) continue;
    for (const [j, step] of f.steps.entries()) {
      if (!validFlowStep(step) || step.act === 'wait') needed.set(i + 1 + '.' + (j + 1), step);
    }
  }
  if (!needed.size) return admitted;
  const form = stepForm([...needed.keys()]);
  const input = [...needed].map(([id, step]) => ({ id, step }));
  const { fixes } = objectFrom(await correct(form, JSON.stringify(input)));
  if (!Array.isArray(fixes)) return admitted;
  const replacements = new Map<string, Item[]>();
  for (const fix of fixes) {
    if (!fix || typeof fix.id !== 'string' || replacements.has(fix.id)) return admitted;
    const { id, omit, ...values } = fix;
    const step = needed.get(id);
    if (!step || Object.keys(values).some((k) => !['ms', 'value', 'dy', 'at', 'from', 'to'].includes(k)))
      return admitted;
    if (omit === true) {
      if (step.act !== 'wait' || Object.keys(values).length) return admitted;
      replacements.set(id, []);
      continue;
    }
    // A keyboard correction may fix a code/key spelling, not substitute
    // another operation (for example, a rejected shortcut with Delete).
    if (step.act === 'key' && values.value !== step.value) {
      const key = values.value;
      if (
        typeof key !== 'string' ||
        key.length !== 1 ||
        !(
          (key === ' ' && step.value === 'Space') ||
          step.value === 'Key' + key.toUpperCase() ||
          step.value === 'Digit' + key
        )
      )
        continue;
    }
    const next: Item = { act: step.act, ...values };
    for (const key of ['target', 'toTarget', 'button', 'modifiers', 'holdMs']) {
      if (Object.hasOwn(step, key)) next[key] = step[key];
    }
    if (validFlowStep(next)) replacements.set(id, [next]);
  }
  const result = flows.map((f, i) =>
    !Array.isArray(f?.steps)
      ? f
      : {
          ...f,
          steps: f.steps.flatMap((step: Item, j: number) => replacements.get(i + 1 + '.' + (j + 1)) ?? [step]),
        },
  );
  return readFlows(JSON.stringify({ flows: result }), methods);
}
