import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RunFailure } from './failures';
import type { TaskRecord, ModelConfig, RigSlotAssignment, AnatomicalSlotId } from '../src/types/domain';
import type { ExecutionConstraints, RoutingChoices } from '../src/types/verification';
import type { FrozenRequirement, Intent } from '../src/types/runtime';
import { strings } from './delivery';
import {
  CHECK_FIELDS, PROBE_FIELDS, READING_FIELDS, ROUTING_FIELDS, CONSTRAINT_NAMES, CONSTRAINT_VALUES,
  DIFF_OPERATIONS, API_METHODS, TIMING_COMPARISONS, PROBE_RELATIONS, ROUTING_MODES, ROUTING_SCOPES,
} from '../src/types/verification';
import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import { explainIssues, inspectDecision, reconcile, type DraftCheck, type ReadingIssue } from './contract';
import { describeCheck, describeConstraints, describeRouting } from '../src/services/verificationLabels';
import { digest } from './runStore';

export interface CheckedReading {
  data: Record<string, unknown>;
  remember: string[];
  constraints: ExecutionConstraints;
  routing: RoutingChoices;
  acceptance: { text: string; checks: DraftCheck[] }[];
  source?: number;
}
export type ReadingCheck = { ok: true; reading: CheckedReading } | { ok: false; issues: ReadingIssue[]; bans?: (typeof CONSTRAINT_NAMES)[number][]; question?: string };

// Validate one independent reading without touching the other draft. Invalid
// output receives field-specific errors which can be fed back to the model for
// a bounded repair; a valid sibling never gets discarded because of it.
export function inspectReading(text: string, root: string): ReadingCheck {
  let data: Record<string, unknown> | undefined;
  let error = '';
  try {
    const block = text.trim();
    const fenced = /^\x60{3}(?:json)?\s*([\s\S]+?)\s*\x60{3}$/i.exec(block);
    const value = JSON.parse(fenced ? fenced[1] : block);
    if (value && typeof value === 'object' && !Array.isArray(value)) data = value as Record<string, unknown>;
    else error = '顶层必须是 JSON 对象';
  } catch (e) {
    error = 'JSON 无法解析：' + (e instanceof Error ? e.message : String(e));
  }
  if (!data) return { ok: false, issues: [{ path: '', message: error || 'JSON 无法解析' }] };
  const issues: ReadingIssue[] = [];
  for (const field of ['how', 'restrictions', 'preferences']) {
    const list = data[field];
    if (list !== undefined && (!Array.isArray(list) || list.length > 120 ||
        list.some(v => typeof v !== 'string' || !v.trim() || v.length > 8000)))
      issues.push({ path: field, message: field + ' 必须是最多 120 条非空字符串数组' });
  }
  if (typeof data.note === 'string') data.note = data.note.trim() ? [data.note] : [];
  if (data.note !== undefined && (!Array.isArray(data.note) || data.note.length > 12 ||
      data.note.some(n => typeof n !== 'string' || !n.trim() || n.length > 1000)))
    issues.push({ path: 'note', message: '备注应为字符串或最多 12 条非空字符串，每条最多 1000 字' });
  if (Array.isArray(data.question) && data.question.length <= 12 &&
      data.question.every(q => typeof q === 'string' && q.trim() && q.length <= 1000))
    data.question = data.question.join('\n');
  for (const field of ['what', 'why', 'question']) {
    if (data[field] !== undefined && typeof data[field] !== 'string')
      issues.push({ path: field, message: field + ' 必须为字符串' });
  }
  const checked = inspectDecision(data, root);
  if (!checked.ok || issues.length) {
    const limits = data.constraints as Record<string, unknown> | undefined;
    return {
      ok: false, issues: checked.ok ? issues : [...issues, ...checked.issues],
      bans: CONSTRAINT_NAMES.filter(key => limits?.[key] === 'forbidden'),
      question: typeof data.question === 'string' ? data.question.trim() : undefined,
    };
  }
  return { ok: true, reading: { ...checked.reading, data } };
}

// Prompt appended to the original request when one reading needs a bounded
// schema repair. It contains only that model's own draft and the field errors;
// the sibling draft is never disclosed.
export function readingRepairNote(original: string, issues: ReadingIssue[]): string {
  return [
    '上一次返回的需求清单没有通过校验。请只修正下面指出的字段问题，保留其余正确内容，重新输出一个完整 JSON 对象（不要解释、不要代码块）。',
    '校验错误：' + explainIssues(issues),
    '你上一次的输出：\n' + original,
    '常见修正：document 只写 {"kind":"document"}，删除 target/contains；probe 必须放在 {"kind":"assertion","probe":{...}} 内且 file 必填；' +
      'routing.mode 只能是 ' + ROUTING_MODES.join('/') + '，routing.assignments 必须有 slotId/modelId/scope；未知字段一律删除。',
  ].join('\n\n');
}

function alignmentDigest(task: TaskRecord) {
  const a = task.alignment!;
  return digest([a.version, a.request, a.workspace, a.workspaceRevision, a.intent, a.schemaVersion,
    a.constraints, a.routing, a.remember, task.brief.acceptanceCriteria, task.brief.openQuestions,
    task.preferences?.providerId, task.preferences?.mode ?? 'auto']);
}

export function freezeRequirement(task: TaskRecord, currentRevision: string): FrozenRequirement {
  const board = task.runtime;
  const draft = task.alignment;
  const interview = task.stream.find(s => s.id === draft?.itemId)?.interview;
  if (draft && draft.schemaVersion !== 2) throw new RunFailure('requirement', '旧清单缺少验证目标和执行限制，请补充要求后重新确认');
  if (!board || !draft?.intent || draft.confirmed || board.state !== 'AwaitingConfirmation' ||
      !draft.constraints || !draft.routing || !draft.version || draft.request !== board.originalRequest ||
      draft.workspace !== task.workspacePath || draft.version !== board.requirementVersion ||
      draft.workspaceRevision !== currentRevision || draft.digest !== alignmentDigest(task) ||
      task.brief.openQuestions.length || !task.brief.acceptanceCriteria.length ||
      task.brief.acceptanceCriteria.some(c => !c.checks?.length) ||
      !interview?.options.some(o => o.id === 'confirm'))
    throw new RunFailure('requirement', '工作区或验收清单已变更，请重新核对需求');
  const snapshot = structuredClone({
    schemaVersion: draft.schemaVersion, constraints: draft.constraints, routing: draft.routing, remember:draft.remember,
    version: draft.version, request: draft.request, intent: draft.intent,
    workspace: draft.workspace, workspaceRevision: currentRevision,
    confirmedAt: new Date().toISOString(), acceptance: task.brief.acceptanceCriteria,
  });
  return { ...snapshot, digest: digest(snapshot) };
}

interface Selection {
  models: ModelConfig[];
  slots: Record<AnatomicalSlotId, RigSlotAssignment>;
  coordinatorId: string;
  providerId?: string;
}

export function propose(task: TaskRecord, request: string, drafts: string[], timestamp: string,
  selection?: Selection, registeredOutputs?: readonly string[]) {
  if (drafts.length !== 2 || !task.workspacePath) throw new RunFailure('requirement', '需要两份独立清单和工作区');
  const root = task.workspacePath!;
  const outcomes = drafts.map(text => inspectReading(text, root));
  const readings: CheckedReading[] = outcomes.flatMap((outcome, index) => outcome.ok
    ? [{ ...outcome.reading, source: index + 1 }] : []);
  if (!readings.length) {
    const detail = outcomes.map((outcome, index) =>
      '第 ' + (index + 1) + ' 份：' + (outcome.ok ? '' : explainIssues(outcome.issues))).join('；');
    throw new RunFailure('requirement', '两份需求清单均未通过校验：' + detail);
  }

  // Questions always require an answer. Wording suggestions are a separate
  // non-blocking field, independent of the language of the request.
  const questions = strings(outcomes.map(r => r.ok ? r.reading.data.question : r.question));
  for (const outcome of outcomes) {
    if (outcome.ok) continue;
    // A malformed reading may further restrict a proposal, never grant access.
    for (const key of outcome.bans ?? []) {
      if (key === 'network' && readings[0].constraints.network === 'permitted')
        questions.push('联网限制存在冲突，请确认是否需要联网。');
      readings[0].constraints[key] = 'forbidden';
    }
  }
  const contentNotes = strings(readings.flatMap(r => strings(r.data.note)));
  const notes = [...contentNotes];
  if (readings.length === 1) notes.push('只有第 ' + readings[0].source + ' 份清单通过校验，请核对操作与权限。');
  // The host declares output files, never input files. Both readings must
  // already require the exact path. Do this before freezing or signing the
  // proposal, and never reinterpret "create" as permission to overwrite.
  for (const file of registeredOutputs ?? []) {
    const checks = readings.map(r => r.acceptance.flatMap(c => c.checks.filter(
      (k): k is Extract<DraftCheck,{kind:'diff'}> => k.kind === 'diff' && !k.anyOf && k.target === file)));
    if (checks.length !== 2 || checks.some(group => !group.length)) {
      questions.push('两份清单未共同确认登记产物 ' + file + '。');
      continue;
    }
    const operations = checks.flat();
    if (fs.existsSync(path.join(root,file))) {
      if (operations.some(c => c.operation === 'create')) questions.push(file + ' 已存在，不能按新建文件交付。');
    } else if (operations.some(c => c.operation === 'modify')) {
      if (operations.some(c => c.operation === 'create') || checks.every(g => g.some(c=>c.operation === 'modify')))
        questions.push('初始工作区缺少要求修改的文件 ' + file + '，请核对提交方式。');
      else {
        for (const change of operations) change.operation = 'create';
        notes.push('初始工作区没有登记产物 ' + file + '，本次按新建验收。');
      }
    }
  }
  const { contract, acceptance } = reconcile(readings, root, questions, request);
  if (contract.remember?.some(line => !request.includes(line))) {
    questions.push('长期偏好缺少对应原文，请明确需要保存的要求。');
    contract.remember = [];
  }
  const route = contract.routing;
  const selected = selection?.providerId ?? task.preferences?.providerId;
  if (selected) {
    if (route.providerId && selected !== route.providerId) questions.push('提取的服务商与当前限制不同，请核对服务商选择。');
    route.providerId = selected;
  }
  if (selection) {
    // `providerId` already excludes every other provider. Drop entries that
    // name a provider instead of a model, or a model outside the selected
    // provider, because those exclusions add no further restriction.
    if (route.providerId) {
      const modelIds = new Set(selection.models.map(m => m.id));
      const providerIds = new Set(selection.models.map(m => m.providerId));
      const inProvider = new Set(selection.models.filter(m => m.providerId === route.providerId).map(m => m.id));
      route.excludedExecutorIds = (route.excludedExecutorIds ?? []).filter(id => {
        if (!modelIds.has(id) && providerIds.has(id)) return false;
        if (modelIds.has(id) && !inProvider.has(id)) return false;
        return true;
      });
    }
    const models = selection.models.filter(m => !route.providerId || route.providerId === m.providerId);
    if (route.providerId && !models.some(m => m.id === selection.coordinatorId))
      questions.push('主控与指定服务商不一致，请先选择对应主控，再补充要求。');
    const excluded = new Set(route.excludedExecutorIds);
    for (const id of excluded) if (!selection.models.some(m => m.id === id))
      questions.push('找不到要排除的模型 ' + id + '，请核对模型编号。');
    if (!models.some(m => m.capabilities.toolCalls && !excluded.has(m.id)))
      questions.push('没有符合条件的执行模型，请核对服务商和排除范围。');
    for (const a of route.assignments ?? []) {
      const model = models.find(m => m.id === a.modelId);
      const slot = selection.slots[a.slotId];
      if (!model || (['right_arm','left_arm'].includes(a.slotId) && (excluded.has(a.modelId) || !model.capabilities.toolCalls)))
        questions.push(a.slotId + ' 指定的模型不符合执行范围，请核对。');
      if (slot.locked && slot.modelId !== a.modelId) questions.push(a.slotId + ' 已锁定，请先核对分工。');
      if (a.slotId === 'head' && a.modelId !== selection.coordinatorId)
        questions.push('指定的主控与界面选择不同，请先切换主控。');
    }
  }
  const preferred = task.preferences?.mode;
  if (preferred && preferred !== 'auto') {
    if (route.mode && preferred !== route.mode) questions.push('需求指定的执行模式与当前选择不同，请核对。');
    route.mode = preferred;
  }

  const global = route.assignments?.filter(a => a.scope === 'global') ?? [];
  const confirmLabel = ['确认需求', global.length && '更改全局分工（' + global.map(a=>a.slotId).join('、') + '）',
    contract.remember?.length && '保存项目偏好', '开始执行'].filter(Boolean).join('，');
  const id = 'align-' + randomUUID();
  const intent: Intent = {
    what: strings([readings[0].data.what])[0] ?? request,
    why: strings([readings[0].data.why])[0] ?? '',
    ...(contentNotes.length > 0 && { notes: contentNotes }),
    how: strings(readings.flatMap(r => strings(r.data.how))),
    constraints: strings(readings.flatMap(r => strings(r.data.restrictions))),
    preferences: strings(readings.flatMap(r => strings(r.data.preferences))),
  };
  task.brief.goal = intent.what;
  task.brief.acceptanceCriteria = acceptance;
  task.brief.openQuestions = [...new Set(questions)];
  task.alignment = { ...contract, request, itemId: id, confirmed: false, workspace: task.workspacePath, intent,
    version: task.runtime?.requirementVersion, workspaceRevision: task.runtime?.workspaceRevision };
  task.alignment.digest = alignmentDigest(task);
  task.stream.push({
    id, seq: task.stream.length + 1, kind: 'interview', timestamp, slotId: 'throat', roleTitle: '需求助手',
    interview: {
      question: [
        intent.what, intent.why && '目的　' + intent.why,
        intent.how.length ? '指定做法　' + intent.how.join('、') : '',
        intent.constraints.length ? '限制　' + intent.constraints.join('、') : '',
        intent.preferences.length ? '偏好　' + intent.preferences.join('、') : '',
        '执行范围　' + describeConstraints(contract.constraints) + '（仍须遵守工作区权限）',
        ...describeRouting(route),
        ...(contract.remember ?? []).map(line => '保存项目偏好　' + line),
        acceptance.length && '请核对本轮必验项。标注「待核对」的条目只出现在一份清单中。',
        ...acceptance.map(c => c.id + '　' + c.text + (c.readings?.length === 2 ? '' : ' **（待核对）**') +
          '\n' + c.checks!.map(describeCheck).join('\n')),
        ...(notes.length ? ['备注（不影响确认，可一并查看）　' + notes.join('；')] : []),
        ...task.brief.openQuestions, '需要调整时，请直接补充要求，我会重新核对。',
      ].filter(Boolean).join('\n\n'),
      options: questions.length ? [] : [{ id: 'confirm', label: confirmLabel }],
    },
  });
  task.running = false;
  task.state = '问清需求';
}

// Minimal legal examples shared with the validator tests. Keep these in sync
// with CHECK_FIELDS / PROBE_FIELDS in src/types/verification.ts.
export const readingExamples = {
  document: { kind: 'document' },
  data: { kind: 'assertion', probe: { kind: 'data', file: 'order.json', pointer: '/sku', expected: '012' } },
  api: { kind: 'assertion', probe: { kind: 'api', file: 'service.mjs', method: 'GET', url: '/health', status: 200 } },
  viewport: { kind: 'assertion', probe: { kind: 'viewport', file: 'shop.html', width: 390, height: 844, target: '#title', separateFrom: '#cart' } },
  interaction: {
    kind: 'assertion',
    probe: { kind: 'interaction', file: 'shop.html', width: 390, height: 844, target: '#result', input: '#q', value: 'red', text: 'Red' },
  },
  performance: {
    kind: 'assertion',
    probe: { kind: 'performance', file: 'bench.js', command: 'node bench.js', maxMs: 2000, comparison: 'lt' },
  },
  routing: {
    mode: 'standard',
    assignments: [{ slotId: 'left_arm', modelId: 'provider-id:model-id', scope: 'task' }],
  },
} as const;

// One extraction protocol for both independent readings. These fields describe
// intent only. Policy decisions belong to the tool dispatcher. Field names and
// enum values come from src/types/verification.ts so prompt, validator and
// probe runner cannot drift apart silently.
const fieldList = (table: Record<string, readonly string[]>) => Object.entries(table)
  .map(([kind, fields]) => kind + '(' + fields.join(',') + ')').join('、');

export const readingProtocol = [
  '只返回 JSON 对象，限本轮明确要求。顶层 ' + READING_FIELDS.join(',') + '。schemaVersion=2，what 目标，why 目的，how/restrictions/preferences 为字符串数组。',
  '写作有文件和目的即列 diff，question 留空。正文、产品、版本、公告或来源待查只写 note 字符串，执行时查证，不虚构。',
  'constraints 含 ' + CONSTRAINT_NAMES.join('/') + '，值 ' + CONSTRAINT_VALUES.join('|') + '。禁用 forbidden，明确允许或现场必需 permitted，未提 unknown。network 仅明确联网时 permitted，否则 forbidden。禁浏览器写 browser。',
  'acceptance 数组，每项 {"text":"要求","checks":[...]}，全部必需。明确任选才给同项各选项相同 anyOf。check 的 kind 和可用字段：',
  fieldList(CHECK_FIELDS),
  'diff.target 相对路径，明确新建或修改已有文件才给 operation '+DIFF_OPERATIONS.join('|')+'，限定路径不代表存在。纯验证不加 diff。document 仅独立文稿，落盘用 diff。workflow.rule 仅 noCommands。history 跨轮修复。',
  'command 只抄用户要求运行的命令，exitCode 默认 0。数据或耗时用 probe，不另加命令。',
  'browser 截图，entry 保留查询与锚点。width/height 成对，不跨页面沿用。可见性用 selector 和 assert:"visible"。明示视觉评审用 visualReview:true，修排版后截图用 diff 和 browser，独立截图标 screenshot:true。运镜回放只用 replay，沿用已有轨迹。',
  '专项检查写 {"kind":"assertion","probe":{"kind":"...","file":"相对路径",...}}，file 必填。probe 其余字段：',
  fieldList(PROBE_FIELDS),
  'fullstack 需 browser、commands 许可和已知 HTML file、JS handler 的 handle(Request)。同一 /api/ 路径 POST 保存、GET 读取。pointer 指向请求和重开返回的同一字段，status 是 POST 成功码。input/click/target 为不同 #id，text 含一次合成 value，beforeText 不含。不编造接口。',
  'json 验解析，data 用 JSON Pointer 和标量 expected，保留类型及前导零。spatial 的 relation 限 ' + PROBE_RELATIONS.join('|') + '。',
  '本地 api、performance 需 commands:permitted，无需网络，命令明确禁用则 forbidden 并询问。api 的 method 限 '+API_METHODS.join('|')+'，url 以 / 开头，status 整数，pointer 和 expected 成对。next 数组沿用处理器及请求格式，restart:true 重启，concurrent:true 与前项并发，互斥。',
  'performance 的 command 直接引用 file，maxMs 毫秒，comparison '+TIMING_COMPARISONS.join('|')+'。明确多测且输出固定才给 samples(3..100)、warmups(0..10)、statistic(median|p95)、expectedOutput(去末尾空白)，可加 maxRssMiB。每次新进程。',
  '页面测量需 browser:permitted，给 HTML、宽高及 target。viewport 用 separateFrom 检查遮挡。互动用 click 或 input+value，target 读文字。text 操作后，beforeText 操作前，repeatText 再点击后。自验可见，不重复 browser。',
  'routing 只写明确要求，无要求给 {}，不填默认值。字段限 ' + ROUTING_FIELDS.join(',') + '。用精确 ID。mode ' + ROUTING_MODES.join('|') + '（快速、标准复核、竞争、协作）。assignments 给 slotId、modelId、scope（' + ROUTING_SCOPES.join('|') + '，本次、全局）。' +
    ANATOMICAL_SLOTS.map(s => s.roleTitle + '=' + s.id).join('，') + '。辅助执行 left_arm，独立审查 torso。确认后限渠道直接列 providerId，由确认卡授权，不重复提问。仅明确排除填 excludedExecutorIds。引用不算指定。高风险 highRisk:true，不推断 mode。',
  'remember:[]，仅长期偏好逐字摘引号内原文，禁存敏感信息。永久分工与排除也只写 routing。',
  '目标缺失或冲突才给 acceptance:[] 并在 question 询问。文稿资料待查写 note。',
  '示例中 mode 仅限明确指定标准复核，禁止套用：',
  ...Object.entries(readingExamples).map(([name, example]) => name + ' ' + JSON.stringify(example)),
].join('\n');
