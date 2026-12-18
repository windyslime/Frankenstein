import type { TaskRecord } from '../src/types/domain';
import { objectFrom, strings, requiredProof } from './delivery';

export function propose(task: TaskRecord, request: string, drafts: string[], timestamp: string) {
  const readings = drafts.map(objectFrom);
  const lists = readings.map((r) => strings(r.criteria));
  if (lists.length !== 2 || lists.some((list) => !list.length))
    throw new Error('需求提取未返回两份有效清单，尚未执行。请重试或补充验收要求。');
  const criteria = [...new Set(lists.flat())];
  const questions = strings(readings.map((r) => r.question));
  const id = 'align-' + task.turnCount;
  task.brief.goal = typeof readings[0].goal === 'string' ? readings[0].goal : request.slice(0, 240);
  const types = ['replay', 'browser', 'command', 'document', 'diff'] as const;
  task.brief.acceptanceCriteria = criteria.map((text, i) => {
    const requires =
      requiredProof(text) ?? types.find((type) => readings.some((r) => strings(r[type]).includes(text)));
    return { id: 'C' + (i + 1), text, met: false, requires };
  });
  task.brief.openQuestions = questions;
  task.alignment = { request, itemId: id, confirmed: false, workspace: task.workspacePath! };
  task.stream.push({
    id,
    seq: task.stream.length + 1,
    kind: 'interview',
    timestamp,
    slotId: 'throat',
    roleTitle: '需求助手',
    interview: {
      question: [
        '请核对本轮必验项。两份清单已合并，标注「待核对」的条目只出现在其中一份。',
        ...criteria.map(
          (text, i) =>
            i + 1 + '. ' + text + (lists.every((l) => l.includes(text)) ? '' : ' **（待核对）**'),
        ),
        ...questions,
        '需要调整时，请直接补充要求，我会重新核对。',
      ].join('\n\n'),
      options: questions.length ? [] : [{ id: 'confirm', label: '确认需求，开始执行' }],
    },
  });
  task.running = false;
  task.state = '问清需求';
}
