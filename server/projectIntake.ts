import { isDeepStrictEqual } from 'node:util';
import { pageFile } from './contract';
import { inspectReading } from './alignment';
import {
  CONSTRAINT_NAMES,
  CONSTRAINT_VALUES,
  DIFF_OPERATIONS,
  PROBE_KINDS, API_METHODS, PROBE_RELATIONS, TIMING_COMPARISONS,
  ROUTING_MODES,
  ROUTING_SCOPES,
} from '../src/types/verification';
import type { ModelToolCall, ToolDefinition } from './tools';
import { allowedCall, exampleValueSchema, type ResponseForm } from './protocol';

const permissions = {
  type: 'object',
  additionalProperties: false,
  required: CONSTRAINT_NAMES,
  properties: Object.fromEntries(CONSTRAINT_NAMES.map((k) => [k, { type: 'string', enum: CONSTRAINT_VALUES }])),
};

const string = { type: 'string' };
const strings = { type: 'array', items: string };
const boolean = { type: 'boolean' };
const integer = { type: 'integer' };
const object = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

// This wire shape advertises the union of fields. The ordinary per-kind
// validator remains authoritative for paths, bounds and field combinations.
const requestFields={
  method:{...string,enum:API_METHODS},url:string,status:integer,body:string,pointer:string,expected:exampleValueSchema,
  maxMs:{type:'number'},comparison:{...string,enum:TIMING_COMPARISONS},
};
const probe=object({
  kind:{...string,enum:PROBE_KINDS},file:string,...requestFields,
  next:{type:'array',items:object({...requestFields,restart:boolean,concurrent:boolean},['method','url','status'])},
  left:string,right:string,relation:{...string,enum:PROBE_RELATIONS},handler:string,
  width:integer,height:integer,target:string,click:string,input:string,value:string,text:string,
  beforeText:string,repeatText:string,separateFrom:string,command:string,samples:integer,warmups:integer,
  statistic:{...string,enum:['median','p95']},maxRssMiB:{type:'number'},expectedOutput:string,
},['kind','file']);

// Each row carries its own check. Only the shape changes on conversion to
// the shared alignment protocol. No default path, permission or command.
export const projectIntake: ToolDefinition = {
  name: 'submit_requirements',
  description: '提交本次独立阅读的交付范围、执行限制和必验项。每项直接写检查类型和对应参数。',
  parameters: object(
    {
      what: string,
      why: string,
      how: strings,
      restrictions: strings,
      preferences: strings,
      constraints: permissions,
      routing: object({
        providerId: string,
        highRisk: boolean,
        continuation: boolean,
        mode: { type: 'string', enum: ROUTING_MODES },
        excludedExecutorIds: strings,
        requiredSkills: strings,
        assignments: {
          type: 'array',
          items: object({ slotId: string, modelId: string, scope: { type: 'string', enum: ROUTING_SCOPES } }, [
            'slotId',
            'modelId',
            'scope',
          ]),
        },
      }),
      requirements: {
        type: 'array',
        items: object(
          {
            text: { ...string, description: '原文要求的一组相关行为、边界和预期结果。' },
            kind: { type: 'string', enum: ['diff', 'browser', 'replay', 'command', 'workflow', 'assertion'] },
            probe,
            target: { ...string, description: 'diff 必填，用户要求交付的新文件或更改的现有文件相对路径。' },
            operation: { type: 'string', enum: DIFF_OPERATIONS },
            entry: { ...string, description: 'browser 或 replay 必填，页面入口。' },
            width: integer,
            height: integer,
            fps: { type: 'number', description: '仅 replay 可用。原文明确要求的导出帧率，每个不同的必要帧率单列一项。' },
            visualReview: boolean,
            screenshot: boolean,
            selector: string,
            assert: { type: 'string', enum: ['visible'] },
            command: string,
            exitCode: integer,
            rule: { type: 'string', enum: ['noCommands'] },
            anyOf: string,
          },
          ['text', 'kind'],
        ),
      },
      remember: strings,
      question: string,
      note: string,
    },
    ['what', 'why', 'constraints', 'requirements', 'question'],
  ),
};

export function projectReadingResult(calls: ModelToolCall[], text: string, root: string) {
  // Providers lacking a native response still use the full legacy parser.
  if (!calls.length) return text;
  // A reader can miss the constraints object. Keep the remaining fields
  // verbatim for a restricted correction. This shape still fails inspection.
  const [call] = calls;
  const required = projectIntake.parameters.required as string[];
  const shape = Object.hasOwn(call.arguments, 'constraints')
    ? projectIntake
    : {
        ...projectIntake,
        parameters: { ...projectIntake.parameters, required: required.filter((key) => key !== 'constraints') },
      };
  if (calls.length !== 1 || !allowedCall(call, [shape], root)) {
    const banned = new Set<string>(),
      questions = new Set<string>();
    for (const { arguments: args } of calls) {
      const limits = args.constraints as Record<string, unknown> | undefined;
      for (const name of CONSTRAINT_NAMES) if (limits?.[name] === 'forbidden') banned.add(name);
      if (typeof args.question === 'string' && args.question.trim()) questions.add(args.question);
    }
    // An invalid form must fail inspectReading. Retain vetoes when the
    // normal format-repair path asks this reader for a fresh submission.
    return JSON.stringify({
      schemaVersion: 2,
      invalidToolForm: true,
      constraints: Object.fromEntries([...banned].map((k) => [k, 'forbidden'])),
      question: [...questions].join('\n'),
    });
  }
  const { requirements, ...fields } = calls[0].arguments;
  const acceptance = (requirements as Record<string, unknown>[]).map(({ text, ...check }) => ({
    text,
    checks: [check],
  }));
  return JSON.stringify({ schemaVersion: 2, ...fields, acceptance });
}

export const nativeReading: ResponseForm = { tool: projectIntake, read: projectReadingResult };

export function permissionRepair(draft: string, root: string): ResponseForm | undefined {
  const checked = inspectReading(draft, root);
  if (checked.ok || checked.issues.length !== 1 || checked.issues[0].path !== 'constraints') return;
  let data;
  try {
    data = JSON.parse(draft);
  } catch {
    return;
  }
  if (!data || Object.hasOwn(data, 'constraints')) return;
  const tool: ToolDefinition = {
    name: 'clarify_permissions',
    description: '只补全缺少的执行权限，不能更改需求、交付范围和原有疑问。',
    parameters: permissions,
  };
  return {
    tool,
    read(calls, _text, workspace) {
      if (calls.length !== 1 || !allowedCall(calls[0], [tool], workspace)) return draft;
      return JSON.stringify({ ...data, constraints: calls[0].arguments });
    },
  };
}

export const originInstruction =
  'browser 包括宿主隔离站点通过 HTTP 读取同一工作区的 HTML、脚本、数据和素材，无需启动命令。network 只管访问该站点以外的服务。仅用隔离站点时，network 填 forbidden。';

// Both valid readers must already authorize the host browser and agree on
// all write targets. Ask only the reader who requested the wider permission
// to distinguish local HTTP from an external service. No answer grants a tool.
export function networkScopeRepair(drafts: string[], root: string) {
  if (drafts.length !== 2) return;
  const requests = drafts.map((draft) => {
    const check = inspectReading(draft, root);
    if (!check.ok) return;
    const { data, acceptance, constraints, routing } = check.reading;
    if (
      data.question ||
      routing.highRisk ||
      constraints.browser !== 'permitted' ||
      constraints.commands !== 'forbidden'
    )
      return;
    const targets = new Set<string>(),
      entries = new Set<string>();
    for (const row of acceptance)
      for (const item of row.checks) {
        if (item.anyOf) return;
        if (item.kind === 'diff') targets.add(item.target);
        else if (item.kind === 'browser' || item.kind === 'replay') {
          if (!item.entry) return;
          entries.add(pageFile(root, item.entry));
        } else if (item.kind !== 'workflow' || item.rule !== 'noCommands') return;
      }
    if (!entries.size || [...entries].some((entry) => !targets.has(entry))) return;
    return { data, constraints, entries: [...entries].sort(), targets: [...targets].sort() };
  });
  const index = requests.findIndex((r) => r?.constraints.network === 'permitted');
  const request = requests[index],
    other = requests[1 - index];
  if (
    !request ||
    !other ||
    other.constraints.network !== 'forbidden' ||
    !isDeepStrictEqual(request.entries, other.entries) ||
    !isDeepStrictEqual(request.targets, other.targets)
  )
    return;
  const tool: ToolDefinition = {
    name: 'classify_page_resources',
    description: '判明自测所需资源的来源。列出全部本地入口。涉及站外请求选 external，无法确认则选 unclear。',
    parameters: object(
      {
        scope: { type: 'string', enum: ['workspace_origin', 'external', 'unclear'] },
        entries: { type: 'array', items: { type: 'string', enum: request.entries } },
      },
      ['scope', 'entries'],
    ),
  };
  const form: ResponseForm = {
    tool,
    read(calls, _text, workspace) {
      const call = calls[0];
      if (
        calls.length !== 1 ||
        !allowedCall(call, [tool], workspace) ||
        call.arguments.scope !== 'workspace_origin' ||
        !Array.isArray(call.arguments.entries) ||
        !isDeepStrictEqual([...call.arguments.entries].sort(), request.entries)
      )
        return drafts[index];
      return JSON.stringify({ ...request.data, constraints: { ...request.constraints, network: 'forbidden' } });
    },
  };
  return { index, form };
}
