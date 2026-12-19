import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CandidateReport } from '../src/types/domain';
import type { Recipe, RecipeScope } from '../src/types/learning';
import type { SecretVault } from './keychain';
import { executeWorkspaceCommand } from './policy';
import { inspectWorkspaceWebpage, renderedPage } from './headlessInspect';
import { safePath, Snapshots } from './snapshots';
import { digest } from './runStore';
import { checkEvidence } from './evidence';
import { isPermissionTier } from '../src/data/initialPolicies';

export function recipeId(scope:RecipeScope, kind:Recipe['kind'], file:string) {
  return digest(['recipe-v3',scope.mode,scope.category,scope.tier,scope.constraintsHash,kind,file]);
}

// The generator can select one of three audited operations and a literal
// relative filename. No text produced by an agent is ever evaluated as code.
export function validateRecipe(entry: Recipe, project: string) {
  if (!['syntax','json','page'].includes(entry.kind) || entry.permission !== 'isolated-read' ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.\/-]{0,199}$/.test(entry.file) ||
      path.posix.normalize(entry.file) !== entry.file || !safePath(project,entry.file) ||
      (entry.kind === 'page' ? entry.file !== 'index.html' : entry.kind === 'json' ?
        !entry.file.endsWith('.json') : !/\.[cm]?js$/.test(entry.file)) ||
      !entry.scope || !isPermissionTier(entry.scope.tier) || !entry.scope.category ||
      !['frankenstein','shangyang'].includes(entry.scope.mode) || !/^[a-f0-9]{64}$/.test(entry.scope.constraintsHash) ||
      entry.id !== recipeId(entry.scope,entry.kind,entry.file) || new Set(entry.evidence).size < 2 ||
      !Number.isSafeInteger(entry.version) || entry.version < 1)
    throw new Error('复用检查未通过文件、权限或来源校验');
}

export function candidates(report: CandidateReport) {
  if (!report.passed || report.blockers.length) return [];
  const methods = new Map<string, Pick<Recipe,'id'|'kind'|'file'>>();
  const add = (kind:Recipe['kind'], file:string) => {
    const id = digest([kind,file]);
    methods.set(id,{id,kind,file});
  };
  for (const record of report.evidence) {
    if (!record.ok || record.blocked || !record.digest || record.candidateId!==report.id ||
        !record.workspaceRevision || !record.requirementVersion || !record.verifiedAt ||
        (report.workspaceRevision && report.workspaceRevision!==record.workspaceRevision) ||
        (report.requirementVersion && report.requirementVersion!==record.requirementVersion) ||
        (report.verifiedAt && report.verifiedAt!==record.verifiedAt)) continue;
    try {
      if (!checkEvidence([record],{candidateId:report.id,workspaceRevision:record.workspaceRevision,
          requirementVersion:record.requirementVersion,verifiedAt:record.verifiedAt})) continue;
    } catch {continue;}
    if (record.kind==='command' && record.exitCode===0) {
      const match = /^node --check ([a-zA-Z0-9_][\w./-]*\.[cm]?js)$/.exec(record.label);
      if (match) add('syntax',match[1]);
    }
    if (record.kind==='browser' && record.screenshot && !record.replay) add('page','index.html');
    if (record.kind==='diff' && record.label.endsWith('.json JSON')) add('json',record.label.slice(0,-5));
    if (record.kind==='diff' && record.label.endsWith('.json') && !record.truncated) {
      try {
        JSON.parse(record.log.slice(record.log.indexOf('\n')+1).split('\n变更片段\n')[0]);
        add('json',record.label);
      } catch { /* A partial or malformed artifact cannot seed a reusable validator. */ }
    }
  }
  return [...methods.values()];
}

export async function testRecipe(entry: Recipe, project: string, vault: SecretVault) {
  validateRecipe(entry, project);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-recipe-'));
  const pool = new Snapshots(root);
  const tests:string[] = ['静态检查', '仅隔离读取'];
  try {
    for (const valid of [true,false,true]) {
      const dir = pool.fork();
      const file = path.join(dir,entry.file);
      fs.mkdirSync(path.dirname(file),{recursive:true});
      let ok:boolean;
      if (entry.kind==='page') {
        if (valid) fs.writeFileSync(file, '<body style="background:#234;color:white"><h1>Page check</h1></body>');
        const probe = await inspectWorkspaceWebpage({workspacePath:dir, entryPath:entry.file,
          waitMs:300, screenshotAbsPath:path.join(dir,'screen.png'),signal:AbortSignal.timeout(25000)});
        ok = renderedPage(probe);
      } else if (entry.kind==='json') {
        fs.writeFileSync(file,valid?'{"ready":true}':'{');
        try { JSON.parse(fs.readFileSync(file,'utf8')); ok=true; } catch { ok=false; }
      } else {
        fs.writeFileSync(file,valid?'const a=1':'const a=');
        const result = await executeWorkspaceCommand('node --check '+ entry.file,dir,vault,5000,undefined,true);
        if (result.exitCode !== 0 && result.exitCode !== 1) throw new Error('隔离检查不可用');
        ok=result.exitCode===0;
      }
      if (ok !== valid) throw new Error('复用检查的正反例未通过');
      tests.push(valid ? '有效输入通过' : '无效输入被拒绝');
    }
    if (fs.readdirSync(root).length) throw new Error('隔离检查污染原目录');
    return [...tests,'输出布尔值匹配','回归验证通过'];
  } finally {
    pool.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
