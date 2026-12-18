import type { AcceptanceCheck, CandidateReport, DeliveryMode, Evidence } from '../src/types/domain';

export function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value
            .filter((v): v is string => typeof v === 'string')
            .map((v) => v.trim())
            .filter(Boolean),
        ),
      ]
    : [];
}

export function objectFrom(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    /* Unstructured responses cannot qualify a candidate. */
  }
  return {};
}

export function requiredProof(text: string): AcceptanceCheck['requires'] {
  if (/回放|运镜|videoExport|replay/i.test(text)) return 'replay';
  if (/截图|视觉效果|页面渲染|浏览器显示|screenshot/i.test(text)) return 'browser';
  if (/运行.{0,12}(测试|检查|命令)|测试.{0,8}通过|退出码|编译通过|命令输出|run tests|exit code/i.test(text))
    return 'command';
  return undefined;
}

export function assess(criteria: AcceptanceCheck[], raw: string, evidence: Evidence[]) {
  const result = objectFrom(raw);
  const rows = Array.isArray(result.checks) ? result.checks : [];
  const checks = criteria.map((ac): AcceptanceCheck => {
    const matches = rows.filter((row) => row?.id === ac.id);
    const row = matches.length === 1 ? matches[0] : undefined;
    const refs = strings(row?.evidence);
    const onlyStatic = refs.every((id) => evidence.some((e) => e.id === id && e.kind === 'diff'));
    const requires = ac.requires ?? requiredProof(ac.text);
    const matching =
      !requires ||
      evidence.some(
        (e) =>
          refs.includes(e.id) &&
          e.ok &&
          (requires === 'replay'
            ? e.kind === 'browser' && !!e.screenshot && e.replay
            : requires === 'browser'
              ? e.kind === 'browser' && !!e.screenshot
              : e.kind === requires),
      );
    const valid =
      matching &&
      refs.length > 0 &&
      refs.every((id) => evidence.some((e) => e.id === id && e.ok)) &&
      !(onlyStatic && evidence.some((e) => !e.ok));
    const status =
      row?.status === 'failed' ? 'failed' : row?.status === 'passed' && valid ? 'passed' : 'unverified';
    return {
      id: ac.id,
      requires,
      text: ac.text,
      met: status === 'passed',
      status,
      evidence: refs.filter((id) => evidence.some((e) => e.id === id)),
      reason: typeof row?.reason === 'string' ? row.reason.slice(0, 500) : '',
    };
  });
  const blockers = strings(result.blockers);
  if (!evidence.length) blockers.push('缺少本轮客观证据');
  if (result.passed !== true || !Array.isArray(result.blockers)) {
    if (!blockers.length) blockers.push('盲审未明确通过');
  }
  for (const e of evidence) if (!e.ok) blockers.push(e.label + ' 未通过');
  const passed = checks.length > 0 && checks.every((c) => c.met) && !blockers.length;
  const score = typeof result.score === 'number' ? Math.min(100, Math.max(0, result.score)) : 0;
  return { checks, blockers, passed, score };
}

// No model name, cost or submission order in the quality comparison.
export function rankReports(a: CandidateReport, b: CandidateReport) {
  const count = (r: CandidateReport) => r.checks.filter((c) => c.met).length;
  const errors = (r: CandidateReport) => r.evidence.filter((e) => !e.ok).length;
  return (
    Number(b.passed) - Number(a.passed) ||
    errors(a) - errors(b) ||
    count(b) - count(a) ||
    a.blockers.length - b.blockers.length ||
    b.score - a.score ||
    a.id.localeCompare(b.id)
  );
}

export const modeNames = {
  fast: '快速单路',
  standard: '标准复核',
  cooperate: '协作分工',
  compete: '同题竞争',
};

export function route(request: string, count: number, suggested: unknown, subtask?: string): DeliveryMode {
  if (/同题竞[争赛]|独立候选|多方案择优/.test(request)) return 'compete';
  if (suggested === 'cooperate' || suggested === 'compete') return suggested;
  if (subtask || count >= 6 || request.length > 1500) return subtask ? 'cooperate' : 'compete';
  return count <= 2 && request.length < 160 && suggested !== 'standard' ? 'fast' : 'standard';
}
