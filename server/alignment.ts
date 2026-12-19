import type { TaskRecord } from '../src/types/domain';
import type { FrozenRequirement, Intent } from '../src/types/runtime';
import { objectFrom, strings, requiredProof } from './delivery';
import { digest } from './runStore';

const proofTypes = ['history', 'replay', 'browser', 'command', 'document', 'diff'] as const;
const fields = ['criteria', ...proofTypes, 'how', 'constraints', 'preferences'];
const key = (s: string) => s.replace(/[。.]$/, '').trim();

function reading(text: string) {
  const data = objectFrom(text);
  for (const field of fields) {
    const list = data[field];
    if (list !== undefined && (!Array.isArray(list) || list.length > 120 ||
        list.some(v => typeof v !== 'string' || !v.trim() || v.length > 8000)))
      throw new Error('需求清单格式不正确，请重新提取');
  }
  for (const field of ['goal', 'what', 'why', 'question']) {
    if (data[field] !== undefined && typeof data[field] !== 'string') throw new Error('需求字段格式不正确');
  }
  return data;
}

function alignmentDigest(task: TaskRecord) {
  const a = task.alignment!;
  return digest([a.version, a.request, a.workspace, a.workspaceRevision, a.intent,
    task.brief.acceptanceCriteria.map(c => [c.id, c.text, c.requires]), task.brief.openQuestions]);
}

export function freezeRequirement(task: TaskRecord, currentRevision: string): FrozenRequirement {
  const board = task.runtime;
  const draft = task.alignment;
  const interview = task.stream.find(s => s.id === draft?.itemId)?.interview;
  if (!board || !draft?.intent || draft.confirmed || board.state !== 'AwaitingConfirmation' ||
      draft.workspace !== task.workspacePath || draft.version !== board.requirementVersion ||
      draft.workspaceRevision !== currentRevision || draft.digest !== alignmentDigest(task) ||
      task.brief.openQuestions.length || !task.brief.acceptanceCriteria.length ||
      !interview?.options.some(o => o.id === 'confirm'))
    throw new Error('工作区或验收清单已变更，请重新核对需求');
  const snapshot = {
    version: draft.version, request: draft.request, intent: structuredClone(draft.intent),
    workspace: draft.workspace, workspaceRevision: currentRevision,
    confirmedAt: new Date().toISOString(), acceptance: structuredClone(task.brief.acceptanceCriteria),
  };
  return { ...snapshot, digest: digest(snapshot) };
}

export function propose(task: TaskRecord, request: string, drafts: string[], timestamp: string) {
  const readings = drafts.map(reading);
  const lists = readings.map(r => [...strings(r.criteria), ...proofTypes.flatMap(type => strings(r[type]))]);
  if (lists.length !== 2 || lists.some(list => !list.length))
    throw new Error('需求提取未返回两份有效清单，尚未执行。请重试或补充验收要求。');
  const criteria = [...new Map(lists.flat().map(text => [key(text), text])).values()];
  const questions = [...new Map(strings(readings.map(r => r.question))
    .map(q => [q.replace(/[？?。.]$/, '').trim(), q])).values()];
  const id = 'align-' + task.turnCount;
  const intent: Intent = {
    what: strings([readings[0].what, readings[0].goal])[0] ?? request,
    why: strings([readings[0].why])[0] ?? '',
    how: strings(readings.flatMap(r => strings(r.how))),
    constraints: strings(readings.flatMap(r => strings(r.constraints))),
    preferences: strings(readings.flatMap(r => strings(r.preferences))),
  };
  task.brief.goal = intent.what;
  task.brief.acceptanceCriteria = criteria.map((text, i) => {
    const requires = requiredProof(text) ?? proofTypes.find(type =>
      readings.some(r => strings(r[type]).some(v => key(v) === key(text))));
    return { id: 'C' + (i + 1), text, met: false, requires };
  });
  task.brief.openQuestions = questions;
  task.alignment = { request, itemId: id, confirmed: false, workspace: task.workspacePath!, intent,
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
        '请核对本轮必验项。两份清单已合并，标注「待核对」的条目只出现在其中一份。',
        ...criteria.map((text, i) =>
          i + 1 + '. ' + text + (lists.every(l => l.some(v => key(v) === key(text))) ? '' : ' **（待核对）**')),
        ...questions, '需要调整时，请直接补充要求，我会重新核对。',
      ].filter(Boolean).join('\n\n'),
      options: questions.length ? [] : [{ id: 'confirm', label: '确认需求，开始执行' }],
    },
  });
  task.running = false;
  task.state = '问清需求';
}
