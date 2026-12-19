import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint, openSeal, seal, sha256, writeOnce } from '../evaluation/integrity';
import { gradePatchOfficial, type GradeSummary } from './docker';

export type EvalMode = 'solo-m4' | 'frankenstein';
export interface TrialKey {
  shard: string;
  mode: EvalMode;
  instance_id: string;
  trial: number;
  profile: string;
}
export interface Attempt extends TrialKey {
  repo: string;
  version: string;
  image: string;
  start: string;
  end: string;
  durationSec: number;
  patchHash: string;
  patchBytes: number;
  tokens: number;
  spentCny: number;
  costUnknown: boolean;
  identityUnconfirmed?: boolean;
  reworkWaves: number;
  arenaSelectedB: boolean;
  taskState: string;
  modelsUsed: string[];
  error?: string;
}
export interface TrialResult extends Attempt, GradeSummary {
  reportHash: string;
  logHash: string;
}

function hash(dir:string, file:string) { return sha256(readFileSync(join(dir,file))); }

export function dispatchTrial(dir: string, key: TrialKey, image: string) {
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('需要不可变镜像标识');
  seal(join(dir, 'dispatch.json'), { key, image });
}

function checkDispatch(dir: string, attempt: Attempt) {
  const { shard, mode, instance_id, trial, profile, image } = attempt;
  const dispatch = openSeal<{ key: TrialKey; image: string }>(join(dir, 'dispatch.json'));
  if (fingerprint(dispatch) !== fingerprint({ key: { shard, mode, instance_id, trial, profile }, image }))
    throw new Error('派发记录与试验不匹配');
}

export function compatibleShards<T extends { shard: string; manifest: unknown }>(a: T, b: T) {
  const shared = ({ shard: _shard, manifest: _manifest, ...config }: T) => fingerprint(config);
  return a.shard === 'shard-a' && b.shard === 'holdout-b' && shared(a) === shared(b);
}

export function saveAttempt(dir: string, attempt: Attempt, patch: string) {
  checkDispatch(dir, attempt);
  if (sha256(patch)!==attempt.patchHash || Buffer.byteLength(patch)!==attempt.patchBytes)
    throw new Error('执行结果和补丁不一致');
  writeFileSync(join(dir,'model.patch'),patch,{flag:'wx',mode:0o600});
  seal(join(dir,'attempt.json'),attempt);
}

export function readAttempt(dir:string,key:TrialKey) {
  const a=openSeal<Attempt>(join(dir,'attempt.json'));
  checkDispatch(dir, a);
  if (a.patchBytes !== readFileSync(join(dir,'model.patch')).byteLength || !Object.entries(key).every(([k,v])=>a[k as keyof TrialKey]===v) ||
      a.patchHash!==hash(dir,'model.patch') || !/^sha256:[0-9a-f]{64}$/.test(a.image))
    throw new Error('试验、镜像、补丁或冻结版本不匹配');
  return a;
}

export function checkGrade(grade: GradeSummary, a: Attempt) {
  if (grade.instance_id!==a.instance_id || grade.image!==a.image ||
      typeof grade.resolved!=='boolean' || grade.score!==Number(grade.resolved) ||
      [grade.f2p_pass,grade.f2p_fail,grade.p2p_pass,grade.p2p_fail].some(n=>!Number.isSafeInteger(n) || n<0) ||
      (grade.resolved && (!grade.patch_successfully_applied || !a.patchBytes || !grade.patch_exists ||
       grade.f2p_fail || grade.p2p_fail || !grade.f2p_pass)))
    throw new Error('官方判分证据与试验不一致，需复核');
}

export function cachedTrial(dir:string,key:TrialKey) {
  if (!existsSync(join(dir,'result.json'))) return;
  const trial=openSeal<TrialResult>(join(dir,'result.json'));
  const a=readAttempt(dir,key);
  if (a.identityUnconfirmed) throw new Error('试验使用了未确认的模型，不能纳入正式对照');
  const grade=JSON.parse(readFileSync(join(dir,'eval_report.json'),'utf8')) as GradeSummary;
  checkGrade(grade,a);
  const expected={...a,...grade,reportHash:hash(dir,'eval_report.json'),logHash:hash(dir,'verifier.log')};
  if (fingerprint(trial)!==fingerprint(expected)) throw new Error('缓存与原始评分证据不匹配');
  return trial;
}

export function gradeAttempt(dir:string,key:TrialKey, grader=gradePatchOfficial) {
  const cached=cachedTrial(dir,key);
  if (cached) return cached;
  const a=readAttempt(dir,key);
  if (a.identityUnconfirmed) throw new Error('模型未确认，保留记录且不自动重新派发');
  try {
    const configured=Number(process.env.SWE_VERIFIED_GRADE_TIMEOUT_SEC ?? 1800);
    const gradeTimeoutSec=Number.isFinite(configured) && configured > 0 ? configured : 1800;
    const grade=grader(a.instance_id,a.image,join(dir,'model.patch'),dir,gradeTimeoutSec);
    checkGrade(grade,a);
    const report=JSON.parse(readFileSync(join(dir,'eval_report.json'),'utf8')) as GradeSummary;
    checkGrade(report,a);
    if (!Object.keys(grade).every(k=>fingerprint(grade[k as keyof GradeSummary])===fingerprint(report[k as keyof GradeSummary])))
      throw new Error('评分日志与返回值不一致');
    const trial={...a,...report,reportHash:hash(dir,'eval_report.json'),logHash:hash(dir,'verifier.log')};
    seal(join(dir,'result.json'),trial);
    return trial;
  } catch(error) {
    // No synthetic test counts. A subsequent run regrades this exact patch.
    writeOnce(join(dir,'ungraded-'+Date.now()+'.json'),{...key,patchHash:a.patchHash,error:String(error).slice(0,800)});
    throw new Error('评分未完成，已保留本次补丁供复评 ' + key.instance_id, {cause:error});
  }
}
