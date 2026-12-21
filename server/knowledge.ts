import {DiagnosticLearning} from './diagnosticLearning';
import type {WorkContext} from './workContext';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { TaskRecord, ModelConfig, ActionSkillId, ActionSkillScore } from '../src/types/domain';
import type { MemoryType, MemoryEntry, Observation, ProjectKnowledge, Recipe, KnowledgeState } from '../src/types/learning';
import type { SecretVault } from './keychain';
import { digest, type RunStore } from './runStore';
import { categoryOf, observe, profiles, pairs, modelVersion, measurableOutcome } from './learning';
import { candidates, recipeTarget, recipeId, testRecipe, validateRecipe } from './recipes';
import { applicableEvidence } from './proof';

export const projectKey = (root:string) => digest(fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root));
const now = () => new Date().toISOString();
const safe = (text:string, vault:SecretVault) => vault.redact(text)
  .replace(/\b(?:token|secret|password|api[-_ ]?key)\s*[:=]\s*\S+/gi,'[已隐藏]').trim().slice(0,2000);

export function transition(successes:number, failures:number, passed:boolean):KnowledgeState {
  if (!passed && successes===0 && failures<=1) return 'observation';
  if (failures>=3 && failures>=successes) return 'invalid';
  if (!passed || failures>0 && successes<failures*3) return 'degraded';
  return successes>=2 ? 'verified' : 'candidate';
}

interface RecallSnapshot {
  enabled: boolean;
  diagnostics?: string;
  entries: { id:string; fingerprint:string }[];
  recipes: { id:string; version:number; fingerprint:string }[];
}
function memoryFingerprint(entry:MemoryEntry) {
  return digest([entry.kind,entry.role,entry.id,entry.version,entry.text]);
}

function scopeFor(task:TaskRecord) {
  const board=task.runtime!;
  return {mode:task.mode,category:categoryOf(task).category,tier:board.tier ?? task.delivery?.tier ?? 'review',
    constraintsHash:digest([...(board.requirement?.intent.constraints ?? [])].sort()
      .concat(board.requirement?.constraints ? [JSON.stringify(board.requirement.constraints)] : []))};
}

export class Knowledge {
  readonly diagnostics:DiagnosticLearning;
  constructor(private sql:DatabaseSync) {
    this.diagnostics=new DiagnosticLearning(sql);
    sql.exec([
      'CREATE TABLE IF NOT EXISTS knowledge (project TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(project,id))',
      'CREATE TABLE IF NOT EXISTS knowledge_settings (project TEXT PRIMARY KEY, enabled INTEGER NOT NULL)',
      'CREATE TABLE IF NOT EXISTS observations (project TEXT, run TEXT, candidate TEXT, model TEXT, role TEXT, body TEXT NOT NULL, PRIMARY KEY(project,run,candidate,model,role))',
      'CREATE TABLE IF NOT EXISTS project_scores (project TEXT, version TEXT, model TEXT, skill TEXT, body TEXT NOT NULL, PRIMARY KEY(project,version,model,skill))',
      'CREATE TABLE IF NOT EXISTS recipe_versions (project TEXT, id TEXT, version INTEGER NOT NULL, consumed INTEGER NOT NULL, PRIMARY KEY(project,id))',
      'CREATE TABLE IF NOT EXISTS recipe_sources (project TEXT, id TEXT, run TEXT, version TEXT, verified TEXT, PRIMARY KEY(project,id,run))',
      'CREATE TABLE IF NOT EXISTS knowledge_revision (project TEXT PRIMARY KEY, revision TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS recipes (project TEXT, id TEXT, version INTEGER, body TEXT NOT NULL, PRIMARY KEY(project,id,version))',
    ].join(';\n'));
  }
  revision(project:string) {
    const key=projectKey(project);
    const value=this.sql.prepare('SELECT revision FROM knowledge_revision WHERE project=?').get(key);
    return digest([key, value?.revision ?? null]);
  }
  private changed(project:string) {
    this.sql.prepare('INSERT OR REPLACE INTO knowledge_revision VALUES (?,?)').run(projectKey(project),randomUUID());
  }
  scores(project:string, models:ModelConfig[]) {
    const result:Record<string,Partial<Record<ActionSkillId,ActionSkillScore>>>={};
    if (!this.enabled(project)) return result;
    const versions=new Map(models.map(m=>[m.id,modelVersion(m)]));
    const rows=this.sql.prepare('SELECT version,model,skill,body FROM project_scores WHERE project=?').all(projectKey(project));
    for(const row of rows) {
      const id=String(row.model);
      if (row.version===versions.get(id)) (result[id] ??= {})[row.skill as ActionSkillId]=JSON.parse(String(row.body));
    }
    return result;
  }
  saveScore(project:string, model:ModelConfig, score:ActionSkillScore) {
    if (this.enabled(project)) this.sql.prepare('INSERT OR REPLACE INTO project_scores VALUES (?,?,?,?,?)')
      .run(projectKey(project),modelVersion(model),model.id,score.skillId,JSON.stringify(score));
  }
  enabled(project:string) {
    return this.sql.prepare('SELECT enabled FROM knowledge_settings WHERE project=?').get(projectKey(project))?.enabled !== 0;
  }
  setEnabled(project:string, enabled:boolean) {
    this.changed(project);
    this.sql.prepare('INSERT OR REPLACE INTO knowledge_settings VALUES (?,?)').run(projectKey(project),Number(enabled));
  }
  entries(project:string): MemoryEntry[] {
    return this.sql.prepare("SELECT body FROM knowledge WHERE project=? ORDER BY json_extract(body,'$.updatedAt') DESC")
      .all(projectKey(project)).map(r=>JSON.parse(String(r.body)));
  }
  observations(project:string):Observation[] {
    if (!this.enabled(project)) return [];
    return this.sql.prepare('SELECT body FROM observations WHERE project=? ORDER BY rowid DESC LIMIT 5000')
      .all(projectKey(project)).map(r=>JSON.parse(String(r.body)));
  }
  recipes(project:string):Recipe[] {
    return this.sql.prepare('SELECT body FROM recipes WHERE project=? ORDER BY version DESC')
      .all(projectKey(project)).map(r=>JSON.parse(String(r.body)));
  }
  inspect(project:string):ProjectKnowledge {
    const rows = this.observations(project);
    return { revision:this.revision(project), enabled:this.enabled(project), entries:this.entries(project), profiles:profiles(rows),
      pairs:pairs(rows), recipes:this.recipes(project) };
  }
  private put(project:string, e:MemoryEntry) {
    this.changed(project);
    this.sql.prepare('INSERT OR REPLACE INTO knowledge VALUES (?,?,?)').run(projectKey(project),e.id,JSON.stringify(e));
  }
  private putRecipe(project:string, e:Recipe) {
    this.changed(project);
    this.sql.prepare('INSERT OR REPLACE INTO recipes VALUES (?,?,?,?)').run(projectKey(project),e.id,e.version,JSON.stringify(e));
  }

  edit(project:string, input:{action:string; id?:string; text?:string; enabled?:boolean; role?:unknown}, vault:SecretVault) {
    const {action,id,text,enabled} = input;
    if (action==='toggle' && typeof enabled==='boolean') return this.setEnabled(project,enabled);
    if (action==='clear') {
      const key = projectKey(project);
      this.changed(project);
      for (const table of ['knowledge','observations','recipes','recipe_sources','recipe_versions','project_scores']) this.sql.prepare('DELETE FROM '+table+' WHERE project=?').run(key);
      return;
    }
    const item=this.entries(project).find(e=>e.id===id);
    if (action==='delete' && item) {
      this.changed(project);
      this.sql.prepare('DELETE FROM knowledge WHERE project=? AND id=?').run(projectKey(project),id!);
      return;
    }
    if (action==='enable' && item && typeof enabled==='boolean')
      return this.put(project,{ ...item,enabled,updatedAt:now() });
    if (action==='save' && (!id || item?.kind==='user') && typeof text==='string' && text.trim() && text.length<=2000) {
      const role = input.role === 'all' ? undefined : input.role === undefined ? item?.role : input.role;
      if (role !== undefined && role !== 'head' && role !== 'right_arm' && role !== 'left_arm')
        throw new Error('偏好仅可指定主控或执行角色');
      return this.put(project,{ id:item?.id ?? randomUUID(), kind:'user',role,text:safe(text,vault),source:'user',
        enabled:true,state:'verified',successes:0,failures:0,reliability:null,version:'project',updatedAt:now(),evidence:[] });
    }
    throw new Error('无效的记忆请求或项目范围');
  }

  private advanceRecipe(project:string, id:string, version:number) {
    this.sql.prepare('INSERT INTO recipe_versions VALUES (?,?,?,(SELECT COALESCE(MAX(rowid),0) FROM recipe_sources WHERE project=? AND id=?)) '+
      'ON CONFLICT(project,id) DO UPDATE SET version=MAX(version,excluded.version),consumed=MAX(consumed,excluded.consumed)')
      .run(project,id,version,project,id);
  }

  async manageRecipe(project:string, input:{id:string; version:number; action:string; approved?:boolean}, vault:SecretVault, current:()=>boolean=()=>true) {
    const {id,version,action}=input;
    const versions=this.recipes(project).filter(r=>r.id===id);
    const target=versions.find(r=>r.version===version);
    if (!target) throw new Error('复用检查不存在');
    if (action==='delete') {
      const key=projectKey(project);
      this.sql.exec('SAVEPOINT delete_recipe');
      try {
        this.changed(project);
        this.sql.prepare('DELETE FROM recipes WHERE project=? AND id=? AND version=?').run(key,id,version);
        // Deleting the latest version also retires unused samples from before
        // the deletion. Keep the sequence even when no visible version remains.
        if (version===versions[0].version) this.advanceRecipe(key,id,version);
        this.sql.exec('RELEASE delete_recipe');
      } catch (error) {
        this.sql.exec('ROLLBACK TO delete_recipe; RELEASE delete_recipe');
        throw error;
      }
      return;
    }
    if (action==='disable') return this.putRecipe(project,{...target,state:'disabled'});
    if (!this.enabled(project)) throw new Error('项目记忆已关闭');
    if (action==='test' && target.state!=='active') {
      const tests=await testRecipe(target,project,vault);
      const fresh=this.recipes(project).find(r=>r.id===id && r.version===version);
      if (!current() || !fresh || digest(fresh)!==digest(target)) throw new Error('测试期间版本已变更');
      return this.putRecipe(project,{...target,tests,state:'tested'});
    }
    if ((action==='activate' || action==='rollback') && input.approved===true && target.tests.length &&
        (target.state==='tested' || (target.state==='disabled' && target.reviewedAt))) {
      validateRecipe(target,project);
      const current=versions.find(r=>r.state==='active');
      if (action==='rollback' && (!current || current.version<=version)) throw new Error('没有可回滚的旧版');
      this.sql.exec('BEGIN IMMEDIATE');
      try {
        if (current) this.putRecipe(project,{...current,state:'disabled'});
        this.putRecipe(project,{...target,state:'active',reviewedAt:now()});
        this.sql.exec('COMMIT');
      } catch(error) { this.sql.exec('ROLLBACK'); throw error; }
      return;
    }
    throw new Error('必须完成隔离测试并明确审核通过');
  }

  private normal(task:TaskRecord) {
    const board=task.runtime!;
    return (board.strategyProfile?.settings.recall??'normal')==='normal'&&this.enabled(board.workspace);
  }
  diagnose(task:TaskRecord,context:WorkContext,log:string) {
    return this.normal(task)?this.diagnostics.diagnose(task.runtime!.diagnostics,context,log):'';
  }

  recall(project:string, task?:TaskRecord) {
    const memory:Record<MemoryType,string[]> = {user:[],project:[],model:[],experience:[]};
    for (const entry of this.recallEntries(project,task)) memory[entry.kind].push(entry.text);
    return memory;
  }

  // Store only identifiers and fingerprints. A new sibling run can add its
  // own observations without changing this run's inputs. Removed or disabled
  // text is never reconstructed from a stale copy of a prompt.
  freezeRecall(task:TaskRecord, runs:RunStore, entries:MemoryEntry[]) {
    const board=task.runtime!;
    const project=board.workspace;
    board.diagnostics=this.diagnostics.snapshot(this.normal(task));
    const snapshot:RecallSnapshot={
      diagnostics:digest([board.diagnostics.version,board.diagnostics.enabled]),
      enabled:this.enabled(project),
      entries:entries.map(e=>({id:e.id,fingerprint:memoryFingerprint(e)})),
      recipes:this.activeRecipes(task).map(r=>({id:r.id,version:r.version,fingerprint:digest(r)})),
    };
    runs.put(board.runId,'memory-input',snapshot);
    board.memoryRevision=digest(snapshot);
  }

  activeRecipes(task:TaskRecord, runs?:RunStore) {
    const board=task.runtime!;
    if (!this.enabled(board.workspace) || (board.strategyProfile?.settings.recall ?? 'normal')!=='normal') return [];
    const scope=scopeFor(task);
    const active=this.recipes(board.workspace).filter(r=>r.state==='active' && !!r.reviewedAt &&
      !!r.scope && digest(r.scope)===digest(scope) && r.id===recipeId(scope,r.kind,r.file));
    const frozen=runs?.get<RecallSnapshot>(board.runId,'memory-input');
    if (!frozen) return active;
    return frozen.recipes.map(row=>{
      const recipe=active.find(r=>r.id===row.id && r.version===row.version && digest(r)===row.fingerprint);
      if (!recipe) throw new Error('复用检查已变更，请重新确认');
      return recipe;
    });
  }

  restoreRecall(task:TaskRecord, runs:RunStore) {
    const board=task.runtime!;
    const project=board.workspace;
    const snapshot=runs.get<RecallSnapshot>(board.runId,'memory-input');
    const changed=()=>{ throw new Error('记忆或复用检查已变更，请重新确认以清除旧上下文'); };
    if (!snapshot) {
      if (board.memoryRevision && board.memoryRevision!==this.revision(project)) return changed();
      return this.recallEntries(project,task);
    }
    if (board.memoryRevision!==digest(snapshot) || snapshot.enabled!==this.enabled(project)) return changed();
    const set=board.diagnostics;
    if(snapshot.diagnostics && (!set || digest([set.version,set.enabled])!==snapshot.diagnostics||
        !this.diagnostics.valid(set,this.normal(task))))return changed();
    const allowed=this.recallEntries(project,task,new Set(snapshot.entries.map(e=>e.id)));
    if (this.activeRecipes(task,runs).length!==snapshot.recipes.length) return changed();
    return snapshot.entries.map(row=>allowed.find(e=>e.id===row.id && memoryFingerprint(e)===row.fingerprint) ?? changed());
  }

  affectsRecovery(task:TaskRecord, runs:RunStore, type:string, edit:{action:string;id?:string}) {
    const board=task.runtime;
    if (!board?.recovery || !board.memoryRevision) return false;
    const frozen=runs.get<RecallSnapshot>(board.runId,'memory-input');
    if (!frozen || edit.action==='clear' || edit.action==='toggle') return true;
    if (type==='recipes') return edit.action!=='test' && frozen.recipes.some(r=>r.id===edit.id);
    return frozen.entries.some(e=>e.id===edit.id);
  }

  recallEntries(project:string, task?:TaskRecord, frozen?:Set<string>) {
    const memory:MemoryEntry[] = [];
    if (!this.enabled(project)) return memory;
    const board = task?.runtime;
    const mode = board?.strategyProfile?.settings.recall ?? 'normal';
    if (mode === 'off') return memory;
    for (const e of this.entries(project)) {
      if (frozen && !frozen.has(e.id)) continue;
      if (mode === 'preferences' && e.kind !== 'user') continue;
      if (!e.enabled || e.state==='invalid') continue;
      if (board) {
        if (e.kind==='model' || e.state!=='verified' ||
            (e.kind!=='user' && e.version!==board.workspaceRevision) ||
            (e.kind==='experience' && (e.appliesTo!==categoryOf(task!).category || e.scopeHash!==digest(scopeFor(task!))))) continue;
        if (e.kind==='experience' && (!e.lastVerified || !Number.isFinite(Date.parse(e.lastVerified)) || Date.now()-Date.parse(e.lastVerified)>90*86400000)) continue;
      }
      if (!frozen && memory.filter(item=>item.kind===e.kind && item.role===e.role).length>=6) continue;
      memory.push(e);
    }
    return memory;
  }

  captureUser(task:TaskRecord,vault:SecretVault) {
    const project=task.workspacePath!;
    if (!this.enabled(project)||task.runtime?.strategyProfile?.settings.recall==='off') return;
    const confirmed = task.runtime?.requirement;
    if (!confirmed || confirmed.workspace !== project) return;
    for (const text of confirmed.remember ?? []) {
      // Exact provenance and sensitive-data filtering. Neither can opt a
      // user into memory by detecting words in the request.
      if (!text || text.length > 600 || !confirmed.request.includes(text) || safe(text,vault)!==text ||
          /密码|密钥|token|API_KEY|password/i.test(text)) continue;
      const id=digest(['user',text]);
      if (!this.entries(project).some(e=>e.id===id)) this.put(project,{
        id, kind:'user',text:safe(text,vault),source:task.runtime!.runId,enabled:true,state:'verified',
        successes:0,failures:0,reliability:null,version:'project',updatedAt:now(),evidence:[],
      });
    }
  }

  record(task:TaskRecord, models:ModelConfig[], vault:SecretVault) {
    const board=task.runtime!;
    const project=board.workspace;
    if (!this.normal(task)) return;
    this.diagnostics.record(task,projectKey(project));
    const selected=task.delivery?.candidates.find(c=>c.id===task.delivery?.selected);
    const passed=!!selected?.passed;
    const proof=selected?.evidence.flatMap(e=>e.digest?[e.digest]:[]) ?? [];
    const version=board.publishedRevision ?? board.workspaceRevision;
    const base={ source:board.runId,enabled:true,version,updatedAt:now(),evidence:proof,
      successes:Number(passed),failures:Number(!passed),reliability:null,
      state:passed?'verified' as const:'observation' as const };
    const issues=board.errors.map(e=>e.cause).join('、');
    this.put(project,{...base,id:'project/'+board.runId,kind:'project', text:safe([
      task.brief.goal, '需求版本 '+board.requirementVersion, ...board.nodes.map(n=>n.contract),
      ...task.brief.confirmedDecisions.slice(-4).map(d=>d.text),
      ...selected?.files?.map(f=>f.path) ?? [], issues && '已知限制 '+issues,
    ].filter(Boolean).join(' · '),vault)});
    const outcomes=observe(task,models);
    for (const row of outcomes) this.sql.prepare('INSERT OR IGNORE INTO observations VALUES (?,?,?,?,?,?)')
      .run(projectKey(project),board.runId,row.candidate,row.model,row.role,JSON.stringify(row));
    this.put(project,{...base,id:'model/'+board.runId,kind:'model',text:safe(
      outcomes.map(o=>[o.version,o.category,o.role,o.delivered?'通过':'未通过'].join(' ')).join(' · ') ||
      '联合产物，不单独归因',vault)});
    if (!selected || !measurableOutcome(selected, board.requirement)) return;
    const evidence = applicableEvidence(selected.evidence, board.requirement?.acceptance ?? selected.checks, selected.visualReview);
    const methods = candidates({ ...selected, evidence });
    const active = evidence.filter(e=>e.kind==='command' || e.kind==='browser' || e.kind==='assertion');
    const observations = active.length ? active : evidence.filter(e=>e.kind==='diff' && e.observation?.jsonValid !== undefined);
    const targets = observations.map(recipeTarget);
    const reusable = targets.length > 0 && targets.every(Boolean);
    const labels = observations.map(e => {
      if (e.kind==='command') return e.command ?? '未绑定命令';
      if (e.kind==='browser') return '截图 ' + (e.entry ?? '未绑定入口');
      if (e.kind==='assertion') return (e.validator ?? '专项检查') + ' ' + (e.probe?.file ?? '');
      return 'JSON ' + (e.target ?? '未绑定文件');
    }).sort();
    const method = safe([...new Set(labels)].join(' + ') || '逐项核对产物', vault);
    const appliesTo=categoryOf(task).category;
    const scope=scopeFor(task);
    // A localized label never identifies a recipe. Match the exact method
    // and file, and keep non-reusable measurements local to this revision.
    const keys=observations.map(e=>digest([e.kind,e.command,e.target,e.entry,e.page,e.probe])).sort();
    const id = reusable ? digest(['method-v4',scope,targets.map(t=>digest(t)).sort()]) :
      digest(['measurement-v4',scope,keys,version]);
    const prior=this.entries(project).find(e=>e.id===id);
    if (prior?.source===board.runId || prior?.origins?.some(o=>o.run===board.runId)) return;
    const successes=(prior?.successes ?? 0)+Number(passed);
    const failures=(prior?.failures ?? 0)+Number(!passed);
    const independent = new Set([...(prior?.evidence ?? []), ...proof]);
    const state=transition(successes, failures, passed);
    const entry:MemoryEntry={
      ...base,kind:'experience',id,appliesTo,scopeHash:digest(scope),problem:safe(board.originalRequest,vault),
      rootCause:issues || '未观察到已知缺陷',method,text:appliesTo+' · 已使用的检查 '+method,
      state: state==='verified' && (!proof.length || !methods.length && !evidence.some(e=>e.ok &&
        !e.blocked && e.kind==='assertion' && e.digest)) ? 'candidate' : state,
      origins:[...(prior?.origins ?? []),{run:board.runId,version}].slice(-60),
      successes,failures,enabled:prior?.enabled ?? true,
      evidence:[...independent].slice(-60),reliability:successes/(successes+failures),
      lastVerified:passed?now():prior?.lastVerified,
    };
    this.put(project,entry);
    if (!selected || !passed || !entry.enabled || entry.state==='invalid' || entry.state==='degraded') return;
    for (const recipe of methods) {
      const key=projectKey(project);
      const compatibility=recipeId(scope,recipe.kind,recipe.file);
      this.sql.prepare('INSERT OR IGNORE INTO recipe_sources VALUES (?,?,?,?,?)')
        .run(key,compatibility,board.runId,version,now());
      const cursor=this.sql.prepare('SELECT version,consumed FROM recipe_versions WHERE project=? AND id=?').get(key,compatibility);
      const origins=this.sql.prepare('SELECT run,version FROM recipe_sources WHERE project=? AND id=? AND verified>=? AND rowid>? ORDER BY rowid DESC LIMIT 2')
        .all(key,compatibility,new Date(Date.now()-90*86400000).toISOString(),Number(cursor?.consumed ?? 0))
        .map(r=>({run:String(r.run),version:String(r.version)}));
      const sources=origins.map(o=>o.run);
      if (sources.length<2) continue;
      const latest=this.recipes(project).find(e=>e.id===compatibility);
      if (latest?.state==='candidate' || latest?.state==='tested') continue;
      const proposal:Recipe={ ...recipe,scope,id:compatibility,version:Number(cursor?.version ?? latest?.version ?? 0)+1,
        permission:'isolated-read',created:now(),tests:[],state:'candidate',evidence:sources,origins };
      try { validateRecipe(proposal,project); } catch { continue; }
      this.sql.exec('SAVEPOINT propose_recipe');
      try {
        this.putRecipe(project,proposal);
        this.advanceRecipe(key,compatibility,proposal.version);
        this.sql.exec('RELEASE propose_recipe');
      } catch (error) {
        this.sql.exec('ROLLBACK TO propose_recipe; RELEASE propose_recipe');
        throw error;
      }
    }
  }
}
