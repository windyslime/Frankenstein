import { retiredDispatch } from '../legacyModels';

import fs from 'node:fs';
import path from 'node:path';
import { publicPrompt, type SuiteCase } from './cases';
import { dispatch, type Attempt } from './execution';
import { grade, type Grade } from './grader';
import { fingerprint, openSeal, seal, sha256 } from './integrity';
import { grid, limits, readFreeze, type Freeze, type Key } from './registration';

interface Intent { key:Key; start:string; workspace:string; prompt:string }
interface Bill { key:Key; attempt:string; billedCny:number; receipt:string }
export interface Result {
  key:Key; attempt:string; first?:Grade; final?:Grade; artifactAccepted:boolean;
  metering:Attempt['metering']; durationMs:number; violations:string[];
  reviewerAccepted?:boolean; stop?:string; error?:string; bill?:Bill;
  flow: { missing:string[]; complete:boolean; delivered:boolean; firstPassed:boolean };
}
export const cell = (root: string, k: Key) => path.join(root,'cells',fingerprint(k));
function expected(key: Key, value: {key:Key}) {
  if (fingerprint(key) !== fingerprint(value.key)) throw new Error('结果与预登记试次不一致');
}

export function readAttempt(dir: string, c: SuiteCase, k: Key) {
  const intent = openSeal<Intent>(path.join(dir,'dispatch.json'));
  const out = openSeal<Attempt>(path.join(dir,'attempt.json'));
  expected(k,intent);
  expected(k,out);
  if (intent.prompt !== fingerprint(publicPrompt(c)) || out.workspaceRevision !== intent.workspace ||
      out.start !== intent.start || !Number.isFinite(out.durationMs) || out.durationMs < 0 ||
      out.calls.length !== out.metering.usageEvents || out.calls.reduce((s,e) => s + (e.tokens ?? 0),0) !== out.metering.tokens ||
      Math.abs(out.calls.reduce((s,e) => s + (e.costCny ?? 0),0) - out.metering.pricedCny) > 0.000001)
    throw new Error('实际提交、时长、用量或任务摘要不符');
  return out;
}

export function violations(f: Freeze, a: Attempt, billedCny?: number) {
  const limit = limits(f.experiment,a.key);
  const problems: string[] = [];
  const pins = f.experiment.models.filter(m => (m.id === f.experiment.roles.reference) === (a.key.arm === 'reference'));
  if (a.metering.identityUnconfirmed || !a.calls.length || a.calls.some(call => !pins.some(m =>
    call.modelId === m.provider+':'+m.model && call.responseModels?.length === 1 && call.responseModels[0] === m.model)))
    problems.push('模型身份未核准');
  if (a.timedOut || a.durationMs > limit.timeoutMs) problems.push('超时');
  if (limit.tokenLimit != null && a.metering.tokens > limit.tokenLimit) problems.push('Token 超额');
  if (a.metering.costUnknown) problems.push('用量未确认');
  if (a.metering.pricedCny > limit.budgetCny || (billedCny ?? 0) > limit.budgetCny) problems.push('费用超额');
  return problems;
}

export function observedFlow(a:Attempt) {
  const arm=a.key.arm;
  const full=arm==='G' || arm.startsWith('G.');
  const direct=arm==='A' || arm==='reference';
  const candidates=a.flow?.candidates ?? [];
  const selected=candidates.find(c=>c.id===a.selected);
  const first=candidates.find(c=>c.id===a.firstCandidate);
  const missing:string[]=[];
  if (new Set(candidates.map(c=>c.id)).size !== candidates.length) missing.push('候选标识重复');
  // A repair may retain authors from its parent. A fusion needs both source
  // submissions, with its own independent review but no fictitious execution.
  type Candidate = typeof candidates[number];
  function submitted(c: Candidate, seen = new Set<string>()): boolean {
    if (!c.id || !c.authors.length || seen.has(c.id)) return false;
    const parents = c.parents ?? [];
    if (parents.length !== (c.kind==='fusion' ? 2 : c.kind==='repair' ? 1 : 0) ||
        new Set(parents).size !== parents.length || (!full && parents.length)) return false;
    const lineage = new Set([...seen,c.id]);
    const authors = new Set<string>();
    for (const id of parents) {
      const parent = candidates.find(p=>p.id===id);
      if (!parent || !submitted(parent,lineage)) return false;
      parent.authors.forEach(author=>authors.add(author));
    }
    const own = a.calls.filter(call=>call.candidateId===c.id && call.operation?.startsWith('execute/'+c.wave+'/'));
    if (c.kind !== 'fusion' && !own.some(call=>call.modelId && c.authors.includes(call.modelId))) return false;
    for (const call of own) if (call.modelId) authors.add(call.modelId);
    return c.authors.every(id=>authors.has(id));
  }
  const completeReview=(c:typeof candidates[number])=>submitted(c) && !!c.reviewer && !c.deferred &&
    typeof c.reviewed==='boolean' && !c.authors.includes(c.reviewer) &&
    a.calls.some(call=>call.candidateId===c.id && call.modelId===c.reviewer && call.operation==='blind/'+c.id);
  if (!selected || !a.final || !submitted(selected))
    missing.push('缺少可核对的执行提交');
  if (!direct && (!selected || !completeReview(selected))) missing.push('缺少独立审查');
  if (['C','D','E','F'].includes(arm)) {
    const contestants=candidates.filter(c=>c.wave===1 && completeReview(c));
    if (contestants.length!==2 || contestants.some(c=>c.authors.length!==1) ||
        new Set(contestants.flatMap(c=>c.authors)).size!==2 || new Set(contestants.map(c=>c.id)).size!==2 ||
        contestants.some(c=>contestants.some(other=>other.authors.includes(c.reviewer!))))
      missing.push('独立竞争未完成');
    if (arm!=='C' && (!selected?.checked || contestants.some(c=>!c.checked))) missing.push('缺少预登记客观检查');
  }
  if (arm==='F' && !a.memoryCount) missing.push('未使用冻结记忆');
  if (full && !['Completed','PartiallyCompleted'].includes(a.metering.state)) missing.push('生产工作流未结束');
  const complete=!missing.length;
  return { missing, complete, delivered:complete && (!full || a.metering.state==='Completed' && !!selected?.passed),
    firstPassed:!!first && submitted(first) && (direct || completeReview(first)) && (!full || first.passed) };
}

function outcome(f:Freeze, a:Attempt, final?:Grade, first?:Grade, bill?:Bill): Result {
  const problems = violations(f,a,bill?.billedCny);
  const flow=f.format===1
    ? {complete:false, delivered:false, firstPassed:false, missing:['旧试次缺少候选调用绑定']}
    : observedFlow(a);
  return { key:a.key, attempt:fingerprint(a), first,final,flow,
    artifactAccepted:!!final?.passed && flow.delivered && !a.error && problems.length === 0, metering:a.metering,
    durationMs:a.durationMs, violations:problems, reviewerAccepted:a.reviewerAccepted,
    stop:a.stop, error:a.error,bill };
}

export async function score(dir:string, f:Freeze, c:SuiteCase, key:Key) {
  const a = readAttempt(dir,c,key);
  const shots = path.join(dir,'images');
  const final = a.final && await grade(c,a.final,shots);
  const first = a.first && (final && final.artifact === fingerprint(a.first) ? final : await grade(c,a.first,shots));
  const result = outcome(f,a,final,first);
  seal(path.join(dir,'result.json'),result);
  return result;
}

export function lookup(root:string, f:Freeze, k:Key) {
  const dir = cell(root,k);
  if (!fs.existsSync(path.join(dir,'result.json'))) return;
  const c = f.cases.find(c=>c.id === k.id)!;
  const a = readAttempt(dir,c,k);
  const result = openSeal<Result>(path.join(dir,'result.json'));
  expected(k,result);
  for (const part of ['first','final'] as const) {
    const g = result[part];
    const submission = a[part];
    if (g ? !submission || g.artifact !== fingerprint(submission) || g.checks.length !== c.criteria.length ||
        g.checks.some((s,i) => s.id !== 'C'+(i+1) || s.label !== c.criteria[i].label || typeof s.passed !== 'boolean') ||
        g.passed !== g.checks.every(q=>q.passed) : !!submission) throw new Error('判分结果与候选或题目不匹配');
    for (const check of g?.checks ?? []) if (check.image && (!/^[a-f0-9]{64}$/.test(check.image) ||
      sha256(fs.readFileSync(path.join(dir,'images',check.image+'.png'))) !== check.image)) throw new Error('评分截图不匹配');
  }
  const verified = outcome(f,a,result.final,result.first);
  if (result.attempt !== verified.attempt || (f.format !== 1 && fingerprint(result) !== fingerprint(verified)))
    throw new Error('判分记录与原始试次不符');
  const file = path.join(dir,'bill.json');
  if (!fs.existsSync(file)) return verified;
  const bill = openSeal<Bill>(file);
  expected(k,bill);
  if (bill.attempt !== result.attempt || !Number.isFinite(bill.billedCny) || bill.billedCny < 0 ||
      !/^[0-9a-f]{64}$/.test(bill.receipt)) throw new Error('账单凭据不正确');
  return outcome(f,a,result.final,result.first,bill);
}

export function collect(root:string, f:Freeze) {
  const keys = grid(f);
  const results: Result[] = [];
  const pending: Array<{ key:Key; stage:'unstarted'|'unresolved'|'ungraded' }> = [];
  const receipts = new Set<string>();
  for (const k of keys) {
    const dir = cell(root,k);
    const r = lookup(root,f,k);
    if (r) {
      if (r.bill && receipts.has(r.bill.receipt)) throw new Error('账单与另一试次重复');
      if (r.bill) receipts.add(r.bill.receipt);
      results.push(r);
    } else pending.push({ key:k, stage:fs.existsSync(path.join(dir,'attempt.json')) ? 'ungraded' :
      fs.existsSync(path.join(dir,'dispatch.json')) ? 'unresolved' : 'unstarted' });
  }
  return {results,pending};
}

export function importBill(root:string, attempt:string, billedCny:number, receiptFile:string) {
  const f = readFreeze(root);
  const {results} = collect(root,f);
  const r = results.find(x => x.attempt === attempt);
  if (!r || !Number.isFinite(billedCny) || billedCny < 0 || !fs.statSync(receiptFile).isFile())
    throw new Error('请核对已结算试次和实际人民币金额');
  const bytes = fs.readFileSync(receiptFile);
  const receipt = sha256(bytes);
  if (!bytes.length || results.some(x=>x.bill?.receipt === receipt)) throw new Error('凭据缺失或重复');
  seal(path.join(cell(root,r.key),'bill.json'),{key:r.key,attempt,billedCny,receipt});
  return {attempt,receipt,billedCny};
}

// Grade retries consume only the frozen artifact. A request without a
// recorded response may have been billed and never becomes a new attempt.
export async function runSeries(root: string, authorization?: {profile:string;count:number;capCny:number}) {
  const f = readFreeze(root,true);
  if (authorization) {
    const {profile,count,capCny}=authorization;
    if (profile !== fingerprint(f) || !Number.isSafeInteger(count) || count <= 0 || !Number.isFinite(capCny) || capCny <= 0)
      throw new Error('须明确核准冻结摘要、派发次数和总费用上限');
    retiredDispatch();
  }
  const {results,pending} = collect(root,f);
  const graded: Result[] = [];
  for (const {key,stage} of pending) if (stage === 'ungraded')
    graded.push(await score(cell(root,key),f,f.cases.find(c=>c.id === key.id)!,key));
  if (!authorization) return {dispatched:0,graded:graded.length};
  const {profile,count,capCny} = authorization;
  if (pending.some(p=>p.stage === 'unresolved') || [...results,...graded].some(r=>r.metering.costUnknown && !r.bill))
    throw new Error('存在未结算派发，请核对供应商账单。禁止重发');
  let used = 0;
  let dispatched = 0;
  for (const {key,stage} of pending) {
    if (stage !== 'unstarted' || dispatched >= count) continue;
    if (used + limits(f.experiment,key).budgetCny > capCny + 1e-9) break;
    if (fingerprint(readFreeze(root,true)) !== profile) throw new Error('派发期间登记信息已变化');
    const dir = cell(root,key);
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    await dispatch(dir,f,key,profile);
    dispatched++;
    const r = await score(dir,f,f.cases.find(c=>c.id===key.id)!,key);
    graded.push(r);
    used += r.metering.pricedCny;
    if (r.metering.costUnknown || r.violations.length) break;
  }
  return {dispatched,graded:graded.length,pricedCny:used};
}
