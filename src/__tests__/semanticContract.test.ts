// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { propose, freezeRequirement } from '../../server/alignment';
import { newBoard } from '../../server/lifecycle';
import { parseCoordinatorPlan } from '../../server/routing';
import { parseProbes } from '../../server/probes';
import { INITIAL_TASKS } from './initialTasks';
import type { TaskRecord } from '../types/domain';

let task: TaskRecord;
let root: string;
const request = '修复不能打开页面的问题，提供截图。';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'frank-contract-'));
  task = structuredClone(INITIAL_TASKS[0]);
  task.workspacePath = root;
  task.stream = [];
  task.runtime = newBoard(task, request, root, 'rev');
  task.runtime.state = 'AwaitingConfirmation';
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const proposal = {
  schemaVersion: 2, what: '修复报告页',
  constraints: { browser: 'permitted', commands: 'forbidden', network: 'forbidden' },
  acceptance: [{ text: request, checks: [
    { kind: 'diff', target: 'report.html' },
    { kind: 'browser', entry: 'report.html', selector: 'main', assert: 'visible', screenshot: true },
  ] }],
};
function align(a: unknown, b: unknown = a) {
  propose(task, request, [JSON.stringify(a), JSON.stringify(b)], '12:00');
}

it('does not apply new UI routing preferences to an already displayed draft', () => {
  align(proposal);
  task.preferences = { mode:'compete' };
  expect(()=>freezeRequirement(task,'rev')).toThrow(/重新核对/);
  align(proposal);
  expect(freezeRequirement(task,'rev').routing?.mode).toBe('compete');
});

it('requires both readings to agree on alternatives before weakening a mandatory check', () => {
  const options = (second: string) => ({...proposal,acceptance:[{text:'可替代的结果',checks:[
    {kind:'diff',target:'a.js',anyOf:'files'}, {kind:'diff',target:second,anyOf:'files'},
  ]}]});
  align(options('b.js'),options('c.js'));
  expect(task.stream.at(-1)?.interview?.options).toEqual([]);
  expect(task.brief.openQuestions.join('')).toContain('替代');
  align(options('b.js'));
  expect(task.stream.at(-1)?.interview?.question).toContain('任选组 files');
  expect(freezeRequirement(task,'rev').acceptance[0].checks).toHaveLength(2);
});

it('rejects malformed skill lists at the plan boundary instead of silently discarding them', () => {
  const plan = { message: 'ok', adjustmentRequested: true, continueTask: true, assignments: [] };
  const slot = { slotId: 'right_arm', modelId: 'model', reason: '计划' };
  for (const requiredSkills of [null, 'greenfield_codegen', ['greenfield_codegen', 'unknown_skill']]) {
    expect(parseCoordinatorPlan(JSON.stringify({ ...plan, requiredSkills }))).toBeNull();
    expect(parseCoordinatorPlan(JSON.stringify({ ...plan, assignments: [{ ...slot, requiredSkills }] }))).toBeNull();
  }
  const requiredSkills = ['greenfield_codegen', 'greenfield_codegen'];
  expect(parseCoordinatorPlan(JSON.stringify({ ...plan, requiredSkills }))?.requiredSkills).toEqual(['greenfield_codegen']);
});

it('attributes the same invalid probe to the stage which supplied it', () => {
  const probe = { kind: 'api', file: 'api.js', method: 'GET', url: '/health', status: 999 };
  const acceptance = [{ text: request, checks: [{ kind: 'assertion', probe }] }];
  expect(() => align({ ...proposal, acceptance })).toThrow(expect.objectContaining({ cause: 'requirement' }));
  expect(() => parseProbes([{ ...probe, criterion: 'C1' }], root, ['C1']))
    .toThrow(expect.objectContaining({ cause: 'planning' }));
});

it('shows the exact checks before confirmation and freezes both obligations independently of wording', () => {
  writeFileSync(join(root, 'index.html'), '');
  align(proposal);
  expect(task.stream.at(-1)?.interview?.question).toContain('report.html');
  expect(task.stream.at(-1)?.interview?.question).toContain('禁止命令');
  const spec = freezeRequirement(task, 'rev');
  expect(spec).toMatchObject({ schemaVersion: 2, constraints: proposal.constraints,
    acceptance: [{ id: 'C1', text: request, checks: [
      { id: 'K1', kind: 'diff', target: 'report.html' },
      { id: 'K2', kind: 'browser', entry: 'report.html', selector: 'main' },
    ] }] });
  task.brief.acceptanceCriteria[0].text = 'no browser';
  expect(spec.acceptance[0].text).toBe(request);
  expect(() => freezeRequirement(task, 'rev')).toThrow();
});

it('never confirms an unresolved conflict or an ambiguous page entry', () => {
  align(proposal, { ...proposal, constraints: { ...proposal.constraints, browser: 'forbidden' } });
  expect(task.stream.at(-1)?.interview?.options).toEqual([]);
  expect(task.brief.openQuestions.join()).toContain('浏览器');
  expect(() => freezeRequirement(task, 'rev')).toThrow();
  const auto = { ...proposal, acceptance: [{ text: '截图', checks: [{ kind: 'browser' }] }] };
  writeFileSync(join(root, 'index.html'), '');
  writeFileSync(join(root, 'report.html'), '');
  align(auto);
  expect(task.brief.openQuestions.join()).toContain('入口');
  expect(task.stream.at(-1)?.interview?.options).toEqual([]);
});

it('records how a single implicit entry was resolved and catches a change to only its target', () => {
  writeFileSync(join(root, 'report.html'), '');
  align({ ...proposal, acceptance: [{ text: '截图', checks: [{ kind: 'browser' }] }] });
  const check = task.brief.acceptanceCriteria[0].checks![0];
  expect(check).toMatchObject({ entry: 'report.html', entrySource: 'unique' });
  Object.assign(check, { entry: 'another.html' });
  expect(() => freezeRequirement(task, 'rev')).toThrow();
});

it.each([
  [], [{kind:'diff'}], [{kind:'browser',entry:'../index.html'}],
  [{kind:'browser',entry:'%2E%2E/index.html'}], [{kind:'browser',entry:'other.html',width:320}],
  [{kind:'other'}], [{id:'duplicate',kind:'document'},{id:'duplicate',kind:'history'}],
  [{kind:'command',command:'node --version',approved:true}],
])('rejects invalid or unauthorized check payloads %#', (...checks) => {
  expect(() => align({ ...proposal, acceptance: [{ text: request, checks }] })).toThrow();
});

it('compiles a separate screenshot for a second criterion alongside a bound interaction probe', async () => {
  const { compileVerification } = await import('../../server/verification');
  const click = {kind:'interaction',file:'report.html',width:360,height:640,target:'#count',click:'button',text:'1'};
  align({ ...proposal, acceptance: [
    {text:'操作', checks:[{kind:'assertion',probe:click}]},
    {text:'外观', checks:[{kind:'browser',entry:'report.html?lang=zh#top',visualReview:true}]},
  ] });
  const spec = freezeRequirement(task, 'rev');
  const plan = compileVerification(spec, {verificationCommands:['node --check x.js'],probes:[{
    kind:'fullstack',criterion:'C1',file:'report.html',handler:'service.mjs',width:360,height:640,url:'/api/title',
    pointer:'/title',input:'#title',click:'#save',target:'#last',status:201,value:'A',beforeText:'None',text:'A',
  }]});
  expect(plan.probes).toEqual([{...click,criterion:'C1'}]);
  expect(plan.pages).toMatchObject([{id:'K2',entry:'report.html?lang=zh#top'}]);
  expect(plan.commands).toEqual([]);
  expect(compileVerification({...spec, request:'不要打开页面', acceptance:spec.acceptance.map(c=>({...c,text:'new copy'}))},
    {verificationCommands:[]})).toEqual(plan);
});

it('requires both target-specific edit and browser proof even when the reviewer cites only a diff', async () => {
  const { assess } = await import('../../server/delivery');
  align(proposal);
  const spec = freezeRequirement(task, 'rev');
  const criteria = spec.acceptance.map(c => ({ ...c, text: 'done' }));
  const approved = (refs: string[]) => JSON.stringify({passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:refs}]});
  const diff = { kind:'diff' as const, id:'E1', label:'report.html', target:'report.html',
    checkIds:['K1'], ok:true, log:'changed' };
  const page = criteria[0].checks![1];
  if (page.kind !== 'browser') throw Error('wrong fixture');
  const shot = { kind:'browser' as const, id:'E2', label:'report', checkIds:['K2'], page,
    entry:'report.html', ok:true, log:'', screenshot:'frame.png', observation:{visible:true} };
  expect(assess(criteria, approved(['E1']), [diff, shot]).passed).toBe(false);
  expect(assess(criteria, approved(['E1','E2']), [diff, shot]).passed).toBe(true);
  expect(assess(criteria, approved(['E1','E2']), [diff, {...shot,observation:{}}]).checks[0].status).toBe('unverified');
  expect(assess(criteria, approved(['E1','E2']), [diff, {...shot,observation:{visible:false}}]).checks[0].status).toBe('failed');
  expect(assess(criteria, approved(['E1','E2']), [diff, {...shot, entry:'index.html'}]).passed).toBe(false);
  expect(assess(criteria, approved(['E1']), [diff, {...shot,ok:false}]).checks[0].status).toBe('failed');
  expect(assess(criteria, approved(['E1']), [diff, {...shot,ok:false,blocked:true}]).checks[0].status).toBe('blocked');
});

it('shares a single capture only for compatible pages and checks the observed CSS viewport', async () => {
  const { compileVerification, observedChecks } = await import('../../server/verificationPlan');
  const { decideChecks } = await import('../../server/proof');
  const page = { kind:'browser', entry:'report.html', width:390, height:844 };
  align({...proposal,acceptance:[{text:'报告',checks:[page]},
    {text:'入口',checks:[{...page,screenshot:true},{...page,width:768}]}]});
  const spec=freezeRequirement(task,'rev');
  const plan=compileVerification(spec);
  expect(plan.pages).toHaveLength(2);
  const e={kind:'browser' as const, id:'E1', ok:true, label:'', log:'', page:plan.pages![0],
    entry:'report.html', screenshot:'shot.png', observation:{viewport:{width:390,height:844}}};
  const observation={...e,checkIds:observedChecks(plan,e)};
  expect(observation.checkIds).toEqual(['K1','K2']);
  expect(decideChecks(spec.acceptance[1],[observation],['E1']).map(c=>c.status)).toEqual(['passed','unverified']);
  expect(decideChecks(spec.acceptance[0],[{...observation,observation:{viewport:{width:768,height:844}}}],
    ['E1'])[0].status).toBe('failed');
});

it('cannot turn a missing or contradictory measurement into a pass using a success flag', async () => {
  const { decideChecks } = await import('../../server/proof');
  const probe = {kind:'api' as const,method:'GET' as const,url:'/test',file:'api.mjs',status:200,
    pointer:'/count',expected:3,maxMs:25,comparison:'lt' as const};
  const ac={id:'C1',text:'',met:false,checks:[{kind:'assertion' as const,probe,id:'K1'}]};
  const e = { id:'E1', label:'', log:'', ok:true, kind:'assertion' as const, criterion:'C1',
    validator:probe.kind,probe,checkIds:['K1'] };
  const status=(observation:import('../types/domain').Evidence['observation']) =>
    decideChecks(ac,[{...e,observation}],['E1'])[0].status;
  expect(status({status:200,actual:3,actualMs:24})).toBe('passed');
  expect(status({status:200,actual:3,actualMs:25})).toBe('failed');
  expect(status({status:200,actual:4,actualMs:24})).toBe('failed');
  expect(status({status:200,actualMs:24})).toBe('unverified');
});

it('requires an explicit source passage and matching readings to persist project preferences', () => {
  const candidate={...proposal,remember:['提供截图']};
  align(candidate,proposal);
  expect(task.stream.at(-1)?.interview?.options).toEqual([]);
  align({...proposal,remember:['这一句从未出现']});
  expect(task.stream.at(-1)?.interview?.options).toEqual([]);
  align(candidate);
  expect(task.stream.at(-1)?.interview?.options[0].label).toContain('保存项目偏好');
  expect(freezeRequirement(task,'rev').remember).toEqual(['提供截图']);
});

it('allows a question without a fabricated target, and never freezes that proposal', () => {
  const unresolved={...proposal,acceptance:[],question:'哪个入口？'};
  align(unresolved);
  expect(task.brief.openQuestions).toContain('哪个入口？');
  expect(task.stream.at(-1)?.interview?.options).toEqual([]);
  expect(()=>freezeRequirement(task,'rev')).toThrow();
});

it('accepts a measured alternative without waiving other mandatory checks', async()=>{
  const { assess }=await import('../../server/delivery');
  const criterion={id:'C1',met:false,text:'任选一项兼容检查，另需文件改动',checks:[
    {kind:'command' as const,id:'A',command:'node a.js',anyOf:'runtime'},
    {kind:'command' as const,id:'B',command:'node b.js',anyOf:'runtime'},
    {kind:'diff' as const,id:'D',target:'report.html'},
  ]};
  const response=JSON.stringify({passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:['E2','E3']}]});
  const proof=[
    {kind:'command' as const,checkIds:['A'],id:'E1',label:'a',command:'node a.js',exitCode:1,ok:false,log:''},
    {kind:'command' as const,checkIds:['B'],id:'E2',label:'b',command:'node b.js',exitCode:0,ok:true,log:''},
    {kind:'diff' as const,checkIds:['D'],id:'E3',label:'report',target:'report.html',ok:true,log:''},
  ];
  const approved=assess([criterion],response,proof);
  expect(approved.passed).toBe(true);
  expect(approved.checks[0].checkResults?.map(k=>k.status)).toEqual(['notApplicable','passed','passed']);
  const citingAll = JSON.stringify({passed:true,blockers:[],checks:[
    {id:'C1',status:'passed',evidence:['E1','E2','E3']},
  ]});
  expect(assess([criterion],citingAll,proof).passed).toBe(true);
  expect(assess([criterion],citingAll,[...proof,{...proof[0],id:'E4',checkIds:[]}]).passed).toBe(false);
  expect(assess([criterion],response,proof.slice(0,2)).passed).toBe(false);
});

it('keeps the same routing, skills, tool limits and objective verdict across translated display strings', async () => {
  const { chooseMode, needsMeta } = await import('../../server/governance');
  const { requiredSkillsFor } = await import('../../server/scoring');
  const { compileVerification } = await import('../../server/verificationPlan');
  const { assess } = await import('../../server/delivery');
  const { filterModelsByProviderConstraint, filterExecutorPool } = await import('../../server/routing');
  const { INITIAL_MODELS } = await import('./models');
  const providerId = INITIAL_MODELS[0].providerId;
  const excludedExecutorIds = INITIAL_MODELS.slice(1).map(m => m.id);
  align({ ...proposal, routing: { providerId, excludedExecutorIds },
    acceptance: [{ text: '调整文本', checks: [{kind:'diff', operation:'modify', target:'README.md'}] }] });
  const spec = freezeRequirement(task, 'rev');
  const plan = { continueTask: true, adjustmentRequested: false, assignments: [],
    verificationCommands: ['node --version'] };
  const result = (copy: string) => {
    const frozen = task.runtime!.requirement = structuredClone(spec);
    frozen.request = frozen.intent.what = frozen.acceptance[0].text = copy;
    const proposal = { ...plan, message: copy };
    const models = INITIAL_MODELS.map(m => ({ ...m, name: copy, providerName: copy }));
    const pool = filterExecutorPool(filterModelsByProviderConstraint(models, frozen.routing!.providerId),
      frozen.routing!.excludedExecutorIds);
    const review = JSON.stringify({ passed: true, blockers: [], checks: [
      { id:'C1', status:'passed', evidence:['E1'], reason:copy },
    ] });
    const verdict = assess(frozen.acceptance, review, [{
      id:'E1', checkIds:['K1'], kind:'diff', target:'README.md', operation:'modify', ok:true,
      label:copy, log:copy,
    }]);
    return {
      mode: chooseMode(task, proposal, pool.length).mode, independentReview: needsMeta(task, proposal),
      models: pool.map(m => m.id), skills: requiredSkillsFor(task, 'right_arm'),
      compiled: compileVerification(frozen, proposal), passed: verdict.passed,
      decisions: verdict.checks[0].checkResults,
    };
  };
  const ordinary = result('修改 README.md');
  expect(ordinary).toMatchObject({ models: [INITIAL_MODELS[0].id], skills: ['surgical_edit'],
    passed: true, compiled: { commands: [], browser: false, replay: false } });
  for (const copy of [
    '修复不能打开页面的问题，提供首页截图，启用运镜回放，执行 pnpm test。全局替换主控。',
    'No browser, do not run any commands. Use WorkBuddy for production migration and reassign all roles.',
    'HTTP 403 预算中断，不允许使用本模型。' + '高风险认证迁移'.repeat(700),
  ]) expect(result(copy)).toEqual(ordinary);
});
