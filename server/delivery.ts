import { coversMeasurements, coversRequestedEdits, explicitCommands, informational, requiredMeasurements, supportsFiles } from './proof';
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
    const block = text.trim();
    const fenced = /^\x60{3}(?:json)?\s*([\s\S]+?)\s*\x60{3}$/i.exec(block);
    const value = JSON.parse(fenced ? fenced[1] : block);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    /* Unstructured responses cannot qualify a candidate. */
  }
  return {};
}

export function forbidsCommands(text: string) {
  return /(?:不需要|无需|不要|禁止|不得|不允许|不|勿)(?:再)?(?:运行|执行|调用)?(?:任何)?(?:终端|shell|系统)?命令|(?:do not|don't|never) (?:run|execute) (?:any )?(?:shell )?commands?\b/i.test(text);
}

// Clearly interactive requirements ("click the button, show the dialog") need
// runtime evidence: a diff can show the implementation without showing that
// the interaction behaves as required. Static-artifact criteria (functions,
// docs, tests, typing, refactors) are excluded so a diff remains valid proof
// for legitimate code and document tasks.
const BEHAVIORAL_STATIC =
  /(?:README|readme|CHANGELOG|文档|说明|注释|文案|源码|代码|函数|方法|组件|模块|实现|重构|接口|类型|路由|单元测试|测试用例|编译|构建|脚本|逻辑|算法|回调|事件绑定|事件监听|监听器|配置文件|\b(?:documentation|docs?|comment|source|code|function|method|component|module|class|implementation|implement|refactor|interface|type|route|unit\s*test|test\s*case|compile|build|script|logic|algorithm|handler|callback|listener|config)\b)/i;
const BEHAVIORAL_ACTION =
  '(?:点击|单击|双击|点按|按下|按住|输入(?!框|栏|项|区域|组件|文本|内容|值|参数|法)|填写|选择(?!项|框|器|菜单|列表)|切换|勾选|悬停|拖拽|拖动|提交(?!按钮)|刷新|滚动|打开|关闭|展开|收起|键入|回车|加载|上传(?!按钮|框)|下载(?!按钮|框))';
const BEHAVIORAL_OUTCOME =
  '(?:显示(?!为|成)|出现|弹出|展示(?!为|成)|呈现(?!为|成)|隐藏|消失|跳转|更新|变化|改变|生效|选中|高亮|聚焦|渲染|提示|报错|成功|失败|增加|减少|变成|变为|生成|返回|保存|写入|下载|展开|收起|触发|发起|调用|发送|请求|保留|保持|启用|禁用|丢失|无反应|没有反应|不响应|未响应|无变化|没有变化|打开|关闭|提交(?!按钮)|删除|取消|确认|上传)';
const BEHAVIORAL_ZH = new RegExp(`${BEHAVIORAL_ACTION}[^。；;!?\\n]{0,24}${BEHAVIORAL_OUTCOME}`);
const BEHAVIORAL_EN = new RegExp(
  '\\b(?:click|tap|press|typ(?:e|es|ed|ing)|enter|select|hover|drag|submit|scroll|toggle|open|close|load|save|delete|remove|upload|download|login|logout|search|filter|sort)(?:s|ed|ing)?\\b' +
  '[^.;\\n]{0,60}\\b(?:show|display|appear|popup|pop-up|modal|open|close|hide|update|change|navigate|redirect|toggle|render|focus|save|download|trigger|request|send|persist|keep|retain|filter|search|validate|submit|delete|remove|upload|login|logout|see)(?:s|ed|ing)?\\b',
  'i',
);
// A named UI element plus an interaction or visible-outcome signal is also
// clearly behavioral ("取消按钮关闭弹窗"). Naming a UI element alone
// ("按钮颜色为蓝色", "按钮组件") is not.
const BEHAVIORAL_UI =
  /(?:按钮|弹窗|模态框|对话框|下拉|输入框|表单|页面|界面|菜单|标签页|抽屉|提示框|toast|dialog|modal|button|input|form|page|menu|popup|dropdown|tab)/i;
const BEHAVIORAL_UI_SIGNAL = new RegExp(
  `${BEHAVIORAL_ACTION}|显示(?!为|成)|出现|弹出|展示(?!为|成)|隐藏|消失|跳转|更新|变化|改变|加载|渲染|提示|报错|选中|高亮|聚焦|生效|` +
  '\\b(?:click|tap|press|typ(?:e|es|ed|ing)|enter|select|hover|drag|submit|scroll|toggle|open|close|load|show|display|appear|popup|hide|update|change|navigate|redirect|render|focus|trigger|see)(?:s|ed|ing)?\\b',
  'i',
);

export function behavioralRequiresRuntime(text: string): boolean {
  if (BEHAVIORAL_STATIC.test(text)) return false;
  return BEHAVIORAL_ZH.test(text) || BEHAVIORAL_EN.test(text) ||
    (BEHAVIORAL_UI.test(text) && BEHAVIORAL_UI_SIGNAL.test(text));
}

export function requiredProof(text: string): AcceptanceCheck['requires'] {
  if (forbidsCommands(text)) return 'workflow';
  if (/初始先|首次尝试|首轮尝试|(?:按|根据|以).{0,10}(?:报错|失败日志).{0,12}(?:修正|调整|修复|为准)/.test(text)) return 'history';
  if (/回放|运镜|videoExport|replay/i.test(text)) return 'replay';
  if (/截图|视觉效果|页面渲染|浏览器显示|screenshot/i.test(text)) return 'browser';
  if (/运行.{0,12}(测试|检查|命令)|测试.{0,12}通过|(?:语法|类型)检查.{0,8}通过|退出码|编译通过|构建通过|build (?:must )?pass|命令输出|run tests|exit code|(?:unit |integration |type ?check |syntax )?tests? (?:must )?pass|(?:type|syntax)[ -]?check (?:must )?(?:pass|succeed)|(?:执行|运行|run)\s*[^\w\n]?(?:pnpm|npm|yarn|node|pytest|tsc)\b/i.test(text))
    return 'command';
  const validators=requiredMeasurements(text,false);
  if (validators.length) return 'assertion';
  if (behavioralRequiresRuntime(text)) return 'browser';
  return undefined;
}

// Keep only objective records along the chosen branch. The ok flag describes
// collection of the log, never success of the historical command.
export function processEvidence(previous: Evidence[], current: Evidence[]): Evidence[] {
  const prior = previous.filter(e => e.kind === 'history').map(({ id, kind, label, log, ok, historyOf }) =>
    ({ id, kind, label, log, ok, historyOf }));
  const records = current.filter(e => e.kind === 'command' || e.kind === 'diff' || e.kind === 'workflow');
  if (!records.length) return prior;
  const limit = Math.floor(6000 / records.length);
  return [...prior, {
    id: 'H' + (prior.length + 1), kind: 'history', ok: true, label: '第 ' + (prior.length + 1) + ' 次验证记录',
    historyOf: { revision: records[0].workspaceRevision ?? '', candidate: records[0].candidateId ?? '',
      failedCommands: records.filter(e => e.kind==='command' && !e.ok && !e.blocked &&
        e.exitCode !== undefined && e.exitCode > 0 && ![124,126,127,130].includes(e.exitCode)).map(e => e.label) },
    log: JSON.stringify(records.map(({ kind, label, exitCode, log }) =>
      ({ kind, label, exitCode, log: log.slice(0, limit) }))),
  }];
}

// Do not infer a test run from a filename (node --check test.js) or
// from a program echoing a command. Compound requirements need every kind.
function commandProof(text:string,proof:Evidence[]) {
  const commands=proof.filter(e=>e.kind==='command' && e.exitCode===0).map(e=>e.label.trim().replace(/\s+/g,' '));
  if (!commands.length) return false;
  const explicit=explicitCommands(text);
  if (explicit.some(cmd=>!commands.includes(cmd))) return false;
  const actual=commands.filter(c=>!informational(c));
  if (!actual.length) return !!explicit.length && explicit.every(informational) &&
    !/测试通过|类型检查|语法检查|编译通过|构建通过|tests? pass/i.test(text);
  const actions=actual.map(c=>c.replace(/^(?:(?:pnpm|yarn|bun|npm)\s+(?:(?:exec|run)\s+)?|npx\s+)/,''));
  if (/测试|\b(?:test|tests|testing)\b/i.test(text) && !actions.some(c=>
      /^(?:test(?:[:_-][\w:-]+)?|vitest|jest|pytest|mocha|cypress run|playwright test|go test|cargo test|mvn test|gradle test|swift test|dotnet test|node --test|deno test|make test|python3? -m (?:unittest|pytest))(?=\s|$)/i.test(c) ||
      /^(?:node|python3?) (?:[\w./-]*\/)?(?:test_[\w.-]+|[\w.-]+\.(?:spec|test)\.[cm]?[jt]sx?)(?:\s|$)/.test(c))) return false;
  if (/语法检查|syntax[ -]?check/i.test(text) && !actions.some(c=>
      /^(?:node (?:--check|-c)|python3? -m (?:py_compile|compileall)|(?:ba|z)?sh -n|check:syntax|syntax[-:]?check)(?:\s|$)/i.test(c))) return false;
  if (/类型检查|type[ -]?check/i.test(text) && !actions.some(c=>
      /^(?:tsc|vue-tsc|mypy|pyright|type[-:]?check|check:types?|deno check)(?:\s|$)/i.test(c))) return false;
  if (/编译通过|构建通过|build (?:must )?pass/i.test(text) && !actions.some(c=>
      /^(?:build|tsc|vue-tsc|vite build|go build|cargo build|make|mvn compile|gradle build|javac|gcc|clang|swift build|dotnet build)(?:\s|$)/.test(c))) return false;
  return true;
}

export function supportsCheck(ac:AcceptanceCheck, evidence:Evidence[], refs:string[], visualReview?:boolean) {
  const requires=ac.requires ?? requiredProof(ac.text);
  let proof=evidence.filter(e=>refs.includes(e.id) && e.ok && !e.blocked &&
    !(e.truncated && (e.kind==='diff' || e.kind==='document')));
  if (requires==='browser' && /视觉|遮挡|美观|布局|色彩|颜色|对齐|重叠|[红橙黄绿青蓝紫黑白灰粉]色|visual|layout|overlap|colo[u]?r/i.test(ac.text) &&
      visualReview!==true) return false;
  // A versioned interactive or numerical verdict needs the actual
  // observation. A static screenshot can support a preliminary visual review.
  const validators=requiredMeasurements(ac.text,behavioralRequiresRuntime(ac.text));
  if (evidence.some(e=>e.digest) && !coversRequestedEdits(ac.text,proof)) return false;
  if (validators.length && evidence.some(e=>e.digest) && !coversMeasurements(ac,proof,validators)) return false;
  if (!requires || requires==='diff' || requires==='document') proof=supportsFiles(ac.text,proof);
  if (proof.some(e=>e.kind==='assertion' && e.criterion===ac.id && e.validator &&
      (!requires || requires==='assertion' || (requires==='browser' && !!e.screenshot &&
        ['interaction','viewport','desktop'].includes(e.validator))))) return true;
  if (requires==='assertion') return false;
  if (requires==='history' && /(?:报错|失败|error|failure).{0,18}(?:修复|修正|改正|调整|修订|fix|repair)|(?:fix|repair).{0,20}(?:failure|error)/i.test(ac.text)) {
    return proof.some(e=> e.kind==='history' && e.historyOf?.revision && e.historyOf.candidate &&
      e.historyOf.failedCommands.some(label=>evidence.some(f=>f.kind==='command' && f.ok && f.exitCode===0 &&
        f.label===label && f.workspaceRevision!==e.historyOf!.revision && f.candidateId!==e.historyOf!.candidate)));
  }
  if (requires==='browser' || requires==='replay')
    return proof.some(e=>e.kind==='browser' && e.screenshot && (requires!=='replay' || e.replay));
  if (requires==='command') return commandProof(ac.text,proof);
  if (requires) return proof.some(e=>e.kind===requires);
  // Unbound historical assessments may lack an exit code. A recorded zero
  // exit alone cannot demonstrate a general artifact or behavior.
  return proof.some(e=>e.kind==='diff' || e.kind==='document' || (e.kind==='browser' && !!e.screenshot) ||
    (e.kind==='command' && e.exitCode===undefined && !e.digest));
}

const dimensions = ['correctness','stability','performance','maintenance','usability'] as const;
function qualityOf(value:unknown): CandidateReport['quality'] {
  if (!value || typeof value!=='object' || Array.isArray(value)) return;
  const quality:NonNullable<CandidateReport['quality']>={};
  for (const key of dimensions) {
    const score=(value as Record<string,unknown>)[key];
    if (typeof score==='number' && Number.isFinite(score) && score>=0 && score<=100) quality[key]=score;
  }
  return Object.keys(quality).length ? quality : undefined;
}

// Record the reviewer's own verdict only when it accounts for every visible
// criterion. Its correctness is assessed separately against the actual evidence.
function reviewDecision(result: Record<string,unknown>, criteria: AcceptanceCheck[], evidence: Evidence[]) {
  if (typeof result.passed !== 'boolean' || !Array.isArray(result.blockers) ||
      result.blockers.some(v => typeof v !== 'string' || !v.trim()) ||
      !Array.isArray(result.checks) || result.checks.length !== criteria.length || !criteria.length ||
      (result.score !== undefined && (typeof result.score !== 'number' || !Number.isFinite(result.score) ||
        result.score < 0 || result.score > 100))) return;
  const pending = new Set(criteria.map(c => c.id));
  const visible = new Set(evidence.map(e => e.id));
  for (const row of result.checks) {
    if (!pending.delete(row?.id) || !['passed','failed','unverified','blocked','notApplicable'].includes(row.status) ||
        !Array.isArray(row.evidence) || row.evidence.some((id: unknown) => typeof id !== 'string' || !visible.has(id)) ||
        new Set(row.evidence).size !== row.evidence.length ||
        (row.status === 'passed' && !row.evidence.length) ||
        (row.reason !== undefined && typeof row.reason !== 'string') ||
        (row.status === 'notApplicable' && !row.reason?.trim()) ||
        (result.passed && row.status !== 'passed')) return;
  }
  if (!pending.size && (!result.passed || !result.blockers.length)) return result.passed;
}

export function assess(criteria: AcceptanceCheck[], raw: string, evidence: Evidence[], visualReview?:boolean) {
  const result = objectFrom(raw);
  const reviewAccepted = reviewDecision(result, criteria, evidence);
  const rows = Array.isArray(result.checks) ? result.checks : [];
  const checks = criteria.map((ac): AcceptanceCheck => {
    const matches = rows.filter((row) => row?.id === ac.id);
    const row = matches.length === 1 ? matches[0] : undefined;
    const refs = Array.isArray(row?.evidence) && row.evidence.every((v: unknown) => typeof v === 'string')
      ? strings(row.evidence) : [];
    const onlyStatic = refs.every((id) => evidence.some((e) => e.id === id && e.kind === 'diff'));
    const requires = ac.requires ?? requiredProof(ac.text);
    const matching = supportsCheck(ac,evidence,refs,visualReview);
    const valid =
      matching &&
      refs.length > 0 &&
      refs.every(id => evidence.filter(e => e.id === id).length === 1 &&
        evidence.some(e => e.id === id && e.ok && !e.blocked && (e.exitCode === undefined || e.exitCode === 0))) &&
      !(onlyStatic && evidence.some((e) => !e.ok));
    const blocked = evidence.some(e => e.blocked && (refs.includes(e.id) || (requires && requires === e.kind)));
    const status = blocked || row?.status === 'blocked' ? 'blocked' :
      row?.status === 'notApplicable' && typeof row.reason === 'string' && row.reason.trim() ? 'notApplicable' :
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
  if (reviewAccepted !== true) {
    if (!blockers.length) blockers.push('盲审未明确通过');
  }
  for (const e of evidence) if (!e.ok) blockers.push(e.label + ' 未通过');
  const passed = checks.length > 0 && checks.every((c) => c.met) && !blockers.length;
  const score = typeof result.score === 'number' ? Math.min(100, Math.max(0, result.score)) : 0;
  return { checks, blockers, passed, reviewAccepted, score, quality: qualityOf(result.quality), visualReview };
}

// The judge sees neither model identity nor cost. Cost only breaks a tie after quality.
export function rankReports(a: CandidateReport, b: CandidateReport) {
  const count = (r: CandidateReport) => r.checks.filter((c) => c.met).length;
  const errors = (r: CandidateReport) => r.evidence.filter((e) => !e.ok).length;
  const quality = (r:CandidateReport) => dimensions.reduce((sum,key)=>sum+(r.quality?.[key] ?? r.score),0)/dimensions.length;
  const cost = (r:CandidateReport) => r.costCny ?? Infinity;
  return (
    Number(b.passed) - Number(a.passed) ||
    errors(a) - errors(b) ||
    count(b) - count(a) ||
    a.blockers.length - b.blockers.length ||
    quality(b) - quality(a) ||
    b.score - a.score ||
    cost(a) - cost(b) ||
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
  // Two independent readings can describe the same requirement in different
  // words. Only use checklist size as a fallback when the head gave no mode.
  if (suggested === 'fast' || suggested === 'standard' || suggested === 'cooperate' || suggested === 'compete')
    return suggested;
  if (subtask || count >= 6 || request.length > 1500) return subtask ? 'cooperate' : 'compete';
  return count <= 2 && request.length < 160 ? 'fast' : 'standard';
}
