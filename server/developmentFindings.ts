import { objectFrom } from './delivery';
import { allowedCall, type ResponseForm } from './protocol';

export type Finding = {
  files: string[];
  level: 'blocking' | 'important' | 'polish';
  evidence: string;
  action: string;
  test: string;
};

export function findingsForm(files: string[]): ResponseForm {
  const detail = { type: 'string' };
  const tool = {
    name: 'submit_findings',
    description: '提交本次独立复查的问题和验证办法。核实没有问题时提交空数组。只能报告已授权的文件。',
    parameters: {
      type: 'object',
      required: ['issues'],
      additionalProperties: false,
      properties: {
        issues: {
          type: 'array',
          items: {
            type: 'object',
            required: ['level', 'files', 'evidence', 'action', 'test'],
            additionalProperties: false,
            properties: {
              files: { type: 'array', items: { type: 'string', enum: files } },
              level: { type: 'string', enum: ['blocking', 'important', 'polish'] },
              evidence: detail,
              action: detail,
              test: detail,
            },
          },
        },
      },
    },
  };
  return {
    tool,
    advisory: true,
    read(calls, text, root) {
      if (!calls.length) return text;
      if (calls.length !== 1 || calls[0].name !== tool.name) return '{}';
      const call = calls[0];
      // Leave complete, scoped rows usable even if a sibling row needs repair.
      return JSON.stringify(
        allowedCall(call, [tool], root)
          ? call.arguments
          : { invalidToolForm: true, issues: call.arguments.issues },
      );
    },
  };
}

function parseReport(text: string, files: string[]) {
  const answer = objectFrom(text);
  if (!Array.isArray(answer.issues)) return { complete: false, issues: [] };
  const valid = (s: unknown) => typeof s === 'string' && !!s.trim() && s.length <= 1800 && !s.includes('\0');
  const issues = answer.issues.flatMap((issue): Finding[] => {
    if (
      !issue ||
      typeof issue !== 'object' ||
      Object.keys(issue).length !== 5 ||
      !['blocking', 'important', 'polish'].includes(issue.level) ||
      !Array.isArray(issue.files) ||
      !issue.files.length ||
      !issue.files.every((f: unknown) => typeof f === 'string' && files.includes(f)) ||
      ![issue.evidence, issue.action, issue.test].every(valid)
    )
      return [];
    const { files: targets, level, evidence, action, test } = issue;
    return [{ files: [...new Set<string>(targets)], level, evidence, action, test }];
  });
  return { complete: Object.keys(answer).length === 1 && issues.length === answer.issues.length, issues };
}

export function readFindings(text: string, files: string[]) {
  return parseReport(text, files).issues;
}

// A failed report isn't an all-clear. Ask only the same reviewer once,
// without revealing other reviewers' conclusions or permitting edits.
export async function collectFindings(text: string, files: string[], repair?: () => Promise<string>) {
  const first = parseReport(text, files);
  if (first.complete || !repair) return first;
  const second = parseReport(await repair(), files);
  const unique = new Map([...first.issues, ...second.issues].map((item) => [JSON.stringify(item), item]));
  return { complete: second.complete && second.issues.length > 0, issues: [...unique.values()] };
}
