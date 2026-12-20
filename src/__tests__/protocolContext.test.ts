// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, beforeEach, afterEach } from 'vitest';
import { FrankensteinDatabase } from '../../server/db';
import { filterModelsByProviderConstraint, getFoundationalSpec } from '../../server/routing';
import { newBoard } from '../../server/lifecycle';
import { workspaceRevision } from '../../server/snapshots';
import { projectIndex, retrieve, fitContext, blindProof, projectContext, projectPrompt, recordSources } from '../../server/context';
import { validateEnvelope, envelope, allowedCall, normalizeToolArguments } from '../../server/protocol';
import { executeWorkspaceCommand, evaluateCommandPolicy } from '../../server/policy';
import { getToolsForRole } from '../../server/tools';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';
import type { SecretVault } from '../../server/keychain';
import type { TaskRecord } from '../types/domain';

let root: string, workspace: string, db: FrankensteinDatabase, task: TaskRecord;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-context-'));
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace,'alpha.ts'), "import { value } from './beta'; export function computeTotal() { return value; }");
  fs.writeFileSync(path.join(workspace,'beta.ts'), 'export const value=1');
  fs.writeFileSync(path.join(workspace,'.env'), 'unrelated');
  fs.writeFileSync(path.join(root,'sibling'), 'private-value');
  fs.symlinkSync(path.join(root,'sibling'), path.join(workspace,'link'));
  db = new FrankensteinDatabase(path.join(root,'data'), workspace);
  task = { ...structuredClone(INITIAL_TASKS[0]), id: 'test', title: 'test', stream: [],
    workspacePath: workspace, turnCount: 0, ledger: [], workflowVersion: 2, running: false };
  task.runtime = newBoard(task, 'computeTotal', workspace, workspaceRevision(workspace));
  task.runtime.tier = 'auto';
  task.runtime.requirement = { request: 'computeTotal', confirmedAt: new Date().toISOString(), version: 1,
    workspaceRevision: task.runtime.workspaceRevision, workspace, digest: 'test', acceptance: [],
    intent: { what: 'computeTotal', why: '', constraints: ['no network'], how: [], preferences: [] } };
});
afterEach(() => { db.close(); fs.rmSync(root,{ recursive:true, force:true }); });

it('finds symbols, resolves dependencies and projects only permitted current data', () => {
  const index = projectIndex(task, INITIAL_POLICY_RULES);
  const found = retrieve(index, 'computeTotal');
  expect(found.map(f => f.file)).toEqual(['alpha.ts','beta.ts']);
  expect(found[0].dependencies).toContain('beta');
  const prompt = projectContext(task,'right_arm',INITIAL_MODELS[0],db.runs, INITIAL_POLICY_RULES, ['REQUIRED_ERROR'],
    { user: ['other role memory'] });
  expect(prompt).toContain('no network');
  expect(prompt).toContain('REQUIRED_ERROR');
  expect(prompt).not.toContain('other role memory');
  expect(() => projectContext(task,'torso',INITIAL_MODELS[0],db.runs,[],[])).toThrow();
  task.runtime!.workspaceRevision = 'stale';
  expect(() => projectContext(task,'head',INITIAL_MODELS[0],db.runs,[],[])).toThrow();
});

it('drops optional material only and rejects overlong mandatory context', () => {
  const model = { ...INITIAL_MODELS[0], effectiveContextTokens: 1000 };
  const text = 'BEGIN' + 'item '.repeat(150) + 'HARD REQUIREMENT';
  const value = fitContext(model,[text],[{source:'history',text:'old'.repeat(2000)}]);
  expect(value.text).toBe(text);
  expect(value.omitted).toEqual(['history']);
  expect(() => fitContext(model, [text.repeat(10)], [])).toThrow(/上下文/);
});

it('removes prior conclusions, workflow and identity from independent review and validates envelopes', () => {
  const data = blindProof([
    {id:'E1',kind:'diff',ok:true,label:'alpha.ts',log:'actual'},
    {id:'E2',kind:'workflow',ok:true,label:'文件操作记录',log:'author A'},
    {id:'H1',kind:'history',ok:true,label:'old',log:'previous failure'},
  ], [], 1000);
  expect(data).toContain('actual');
  expect(data).not.toMatch(/author|previous/);
  task.runtime!.sources.push('model_identity');
  const packet = envelope(task, 'torso', 'blind/candidate', data);
  expect(packet.input.sources).not.toContain('model_identity');
  expect(() => validateEnvelope({ ...packet, version: 2 })).toThrow();
  expect(() => validateEnvelope({ ...packet, confidence: 5 })).toThrow();
  expect(() => validateEnvelope({ ...packet, status: 'completed' })).toThrow();
});

it('presents measured values and exact targets to reviewers even when the diagnostic text is empty', () => {
  const shown = JSON.parse(blindProof([{id:'E1',kind:'assertion',validator:'api',criterion:'C1',
    checkIds:['K1'],ok:true,label:'service',log:'',observation:{status:200,actualMs:3.8},
    probe:{kind:'api',file:'app.js',url:'/health',method:'GET',status:200,maxMs:20} }],[],4096));
  expect(shown[0]).toMatchObject({probe:{url:'/health',maxMs:20},observation:{status:200,actualMs:3.8}});
});

it('checks parameter types and enforces role paths and real command boundaries', () => {
  const tools = getToolsForRole('frankenstein','executor').filter(t => t.name === 'write_file');
  const valid = { id: 't1', name:'write_file', arguments:{ path: 'alpha.ts', content:'abc' } };
  expect(allowedCall(valid, tools, workspace, ['alpha.ts'])).toBe(true);
  for (const p of ['.env','link','../private','beta.ts','/sys/test','.git/config','secrets.json']) {
    expect(allowedCall({ ...valid, arguments: { ...valid.arguments, path:p } },tools,workspace,['alpha.ts'])).toBe(false);
  }
  // Models sometimes echo the absolute workspace path; accept it only when it
  // resolves inside this workspace and still obeys allowedFiles.
  expect(normalizeToolArguments({ ...valid, arguments: { ...valid.arguments, path: path.join(workspace, 'alpha.ts') } }, workspace).arguments)
    .toEqual({ ...valid.arguments, path: 'alpha.ts' });
  expect(allowedCall({ ...valid, arguments: { ...valid.arguments, path: path.join(workspace, 'alpha.ts') } },
    tools, workspace, ['alpha.ts'])).toBe(true);
  expect(allowedCall({ ...valid, arguments: { ...valid.arguments, path: path.join(workspace, 'beta.ts') } },
    tools, workspace, ['alpha.ts'])).toBe(false);
  expect(allowedCall({ ...valid, arguments: { ...valid.arguments, path: path.join(workspace, '..', 'outside.ts') } },
    tools, workspace)).toBe(false);
  // Candidates and verifiers run in a snapshot copy, while tool calls may
  // still name the visible workspace path (`/app`). Resolve that alias into
  // the copy rather than rejecting the call as an out-of-workspace path.
  const snapshot = path.join(root, 'snapshot');
  expect(normalizeToolArguments({
    ...valid, arguments: { ...valid.arguments, path: path.join(workspace, 'alpha.ts') },
  }, snapshot, workspace).arguments).toEqual({ ...valid.arguments, path: 'alpha.ts' });
  expect(allowedCall({
    ...valid, arguments: { ...valid.arguments, path: path.join(workspace, 'alpha.ts') },
  }, tools, snapshot, ['alpha.ts'], workspace)).toBe(true);
  expect(allowedCall({
    ...valid, arguments: { ...valid.arguments, path: path.join(workspace, 'beta.ts') },
  }, tools, snapshot, ['alpha.ts'], workspace)).toBe(false);
  expect(allowedCall({ ...valid, arguments:{ path:'alpha.ts', content:42 } },tools,workspace)).toBe(false);
  expect(allowedCall({ ...valid, arguments:{ ...valid.arguments, allow:true } },tools,workspace)).toBe(false);
  expect(allowedCall({ ...valid, name:'run_command' },tools,workspace)).toBe(false);
  for (const cmd of ['pnpm test && echo extra','prefix pnpm test','lsanything','git status\npwd'])
    expect(evaluateCommandPolicy(cmd,'auto',INITIAL_POLICY_RULES,new Set()).verdict).not.toBe('allow');
});

it('guards against stale saves across processes sharing one SQLite database', () => {
  db.saveTask(task);
  db.runs.record(task,'TaskCreated','open');
  const other = new FrankensteinDatabase(db.dataDir,workspace);
  try {
    const stale = other.getTask(task.id)!;
    db.runs.record(task,'StateChanged','reading',{next:'Understanding'});
    expect(() => other.saveTask(stale)).toThrow(/过期/);
    expect(other.getTask(task.id)?.runtime?.state).toBe('Understanding');
  } finally { other.close(); }
});

const vault = { redact: (s: string) => s } as SecretVault;
it.runIf(process.platform === 'darwin')('confines read and write access to the verification copy', async () => {
  const verify = (command: string) => executeWorkspaceCommand(command,workspace,vault,5000,undefined,true);
  expect((await verify('cat alpha.ts')).exitCode).toBe(0);
  expect((await verify('cat ../sibling')).exitCode).not.toBe(0);
  expect((await verify('cat link')).lines.join(' ')).not.toContain('private-value');
  expect((await verify('echo copied > file')).exitCode).toBe(0);
  expect((await verify('echo copied > ../sibling')).exitCode).not.toBe(0);
  expect(fs.readFileSync(path.join(root,'sibling'),'utf8')).toBe('private-value');
});

it.runIf(process.platform !== 'win32')('terminates a child ignoring SIGTERM even after its shell exits', async () => {
  fs.writeFileSync(path.join(workspace,'child.cjs'),
    'process.on("SIGTERM",()=>{});require("node:fs").writeFileSync("pid",String(process.pid));setTimeout(()=>{},8000)');
  const controller = new AbortController();
  const command = executeWorkspaceCommand('node child.cjs >/dev/null 2>&1 & wait', workspace,vault,6000,controller.signal);
  const file = path.join(workspace,'pid');
  for (let i=0; i<100 && !fs.existsSync(file); i++) await delay(20);
  controller.abort();
  expect((await command).exitCode).toBe(130);
  const pid = Number(fs.readFileSync(file,'utf8'));
  const alive = () => { try { process.kill(pid,0); return true; } catch { return false; } };
  for (let i=0; i<40 && alive(); i++) await delay(20);
  expect(alive()).toBe(false);
});

it('restricts calls to exact provider ids and ignores provider names and message wording',()=>{
  const models=['alpha','alpha2','beta'].map(providerId=>({...INITIAL_MODELS[0],providerId,providerName:'Alpha'}));
  expect(filterModelsByProviderConstraint(models,'alpha')).toEqual([models[0]]);
  for (const id of ['missing', 'alp', 'Alpha', 'ALPHA', '']) expect(filterModelsByProviderConstraint(models,id)).toEqual([]);
  expect(filterModelsByProviderConstraint(models,undefined)).toEqual(models);
  task.stream.push({ id:'large',seq:1000,kind:'user',timestamp:'',content:'只用 Alpha 服务商'.repeat(200) });
  expect(getFoundationalSpec(task)).toBe(task.runtime?.requirement?.request ?? '');
});

it('detects a live tree changed after the index was built and never relabels it with the frozen revision',()=>{
  projectContext(task,'head',INITIAL_MODELS[0],db.runs,[],[]);
  fs.writeFileSync(path.join(workspace,'beta.ts'),'export const LATER_EDIT=2');
  expect(()=>projectIndex(task,[])).toThrow(/工作区/);
  expect(()=>projectContext(task,'right_arm',INITIAL_MODELS[0],db.runs,[],[])).toThrow(/工作区/);
});

it('keeps provenance per request and only marks memories that fit in that role context',()=>{
  task.brief.confirmedDecisions=[{id:'D1',source:'user',time:'1',text:'planning only'}];
  const entries=[
    {kind:'user' as const,id:'oversized',text:'长'.repeat(5000)},
    {kind:'user' as const,id:'fits',text:'small preference'},
    {kind:'project' as const,id:'planning',text:'project history'},
  ];
  const model={...INITIAL_MODELS[0],effectiveContextTokens:850};
  const head=projectPrompt(task,'head',model,db.runs,[],[],entries);
  expect(head.text).toContain('project history');
  expect(head.text).toContain('planning only');
  expect(head.text).not.toContain('长'.repeat(10));
  expect(task.runtime?.usedMemories).toEqual([]);
  recordSources(task,head.sources);
  const arm=projectPrompt(task,'right_arm',model,db.runs,[],[],entries);
  const sent=envelope(task,'right_arm','execute/1/main/1',arm.text,undefined,null,arm.sources);
  recordSources(task,sent.input.sources);
  expect(arm.text).toContain('small preference');
  expect(arm.text).not.toMatch(/planning only|project history/);
  expect(sent.input.sources).toContain('memory/fits');
  expect(sent.input.sources).not.toContain('decision/D1');
  expect(sent.input.sources).not.toContain('memory/planning');
  expect(task.runtime!.sources).toContain('decision/D1');
  expect(task.runtime!.usedMemories).toEqual(['fits','planning']);
});

it('filters user preferences by actual anatomical role and rejects unsupported destinations',()=>{
  const vault={redact:(value:string)=>value} as SecretVault;
  const k=db.knowledge;
  const roles=['head','right_arm','left_arm'] as const;
  for (const role of roles) k.edit(workspace,{action:'save',text:'private-'+role,role},vault);
  expect(()=>k.edit(workspace,{action:'save',text:'leak',role:'torso'},vault)).toThrow();
  k.freezeRecall(task,db.runs,k.recallEntries(workspace,task));
  const entries=k.restoreRecall(task,db.runs);
  for (const role of roles) {
    const prompt=projectPrompt(task,role,INITIAL_MODELS[0],db.runs,INITIAL_POLICY_RULES,[],entries);
    expect(prompt.text).toContain('private-'+role);
    for(const other of roles.filter(r=>r!==role)) expect(prompt.text).not.toContain('private-'+other);
  }
  k.edit(workspace,{action:'enable',id:entries[0].id,enabled:false},vault);
  expect(()=>k.restoreRecall(task,db.runs)).toThrow(/变更/);
});

it.runIf(process.platform==='darwin')('supports multiline verification inside the snapshot without granting writes to the system temp folder',async()=>{
  const result=await executeWorkspaceCommand("node - <<'CHECK'\nconsole.log('checked in copy')\nCHECK",workspace,vault,5000,undefined,true);
  expect(result.exitCode,result.lines.join(' ')).toBe(0);
  expect(result.lines.join(' ')).toContain('checked in copy');
  expect((await executeWorkspaceCommand('echo no > ../sibling',workspace,vault,5000,undefined,true)).exitCode).not.toBe(0);
  expect(fs.readFileSync(path.join(root,'sibling'),'utf8')).toBe('private-value');
});
