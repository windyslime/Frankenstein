import type { DatabaseSync } from 'node:sqlite';
import type { TaskRecord } from '../src/types/domain';
import type { Diagnostic, DiagnosticSet } from '../src/types/engineering';
import type { WorkContext } from './workContext';
import { digest } from './runStore';

// The catalogue is executable host code. A run can supply observations,
// never a new action, command, prompt, tool or code snippet.
const probes = {
  unbound: {
    match: /(?:ReferenceError:\s*([\w$]+) is not defined|NameError: name '([\w$]+)' is not defined)/,
    query:'definitions', scope:'未绑定的标识符，检查定义、作用域与导入',
  },
  export: {
    match: /(?:does not provide an export named|cannot import name) ['"]([\w$]+)['"]/,
    query:'references',scope:'接口导出不匹配，检查引用和对外契约',
  },
  callable: {
    match: /TypeError:\s*(?:[\w$]+\.)*([\w$]+) is not a function/,
    query:'references',scope:'调用类型不匹配，检查调用点和运行时数据',
  },
} as const;
const ids = Object.keys(probes) as Diagnostic[];
const version = digest(['scoped-diagnostics.1', ids.map(id=>[id,probes[id].scope,probes[id].query,probes[id].match.source])]);
const lifetime=90*86400000;
function match(log:string) {
  for(const id of ids){
    const found=probes[id].match.exec(log);
    const symbol=found?.[1]??found?.[2];
    if(symbol && symbol.length<=128) return {id,symbol};
  }
}
type Sample={
  id: Diagnostic; source:string; project:string; family:string; base:string; revision:string;
  proof:string; passed:number; time:number;
};

export class DiagnosticLearning {
  constructor(private db:DatabaseSync){
    this.db.exec(`CREATE TABLE IF NOT EXISTS diagnostic_samples (
      version TEXT NOT NULL,id TEXT NOT NULL,source TEXT NOT NULL,project TEXT NOT NULL,
      family TEXT NOT NULL,base TEXT NOT NULL,revision TEXT NOT NULL,proof TEXT NOT NULL,
      passed INTEGER NOT NULL,time INTEGER NOT NULL,PRIMARY KEY(version,id,source));
      CREATE TABLE IF NOT EXISTS diagnostic_revocations (
        version TEXT NOT NULL,id TEXT NOT NULL,time INTEGER NOT NULL,PRIMARY KEY(version,id));`);
  }
  record(task:TaskRecord,project:string) {
    const b=task.runtime!,delivery=task.delivery;
    const chosen=delivery?.candidates.find(c=>c.id===delivery.selected);
    if(!b.workspaceRevision||!b.originalRequest||!chosen) return;
    const goal=b.originalRequest.normalize('NFKC').toLowerCase()
      .replace(/`[^`]*`|"[^"]*"|'[^']*'|[\w./-]+\.[\w]+|\d+/g,'?').replace(/\s+/g,' ');
    for(const defect of b.defects??[]){
      if(defect.requirement!==b.requirementVersion||defect.status==='blocked')continue;
      const first=defect.attempts.find(a=>a.outcome==='failed' && !!match(a.actual));
      if(!first)continue;
      const id=match(first.actual)!.id;
      const last=defect.attempts.at(-1);
      if(!last||first.environment!==last.environment||first.scenario!==last.scenario||
        first.requirement!==last.requirement||first.revision===last.revision||
        first.evidence===last.evidence||last.revision!==chosen.workspaceRevision||
        !['acceptance','package'].includes(last.phase))continue;
      const success=!!(defect.status==='verified'&&last.outcome==='passed'&&chosen.passed&&
        delivery?.published&&last.revision===b.publishedRevision&&defect.verifiedRevision===last.revision);
      if(!success && (last.outcome!=='failed'||!b.diagnostics?.used.includes(id)||match(last.actual)?.id!==id))continue;
      // We keep only opaque provenance with no free-form fields.
      this.db.prepare('INSERT OR IGNORE INTO diagnostic_samples VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(version,id,digest(b.runId),project,digest(goal),digest(b.workspaceRevision),digest(last.revision),
          digest([first.evidence,last.evidence,first.environment]),Number(success),Date.now());
    }
  }
  report(now=Date.now()) {
    return ids.map(id=>{
      const samples=this.db.prepare(`SELECT * FROM diagnostic_samples WHERE version=? AND id=?
        AND project NOT IN (SELECT project FROM knowledge_settings WHERE enabled=0) ORDER BY time DESC,rowid DESC`)
        .all(version,id) as unknown as Sample[];
      const recent=samples.filter(s=>s.time<=now && now-s.time<lifetime);
      const positive:Sample[]=[];
      for(const row of recent.filter(s=>s.passed)){
        if(!positive.some(p=>p.project===row.project||p.base===row.base||p.revision===row.revision||
          p.family===row.family||p.proof===row.proof))positive.push(row);
      }
      const successes=positive.length;
      const negative=recent.filter(s=>!s.passed);
      const failures=negative.length;
      const revoked=this.db.prepare('SELECT time FROM diagnostic_revocations WHERE version=? AND id=?').get(version,id);
      const state=revoked?'revoked':failures?'degraded':successes>=2?'verified':
        successes?'candidate':samples.length?'expired':'empty';
      return {id,version,scope:probes[id].scope,state,successes,failures,
        reliability:successes+failures?successes/(successes+failures):null,
        origins:positive,counterexamples:negative,expiresAfterMs:lifetime};
    });
  }
  revoke(id:string){
    if(!Object.hasOwn(probes,id))throw Error('没有该诊断方法');
    this.db.prepare('INSERT OR IGNORE INTO diagnostic_revocations VALUES (?,?,?)').run(version,id,Date.now());
  }
  snapshot(enabled:boolean):DiagnosticSet {
    return {version,enabled:enabled?this.report().filter(r=>r.state==='verified').map(r=>r.id):[],used:[]};
  }
  valid(set:DiagnosticSet|undefined,enabled:boolean){
    if(!set)return true;
    const current=this.snapshot(enabled);
    return set.version===current.version&&set.enabled.every(id=>current.enabled.includes(id));
  }
  diagnose(set:DiagnosticSet|undefined,context:WorkContext,log:string) {
    if(!set?.enabled.length)return '';
    const finding=match(log);
    if(!finding||!set.enabled.includes(finding.id)||!this.valid(set,true))return '';
    const {id,symbol}=finding;
    const selected=probes[id];
    // Only the *current* authorized workspace may supply a location.
    const out=context.query({kind:selected.query,q:symbol,limit:5});
    if(out.status!=='done')return '';
    const {rows,limited,next}=JSON.parse(out.outputForModel) as {
      rows:{file:string;line:number}[];limited:boolean;next?:number;
    };
    if(!rows.length)return '';
    if(!set.used.includes(id))set.used.push(id);
    const locations=rows.map(r=>r.file+':'+r.line);
    return selected.scope+'。当前副本中的候选位置 '+JSON.stringify(locations)+
      (limited||next?'。还有结果可用 project_query 续查。':'。');
  }
}
