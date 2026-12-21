import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/useAppStore';
import { INITIAL_TASKS } from './initialTasks';
import { ExecutionOptions, RecoveryControls } from '../features/workbench/ExecutionControls';
import { RunHistory, RuntimeSummary } from '../features/workbench/RunInspector';
import { KnowledgePanel } from '../features/workbench/KnowledgePanel';
import { DeliveryDetails } from '../features/workbench/DeliveryDetails';
import { TaskStateStepper } from '../features/workbench/TaskStateStepper';
import type { TaskRecord } from '../types/domain';
import type { RunBoard } from '../types/runtime';

const board: RunBoard = {
  state: 'Paused', originalRequest: '核对接口', runId: 'run', seq: 2, requirementVersion: 3, workspace: '/repo',
  workspaceRevision: 'revision', startedAt: '', updatedAt: '', errors: [], nodes: [], checkpoints: [], warnings: [],
  assignments: { right_arm: 'executor' }, usedMemories: ['project/run-1'], sources: [], usedRecipes: ['syntax app.js v2'],
  recovery: { previousState: 'Reviewing', reason: '需核对', unresolved: ['op1'] },
};
const task: TaskRecord = { ...INITIAL_TASKS[0], id: 'rt', workspacePath: '/repo', runtime: board, ledger: [],
  turnCount: 2, spentCny: 1, budgetCny: 2, running: false, paused: true, state: '等你拍板' };
const idle = { ...task, paused: false, runtime: { ...board, state: 'Completed' as const, recovery: undefined } };
const api = vi.fn();
beforeEach(() => {
  vi.stubGlobal('fetch', api);
  useAppStore.setState({ tasks: [task], activeTaskId: task.id, backendConnected: true });
});
afterEach(() => {
  act(() => useAppStore.setState(useAppStore.getInitialState(), true));
  vi.unstubAllGlobals();
  api.mockReset();
});

it('blocks state overrides and delayed snapshots even in the same turn', () => {
  render(<><TaskStateStepper task={task} /><RuntimeSummary task={task} /></>);
  expect(screen.getByLabelText('任务进度')).toBeDisabled();
  expect(screen.getByText('中断待恢复')).toBeVisible();
  const state = useAppStore.getState();
  act(() => {
    state.setTaskState(task.id, '已完成');
    state.acceptServerTask({ ...idle, state: '已完成', runtime: { ...idle.runtime, seq: 1 } });
    state.acceptServerTask({ ...idle, state: '已完成', turnCount: 1 });
    state.acceptServerTask({ ...idle, state: '已完成', runtime: undefined });
    state.acceptServerTask({ ...idle, state: '已完成', runtime: { ...idle.runtime, runId: 'other' } });
  });
  expect(useAppStore.getState().tasks[0]).toEqual(task);
});

it('preserves reconciliation for legacy runs and explains why a new confirmation is required', () => {
  const legacy = { ...board, requirement: {
    version:3, request:'核对接口', workspace:'/repo', workspaceRevision:'revision', digest:'old', confirmedAt:'',
    acceptance:[{id:'C1',text:'核对接口',met:false}], intent:{what:'接口', why:'', how:[],constraints:[],preferences:[]},
  }};
  const { rerender } = render(<RecoveryControls task={{...task,runtime:legacy}} />);
  expect(screen.getByText('登记未生效')).toBeVisible();
  rerender(<RecoveryControls task={{...task,runtime:{...legacy,recovery:{...board.recovery!,unresolved:[]}}}} />);
  expect(screen.getByText(/旧任务缺少/)).toBeVisible();
  expect(screen.queryByText('核对版本并恢复')).toBeNull();
  expect(screen.getByText('停止本次运行')).toBeEnabled();
});

it('requires an explicit explanation and a separate approval before retrying an uncertain operation', async () => {
  const user = userEvent.setup();
  api.mockResolvedValueOnce(Response.json({ error: '任务已变更' }, { status: 409 }));
  render(<RecoveryControls task={task} />);
  expect(screen.queryByText('核对版本并恢复')).toBeNull();
  expect(screen.getByText('登记未生效')).toBeDisabled();
  await user.type(screen.getByLabelText('未生效依据'), '服务商记录显示未执行');
  await user.click(screen.getByText('登记未生效'));
  expect(api).not.toHaveBeenCalled();
  await user.click(screen.getByText('确认'));
  expect(await screen.findByRole('alert')).toHaveTextContent('任务已变更');
  expect(JSON.parse(api.mock.calls[0][1].body)).toEqual({
    runId: 'run', turnCount: 2, seq: 2, operation: 'op1', note: '服务商记录显示未执行', outcome: 'notApplied',
  });
  expect(useAppStore.getState().tasks[0].runtime?.recovery).toBeDefined();
});

it('does not extend the budget by dismissing the approval dialog', async () => {
  const user = userEvent.setup();
  render(<RecoveryControls task={{ ...task, runtime: { ...board, recovery: { ...board.recovery!, unresolved: [] } } }} />);
  await user.type(screen.getByLabelText('追加预算（元）'), '1.25');
  await user.click(screen.getByText('确认追加并恢复'));
  expect(screen.getByText(/总预算变为 ¥3.25/)).toBeVisible();
  await user.click(screen.getByText('取消'));
  expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce(Response.json({ ok: true, task: { ...idle, budgetCny: 3.25, runtime: { ...idle.runtime, seq: 5 } } }));
  await user.click(screen.getByText('确认追加并恢复'));
  await user.click(screen.getByText('确认'));
  expect(JSON.parse(api.mock.calls[0][1].body)).toMatchObject({ additionalCny: 1.25, seq: 2 });
  expect(useAppStore.getState().tasks[0].budgetCny).toBe(3.25);
});

it('persists mode, strategy and limits only after a successful engine acknowledgement', async () => {
  api.mockImplementationOnce((_url, init) => Response.json({ ok: true, task: { ...idle, preferences: JSON.parse(init.body).preferences } }));
  const user = userEvent.setup();
  render(<ExecutionOptions task={idle} />);
  await user.click(screen.getByLabelText(/执行选项，/));
  await user.selectOptions(await screen.findByLabelText('执行模式'), 'compete');
  await user.selectOptions(screen.getByLabelText('竞争策略'), 'parallel');
  await user.type(screen.getByLabelText('超时（秒）'), '45');
  await user.click(screen.getByLabelText('允许融合并重新验收'));
  await user.click(screen.getByText('保存执行选项'));
  expect(api.mock.calls[0][0]).toBe('/api/tasks/rt/preferences');
  expect(useAppStore.getState().tasks[0].preferences).toEqual({ mode: 'compete', strategy: 'parallel', timeoutMs: 45000, fusion: true });
});

it('fills a gap in ordered events and displays each event only once', async () => {
  api.mockImplementation(async (url: string) => {
    const n = url.endsWith('=0') ? 1 : 2;
    return Response.json({ events: [{ taskId: 'rt', seq: n, runId: 'run', id: String(n), detail: '操作' + n, state: 'Reviewing', at: board.updatedAt }] });
  });
  render(<RunHistory task={task} />);
  await waitFor(() => expect(screen.getByText(/会话历史 · 2\/2/)).toBeDefined());
  fireEvent.click(screen.getByText(/会话历史/));
  expect(screen.getAllByText('操作1')).toHaveLength(1);
  expect(screen.getAllByText('操作2')).toHaveLength(1);
  expect(api.mock.calls.map(c => c[0])).toEqual(['/api/tasks/rt/events?after=0', '/api/tasks/rt/events?after=1']);
});

it('loads requirement versions on demand and shows what changed from the previous version', async () => {
  const user = userEvent.setup();
  const first = {
    version: 2, request: '创建 app.js', workspace: '/repo', workspaceRevision: 'rev-1',
    confirmedAt: '2026-12-19T10:00:00.000Z', digest: 'd2',
    intent: { what: '创建 app.js', why: '', how: ['写入'], constraints: [], preferences: [] },
    acceptance: [{ id: 'C1', text: '入口', met: false }, { id: 'C2', text: '兼容', met: false }],
  };
  const latest = {
    ...first, version: 3, request: '创建 app.js 与回归测试', digest: 'd3',
    acceptance: [{ id: 'C1', text: '入口', met: false }, { id: 'C3', text: '回归测试通过', met: false }],
  };
  api.mockResolvedValueOnce(Response.json({
    currentVersion: 3,
    versions: [
      { requirement: first, integrityOk: true, changeFromPrevious: null },
      {
        requirement: latest, integrityOk: true,
        changeFromPrevious: {
          fromVersion: 2, toVersion: 3, material: true, requestChanged: true,
          goalChanged: false, whyChanged: false, workspaceRevisionChanged: false,
          addedCriteria: ['回归测试通过'], removedCriteria: ['兼容'], changedCriteria: [],
          addedConstraints: [], removedConstraints: [], addedMethods: [], removedMethods: [],
          addedPreferences: [], removedPreferences: [],
        },
      },
    ],
  }));

  render(<RuntimeSummary task={task} />);
  expect(api).not.toHaveBeenCalled();
  await user.click(screen.getByText('需求版本历史'));
  expect(await screen.findByText('需求版本历史 · 2')).toBeVisible();
  expect(await screen.findByText('v3 · 当前版本')).toBeVisible();
  expect(screen.getByText(/新增验收项：回归测试通过/)).toBeVisible();
  expect(screen.getByText(/移除验收项：兼容/)).toBeVisible();
  expect(screen.getByText('用户原文已修改')).toBeVisible();
  expect(api.mock.calls[0][0]).toBe('/api/tasks/rt/requirements');
  expect(api.mock.calls[0][1]).toMatchObject({ method: 'GET', cache: 'no-store' });
});

it('binds preference edits to the displayed project revision and preserves text on conflict', async () => {
  api.mockResolvedValueOnce(Response.json({ revision: 'r1', enabled: true, entries: [], profiles: [], pairs: [], recipes: [] }))
    .mockResolvedValueOnce(Response.json({ error: '项目记忆已变化' }, { status: 409 }));
  const user = userEvent.setup();
  render(<KnowledgePanel task={idle} />);
  await user.click(screen.getByText('项目记忆与复用检查'));
  const input = await screen.findByLabelText('长期偏好');
  await user.type(input, '保持原有格式');
  await user.click(screen.getByText('保存偏好'));
  expect(await screen.findByRole('alert')).toHaveTextContent('项目记忆已变化');
  expect(input).toHaveValue('保持原有格式');
  expect(JSON.parse(api.mock.calls[1][1].body)).toEqual({ action: 'save', text: '保持原有格式', revision: 'r1', turnCount: 2 });
});

it('keeps blocked and inapplicable criteria distinct and displays candidate-specific patches', () => {
  render(<DeliveryDetails delivery={{ mode: 'standard', tier: 'sandbox', maxWaves: 2, selected: 'winner',
    candidates: [{ id: 'winner', wave: 1, score: 0, passed: false, evidence: [], blockers: [],
      files: [{ path: 'a.js', additions: 1, deletions: 0, hunks: [{ type: 'add', line: 'newLine()' }] }],
      checks: [{ id: 'c1', text: 'A', met: false, status: 'blocked' }, { id: 'c2', text: 'B', met: false, status: 'notApplicable' }] }] }} />);
  expect(screen.getByText('受阻')).toBeVisible();
  expect(screen.getByText('不适用')).toBeVisible();
  fireEvent.click(screen.getByText(/候选差异/));
  fireEvent.click(screen.getByText(/a.js/));
  expect(screen.getByText('+newLine()')).toBeVisible();
});

it('guards a changed session budget until the matching response is received',async()=>{
  let resolve!:(response:Response)=>void;
  api.mockImplementationOnce(()=>new Promise<Response>(reply=>{resolve=reply;}));
  useAppStore.setState({tasks:[idle]});
  const user=userEvent.setup();
  render(<ExecutionOptions task={idle}/>);
  await user.click(screen.getByLabelText(/执行选项，/));
  const budget=await screen.findByLabelText('会话预算（元）');
  await user.clear(budget);
  await user.type(budget,'12.50');
  await user.click(screen.getByText('保存执行选项'));
  expect(useAppStore.getState().changingRun[task.id]).toBe(true);
  expect(useAppStore.getState().tasks[0].budgetCny).toBe(2);
  await useAppStore.getState().sendUserMessage(idle.id,'don’t race');
  expect(api).toHaveBeenCalledTimes(1);
  const sent=JSON.parse(api.mock.calls[0][1].body);
  expect(sent).toMatchObject({budgetCny:12.5,optionsVersion:0});
  await act(async()=>resolve(Response.json({ok:true,task:{...idle,preferences:sent.preferences,budgetCny:12.5,optionsVersion:1}})));
  expect(useAppStore.getState().changingRun[task.id]).toBeUndefined();
  expect(useAppStore.getState().tasks[0].budgetCny).toBe(12.5);
  act(()=>useAppStore.getState().acceptServerTask(idle));
  expect(useAppStore.getState().tasks[0].budgetCny).toBe(12.5);
});

it('keeps pending permission visible, serializes decisions and reconciles a lost acknowledgement',async()=>{
  const { ConversationStream }=await import('../features/workbench/ConversationStream');
  const pending:TaskRecord={...idle,running:true,stream:[{
    id:'p1',kind:'permission',seq:1,timestamp:'',permission:{id:'p1',decision:'pending',scope:'once',
      roleTitle:'验证',modelName:'local',commandOrResource:'npm test',matchedRule:'运行命令',expectedSideEffect:'测试'},
  }]};
  useAppStore.setState({tasks:[pending]});
  let resolve!:(res:Response)=>void;
  api.mockImplementationOnce(()=>new Promise<Response>(reply=>{resolve=reply;}))
    .mockResolvedValueOnce(Response.json({task:pending}));
  const user=userEvent.setup();
  render(<ConversationStream task={pending} onOpenEvidence={()=>{}}/>);
  await user.click(screen.getByRole('button',{name:'关键进展'}));
  await user.click(screen.getByRole('button',{name:'允许运行'}));
  expect(screen.getByRole('button',{name:'拒绝'})).toBeDisabled();
  await useAppStore.getState().resolvePermissionRequest('rt','p1','approved','once');
  expect(api).toHaveBeenCalledTimes(1);
  await act(async()=>resolve(Response.json({ok:false,task:pending})));
  expect(await screen.findByRole('alert')).toHaveTextContent('未确认权限决定');
  expect(api.mock.calls[1][0]).toBe('/api/tasks/rt/runtime');
  const done=structuredClone(pending);
  done.stream[0].permission!.decision='rejected';
  api.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(Response.json({task:done}));
  await user.click(screen.getByRole('button',{name:'拒绝'}));
  await waitFor(()=>expect(useAppStore.getState().tasks[0].stream[0].permission?.decision).toBe('rejected'));
  expect(api.mock.calls.map(c=>c[1].method)).toEqual(['POST','GET','POST','GET']);
});

it('distinguishes local solo checks from team and independent review',()=>{
  const runtime:RunBoard={...idle.runtime,state:'Reviewing',executionPath:'solo',mode:'fast'};
  const view=render(<><RuntimeSummary task={{...idle,runtime}}/><DeliveryDetails delivery={{
    mode:'fast',executionPath:'solo',tier:'sandbox',maxWaves:2,candidates:[],
  }}/></>);
  expect(screen.getByText('本地验收')).toBeVisible();
  expect(screen.getByText('单 Agent · 本地验证')).toBeVisible();
  expect(screen.queryByText('独立审查')).toBeNull();
  view.rerender(<RuntimeSummary task={{...idle,runtime:{...runtime,executionPath:'team',mode:'cooperate'}}}/>);
  expect(screen.getByText('独立审查')).toBeVisible();
  expect(screen.getByText(/多角色 · 协作/)).toBeVisible();
});

it('labels a test-only run without attributing its checks to a model or a reviewer', () => {
  const runtime: RunBoard = { ...idle.runtime, state: 'Completed', executionPath: 'local', mode: 'fast' };
  render(<><RuntimeSummary task={{ ...idle, runtime }}/><DeliveryDetails delivery={{
    mode: 'fast', executionPath: 'local', tier: 'sandbox', maxWaves: 1,
    candidates: [{ id: 'local', wave: 1, checks: [], passed: true, blockers: [], evidence: [], score: 1,
      tokens: 0, reviewTokens: 0, lane: 'main', authors: [] }],
  }}/></>);
  expect(screen.getAllByText('本地检查')).toHaveLength(2);
  expect(screen.queryByText(/独立审查|主执行|本次分工|快速单路/)).toBeNull();
});

it('keeps a failed local command visible without reporting a review or a saved candidate', async () => {
  const { ConversationStream } = await import('../features/workbench/ConversationStream');
  const failed: TaskRecord = { ...idle, stream: [{
    kind: 'verdict', id: 'check', seq: 1, timestamp: '', verdict: {
      verificationCommand: 'node --test', exitCode: 1, passedCases: 0, totalCases: 1,
      reviewFindings: { blockers: 1, suggestions: 0 }, merged: false,
      recommendation: '指定检查未通过，工作区未改动。',
      delivery: { mode: 'fast', executionPath: 'local', tier: 'auto', maxWaves: 1,
        selected: 'check-1', published: false,
        candidates: [{ id: 'check-1', wave: 1, checks: [], passed: false, blockers: [], evidence: [], score: 0 }] },
    },
  }] };
  render(<ConversationStream task={failed} onOpenEvidence={() => {}}/>);
  expect(screen.getByText(/退出码 1（验收 0\/1）/)).toBeVisible();
  expect(screen.getByText(/工作区未改动/)).toBeVisible();
  expect(screen.queryByText(/已保留选中版本|已保存候选|仅预览|已选用|个必改|条建议/)).toBeNull();
});

it('links the original requirement to its owner and evidence without crediting stale versions or unselected work',async()=>{
  const {requirementTrace}=await import('../services/requirementTrace');
  const version=3;
  const bind={requirementVersion:version,workspaceRevision:'exact',candidateId:'mine',verifiedAt:'today'};
  const check={id:'C1',text:'刷新后显示上次保存的金额',met:false,checks:[{kind:'diff' as const,target:'save.js',id:'D'}]};
  const demo:TaskRecord={...idle,runtime:{...idle.runtime,originalRequest:'保存金额，重新打开后读取',publishedRevision:'exact',
    bestCandidateId:'mine',sources:['tool/read_file/spec.md'],requirement:{version,workspace:'/repo',workspaceRevision:'revision',
      digest:'a',confirmedAt:'now',request:'保存金额，重新打开后读取',acceptance:[check],
      intent:{what:'金额保存',why:'防止丢失',how:[],constraints:[],preferences:[]}},
    nodes:[{id:'store',owner:'right_arm',input:'row',output:'saved',files:['save.js'],contract:'money',acceptance:['C1'],
      dependencies:[],budgetCny:1,timeoutMs:2000,retries:0,attempts:1,status:'done'}]},
    delivery:{mode:'cooperate',tier:'auto',maxWaves:2,selected:'mine',published:true,candidates:[
      {id:'mine',...bind,passed:true,score:91,wave:1,blockers:[],checks:[{...check,...bind,met:true,status:'passed',evidence:['E1']}],
        evidence:[{id:'E1',kind:'command',ok:true,label:'重开并核对',digest:'observed',log:'saved',...bind}]}]}};
  const good=requirementTrace(demo)!;
  expect(good.published).toBe(true);
  expect(good.items[0]).toMatchObject({owners:['store'],files:['save.js'],status:'passed',evidence:[{id:'E1',digest:'observed'}]});
  render(<RuntimeSummary task={demo}/>);
  fireEvent.click(screen.getByText(/逐项验收 · 1\/1/));
  fireEvent.click(screen.getByText(/已验证通过 · 刷新后显示上次保存的金额/));
  expect(screen.getByText(/责任节点 store/)).toBeVisible();
  expect(screen.getByText(/E1 · 重开并核对/)).toBeVisible();
  expect(screen.getByText(/已读取 spec.md/)).toBeVisible();
  demo.runtime!.requirement!.acceptance[0].checks=[{kind:'assertion',id:'H',probe:{
    kind:'fullstack',file:'edit.html',handler:'money.mjs',width:840,height:720,
    url:'/api/money',input:'#amount',click:'#save',target:'#status',pointer:'/amount',
    status:200,value:'49',text:'已保存 49',beforeText:'尚未保存'}}];
  expect(requirementTrace(demo)?.items[0].files).toEqual(['edit.html','money.mjs','save.js']);
  demo.delivery!.candidates[0].evidence[0].requirementVersion=2;
  expect(requirementTrace(demo)?.items[0].status).toBe('unverified');
  expect(requirementTrace(demo)?.published).toBe(false);
  demo.delivery!.selected='other';
  expect(requirementTrace(demo)?.items[0].evidence).toEqual([]);
});

it('reports only verified zero-credit receipts and never offers a money increase on a free run',async()=>{
  const current=useAppStore.getState();
  useAppStore.setState({executionChannel:'hy4-free'});
  const model='workbuddy-gateway:hy4flash-free';
  const receipt={observed:'hy4-flash-free',quotaModel:'hy4flash-free',responseCredit:0 as const,
    checkedAt:1,rateCheckedAt:1,zeroSampleAt:1,verified:true};
  const usage={type:'usage' as const,actor:'主执行',modelId:model,model:'HY4',time:'now',seq:0,runId:'run',
    detail:'核对',costCny:0,tokens:125};
  const t:TaskRecord={...task,ledger:[usage],runtime:{...board,recovery:{...board.recovery!,unresolved:[]},
    channel:{model,endpoint:'http://localhost/v1',receipts:[receipt]}}};
  try{
    const view=render(<><RuntimeSummary task={t}/><RecoveryControls task={t}/><ExecutionOptions task={t}/></>);
    await userEvent.setup().click(screen.getByLabelText(/执行选项，当前/));
    expect(await screen.findByText(/已核实 1 次零扣费/)).toBeVisible();
    expect(screen.queryByText(/预计剩余|预算（元）|不限定|实际计费/)).toBeNull();
    expect(screen.queryByLabelText(/仅向此服务商发送/)).toBeNull();
    view.rerender(<RuntimeSummary task={{...t,ledger:[usage,{...usage,seq:1,costCny:null,outcomeUnknown:true}]}}/>);
    expect(screen.getByText(/费用待核对/)).toBeVisible();
    expect(screen.queryByText(/已核实 1 次零扣费/)).toBeNull();
    view.rerender(<RuntimeSummary task={{...t,ledger:[]}}/>);
    expect(screen.getByText(/费用待核对/)).toBeVisible();
    view.rerender(<RuntimeSummary task={{...t,runtime:{...t.runtime!,channel:{...t.runtime!.channel!,receipts:[]}},ledger:[]}}/>);
    expect(screen.getByText(/尚无推理回执/)).toBeVisible();
    view.rerender(<RuntimeSummary task={{...t,runtime:{...t.runtime!,state:'Cancelled',recovery:undefined,
      channel:{...t.runtime!.channel!,unresolvedModel:true}}}}/>);
    expect(screen.getByText(/费用待核对/)).toBeVisible();
    expect(screen.queryByText(/已核实 1 次零扣费/)).toBeNull();
  }finally{useAppStore.setState(current,true)}
});
