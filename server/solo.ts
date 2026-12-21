import { canOverlap } from './budget';
import {
  checkRequest,
  defaultProjectCheck,
  isolatedRunner,
  projectCheck,
  testCommand,
} from './projectChecks';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AcceptanceCheck, Evidence, TaskRecord } from '../src/types/domain';
import type { MemoryEntry } from '../src/types/learning';
import type { FrozenRequirement } from '../src/types/runtime';
import type { VerificationCheck } from '../src/types/verification';
import type { AgentRuntime } from './agentRuntime';
import type { TaskRun } from './taskRun';
import { assertProjectRevision, fitsLocalEdit } from './context';
import { terminalWindow } from './textWindow';
import { namesPath, unitFiles, type WorkspaceAction } from './workspaceAction';
import type { WorkspaceInventory } from './workspace';
import { safePath, Snapshots } from './snapshots';
import { availableChecks, isolatedCheck } from './agentChecks';
import type { ToolExecutionContext } from './tools';
import { boundSubstitution, literalChange, substituteOnce, updatedJson } from './soloProof';
import { citesField, fieldDocument, parseFieldEdit } from './jsonField';
import { findJointEdit } from './jointEdit';
import { computeReference, prepareReference, verifyInferredValues, type ReferenceDraft } from './exampleReview';
import { functionNames, immutableArgument, planUnitExamples, productConstraints, recheckReturns, resultConflict } from './unitContract';
import type { ModelPair } from './deliveryEngine';
import { executableModule, documentedCases, exampleFile, exampleCommand, runModuleCases, resultKind, type ExampleBaseline, type ModuleCase } from './moduleChecks';
import {
  projectRules,
  substitutionInstruction,
  isGuide,
  isProjectRule,
  requestsGuideModules,
  onlyTestPaths,
  forbidsEdits,
  type LocalInput,
  asksForTests,
  preserveTests,
  forbidsExecution,
  negativeIntent,
  routingRequest,
  readLocalInput,
  documentPath,
  substantialGuide,
  asksForReference,
  testPath,
  mentionedPaths,
  pairedTests,
} from './localInputs';
import { digest } from './runStore';
import { blockingFailures, decideChecks, supportsCheck } from './proof';
import { nowTimeStr } from './routing';

const complex =
  /全局|整个项目|重构|架构|迁移|跨模块|多文件|并行|协作|竞争|审查|审计|部署|发布|数据库|鉴权|支付|密码|密钥|安全策略|联网|浏览器|截图|安装|提交|推送|删除|移除|记住|永久|模型|主控|工作区外|深度思考|深度推理|仔细推理|\b(?:reasoning|think|migrate|auth|database|deploy|refactor|review|publish|install|delete|commit|push|security|agent|provider)\b/i;
const action =
  /改一下|改下|修改|改成|改为|替换为|调整|修复|修好|修一下|解决|补齐|实现|新建|创建|添加|新增|更新|\b(?:fix|repair|implement|update|change|edit|create|add)\b/i;
const briefEdit =
  /^(?:请|请帮我|帮我)?(?:按(?:照)?|根据|参考|照着|依据)\s*(?:(?:项目|本地)(?:的)?(?:文件|文档|规则)|@?[\p{L}\d_./-]+\.(?:mdx?|txt|rst))\s*改(?!动|了|过|哪|什么|啥|前|后|的|完|没|不|吗|之前|是否)\s*[\p{L}\d_./-]/iu;
// Only an isolated test-preservation clause can be removed for intent
// detection. Keep the full request in the frozen checks and the model input.
const keepExistingTests =
  /(?:^|[，,。；;])\s*(?:请)?(?:不要|别|不许|禁止)(?:修改|更改|改动|改|动)(?:现有|已有|原有)?(?:测试|用例)(?:文件|代码|用例)?\s*(?=[，,。；;.]|$)/gu;

// No model may choose its own writable scope or command. When either cannot
// be derived locally, leave the full discovery and alignment workflow intact.
export function allowsAutomaticEdit(request: string) {
  const intent = request.replace(keepExistingTests, ' ').trim();
  return (
    (action.test(intent) || briefEdit.test(intent)) &&
    !routingRequest.test(request) &&
    !complex.test(request) &&
    !negativeIntent.test(intent)
  );
}

interface Diagnosis {
  source: string;
  command?: string;
  failedTest: string;
  log: string;
  durationMs: number;
}
interface Scope {
  diagnosis?: Diagnosis;
  examples?: ModuleCase[];
  inferred?: boolean;
  reference?: ReferenceDraft;
  baseline?: ExampleBaseline;
  inputs: LocalInput[];
  targets: string[];
  checks: VerificationCheck[];
  reason: string;
}

function diagnosticContext(runtime:AgentRuntime,run:TaskRun,roleTitle:string): ToolExecutionContext {
  const task=run.task;
  const board=task.runtime!;
  return {
    workspacePath: board.workspace,
    mode: task.mode,
    roleTitle,
    modelName: '本地引擎',
    activeTier: board.tier!,
    rules: run.rules ?? [],
    taskApprovedResources: new Set(),
    vault: runtime.vault,
    signal: run.controller.signal,
    touchedFiles: new Set(),
    isolatedCommand: runtime.isolatedCommand,
    requestPermission: async () => false,
  };
}

// Wait for both read-only operations to settle, even on cancellation. A
// sibling must not continue running after the task has stopped.
async function paired<A,B>(first: Promise<A>,second:Promise<B>):Promise<[A,B]> {
  const [a,b]=await Promise.allSettled([first,second]);
  if(a.status==='rejected')throw a.reason;
  if(b.status==='rejected')throw b.reason;
  return [a.value,b.value];
}

// A scope may use document examples as-is. Model-derived examples for an
// existing function also need a control against the exact original bytes.
// Inspect only after resolving access and project rules, with no new grants.
async function checkOriginalInterface(runtime:AgentRuntime,run:TaskRun,head:ModelPair,request:string,scope:Scope) {
  const {task}=run;
  const board=task.runtime!;
  const command=scope.checks.find(c=>c.kind==='command');
  const rows=scope.examples;
  if(!command||!scope.inferred||!rows)return true;
  const creating=scope.checks.some(c=>c.kind==='diff'&&c.operation==='create');
  const ctx=diagnosticContext(runtime,run,'原始接口核对');
  if(!availableChecks([command.command],ctx).length)return true;
  const observe=async (cases:ModuleCase[])=>{
    const name=exampleCommand(cases);
    if(!availableChecks([name],ctx).length || fs.existsSync(path.join(board.workspace,exampleFile(cases))))return;
    await run.checkpoint();
    const pool=new Snapshots(board.workspace,board.workspaceRevision);
    try {
      const result=await runModuleCases(cases,pool,undefined,ctx,'baseline');
      await run.checkpoint();
      assertProjectRevision(task);
      return result.baseline;
    } finally {
      pool.close();
    }
  };
  const [previous,computed]=await paired(
    creating?Promise.resolve(undefined):observe(rows),
    scope.reference?computeReference(rows,scope.reference,ctx):Promise.resolve(undefined),
  );
  assertProjectRevision(task);
  const typeConflict = previous && resultConflict(rows, previous);
  let reviewed: ModuleCase[] | undefined;
  if (typeConflict) {
    reviewed = await recheckReturns(runtime,run,head,request,scope.inputs,rows,previous);
    if (reviewed && resultConflict(reviewed, previous)) {
      // A confirmed API change says which type to return, not which values.
      // Any disagreements between the two readings still need an independent vote.
      const typed = reviewed;
      reviewed = await verifyInferredValues(runtime, run, head, request, scope.inputs, rows, ctx, typed, computed);
      if (reviewed?.some((r,i) => resultKind(r.equals) !== resultKind(typed[i].equals))) return false;
    }
  } else {
    reviewed = await verifyInferredValues(runtime,run,head,request,scope.inputs,rows,ctx,undefined,computed);
  }
  if (!reviewed || (previous && !typeConflict && resultConflict(reviewed,previous))) return false;
  const name = exampleCommand(reviewed);
  if (!availableChecks([name],ctx).length || fs.existsSync(path.join(board.workspace,exampleFile(reviewed)))) return false;
  const baseline = previous && previous.command !== name ? await observe(reviewed) : previous;
  if (previous && (!baseline || digest(baseline.kinds)!==digest(previous.kinds))) return false;
  command.command=name;
  scope.examples=reviewed;
  scope.baseline=baseline;
  return true;
}

// An explicit failing suite can locate a single broken unit without a planning
// model. Never infer a path from free-form stderr, a missing dependency or a
// mixed failure. Test output is evidence only and never becomes a command.
async function diagnoseUnit(
  runtime: AgentRuntime,
  run: TaskRun,
  inventory: string[],
  sources: string[],
): Promise<Diagnosis | undefined> {
  const task = run.task;
  const board = task.runtime!;
  const command = 'node --test';
  const ctx = diagnosticContext(runtime, run, '故障复现');
  if (!availableChecks([command], ctx).length) return;
  await run.checkpoint();
  const pool = new Snapshots(board.workspace, board.workspaceRevision);
  try {
    const sample = pool.fork();
    const result = await isolatedCheck(command, sample, ctx);
    await run.checkpoint();
    assertProjectRevision(task);
    if (result.commandResult?.exitCode !== 1) return;
    const log = runtime.vault.redact(result.commandResult.lines.join('\n')).replaceAll('\\', '/');
    if (!/^# fail 1\s*$/m.test(log) || !/\bERR_ASSERTION\b/.test(log)) return;
    const match = /^\s*location: ['"](.+?):\d+:\d+['"]\s*$/m.exec(log);
    if (!match) return;
    const prefixes = [sample, fs.realpathSync(sample), ...(runtime.isolatedCommand ? ['/app'] : [])].map(
      (p) => p.replaceAll('\\', '/') + '/',
    );
    const prefix = prefixes.find((p) => match[1].startsWith(p));
    // Local isolated commands rewrite the exact sandbox root to "./".
    // Strip only that prefix and still require an exact inventory match.
    const failedTest = prefix ? match[1].slice(prefix.length) : match[1].replace(/^\.\//,'');
    if (!inventory.includes(failedTest) || !testPath.test(failedTest)) return;
    const matches = sources.filter((source) => pairedTests(source).includes(failedTest));
    if (matches.length !== 1) return;
    const safeLog = prefix ? log.replaceAll(prefix, '') : log;
    return { source: matches[0], failedTest, log: terminalWindow(safeLog.split('\n')).join('\n'), durationMs: result.durationMs };
  } finally {
    pool.close();
  }
}

// Exact scalar edits are independently checkable, including that every
// unrelated field remains unchanged. No project script or package is needed.
async function jsonScope(runtime: AgentRuntime, run: TaskRun, request: string): Promise<Scope | undefined> {
  const input=parseFieldEdit(request);
  if(input)return checkJsonField(runtime,run,request,input.file,input.field,input.after,undefined,input.before);
}

async function checkJsonField(runtime:AgentRuntime,run:TaskRun,request:string,file:string,field:string,literal:string,evidence?:string,before?:string):Promise<Scope|undefined>{
  if(!/^[a-zA-Z_][\w-]*(?:\.[a-zA-Z_][\w-]*)*$/.test(field))return;
  if (
    !/^(?:[\p{L}\p{N}\p{M}_-]+\/)*[\p{L}\p{N}\p{M}_-]+\.json$/u.test(file) ||
    /package|lock|auth|key|secret|password|token|credential|\.env|__proto__|constructor|prototype/i.test(
      request,
    )
  )
    return;
  const input = await readLocalInput(runtime, run, file);
  if (!input) return;
  const text = fs.readFileSync(path.join(run.task.workspacePath!, file), 'utf8');
  if (
    runtime.vault.redact(text) !== text ||
    /"(?:password|token|secret|api[_-]?key|credentials?)"\s*:/i.test(text)
  )
    return;
  try {
    const {value:expected} = fieldDocument(literal);
    const {value:original,keys} = fieldDocument(text);
    if (evidence !== undefined && !citesField(request,evidence,file,field,literal,keys)) return;
    if (expected!==null&&typeof expected==='object'||typeof expected==='number'&&!Number.isFinite(expected))return;
    const probe = { kind: 'data' as const, file, pointer: '/' + field.replaceAll('.', '/'), expected };
    if(field.includes('.')&&keys.has(field))return;
    if(before!==undefined&&digest(updatedJson(text,{...probe,expected:fieldDocument(before).value}))!==digest(original)){
      const board=run.task.runtime!;
      board.warnings.push('用户指定的原值与工作区不同，未修改 '+file+' 中的 '+field);
      runtime.db.runs.put(board.runId,'unitPermissionConflict',true);
      return;
    }
    if (digest(updatedJson(text, probe)) === digest(original)) return;
    return {
      inputs: [input],
      targets: [file],
      reason: '已定位指定的 JSON 字段，核对目标值并保护其他字段。',
      checks: [
        { kind: 'diff', id: 'K1', target: file, operation: 'modify' },
        { kind: 'assertion', id: 'K2', probe },
      ],
    };
  } catch {
    return;
  }
}

async function checkSubstitution(runtime:AgentRuntime,run:TaskRun,literal:NonNullable<ReturnType<typeof literalChange>>):Promise<Scope|undefined>{
  const cwd=run.task.runtime!.workspace;
  const { file, before, after } = literal;
  const input = await readLocalInput(runtime, run, file);
  if (!input) return;
  const original = fs.readFileSync(path.join(cwd, file), 'utf8');
  if (runtime.vault.redact(original) !== original || !substituteOnce(original, before, after)) return;
  return {
    inputs: [input],
    targets: [file],
    reason: '已定位唯一文本片段，替换后逐字核对整个文件。',
    checks: [{ id: 'K1', kind: 'diff', target: file, operation: 'modify' }],
  };
}

function selectGuide(docs: string[], request: string) {
  if (docs.length <= 1) return docs;
  const keywords = request.replace(/按|本地|文档|说明|规则|修改|改一下|修复|项目|需要|一下/g, ' ');
  const hits = docs.filter((file) => {
    const title = path.posix.parse(file).name.toLowerCase();
    for (const token of keywords.toLowerCase().match(/[\u4e00-\u9fff]{2,}|[a-z]{3,}/g) ?? []) {
      if (/^[a-z]/.test(token)) {
        if (title.includes(token)) return true;
        continue;
      }
      for (let i = 1; i < token.length; i++) if (title.includes(token.slice(i - 1, i + 1))) return true;
    }
    return false;
  });
  return hits.length === 1 ? hits : [];
}

export function independentRequest(request: string) {
  return (
    checkRequest(request) ||
    (!/继续|接着|之前|前面|上次|上轮|刚才|同上|前文|原先|除此|另外|其余|那个|它的|这个|再改|照旧|沿用|同样|续做|\b(?:same|previous|continue|again|earlier|above|instead)\b/i.test(
      request,
    ) &&
      (mentionedPaths(request).length > 0 || asksForReference.test(request)))
  );
}

export async function findSoloScope(
  runtime: AgentRuntime,
  run: TaskRun,
  request: string,
  index: WorkspaceInventory,
  head:ModelPair,
  choice?:WorkspaceAction,
): Promise<Scope | undefined> {
  const scope = await inferScope(runtime, run, request, index,head,choice);
  if (!scope || scope.targets.some(isProjectRule)) return;
  const cmd = scope.checks.find((check) => check.kind === 'command');
  const operand = cmd?.kind === 'command' ? cmd.command.split(' ').at(-1) : undefined;
  const files = [...scope.targets, ...scope.inputs.map((i) => i.path)];
  if (operand && /\.[a-z]+$/.test(operand)) files.push(operand);
  else if (operand) files.push(...index.rules);
  const rules = await projectRules(
    runtime,
    run,
    files,
    scope.inputs.map((i) => i.path),
  );
  if (!rules) return;
  scope.inputs.push(...rules);
  for (const input of scope.inputs.filter((i) => isProjectRule(i.path))) {
    if (
      (cmd && forbidsExecution.test(input.text)) ||
      (scope.targets.length && forbidsEdits.test(input.text)) ||
      (scope.targets.some((f) => testPath.test(f)) && preserveTests.test(input.text))
    )
      return;
  }
  if (scope.targets.length && !fitsLocalEdit(head.model,request,scope.inputs,scope.diagnosis?.log)) return;
  assertProjectRevision(run.task);
  if (!await checkOriginalInterface(runtime,run,head,request,scope)) {
    runtime.db.runs.put(run.task.runtime!.runId,'unitReturnConflict',true);
    return;
  }
  return scope;
}

async function exampleScope(runtime:AgentRuntime,run:TaskRun,head:ModelPair,
  source:string,inputs:LocalInput[],request:string,allowInference:boolean,creating=false,missing=false):Promise<Scope|undefined> {
  const guide=inputs.filter(i=>isGuide(i.path)).map(i=>i.text).join('\n');
  const names=functionNames(request+'\n'+guide);
  if(creating&&(!names.size||!namesPath(request,source)||fs.existsSync(path.join(run.task.runtime!.workspace,source))))return;
  const scopeCheck=forbidsExecution.test(guide)||forbidsEdits.test(guide);
  const supplied=scopeCheck?undefined:documentedCases(source,guide);
  let examples=supplied;
  let reference:ReferenceDraft|undefined;
  if(!examples&&allowInference) {
    const independent=!missing && !scopeCheck && names.size===1 && allowsAutomaticEdit(request) &&
      head.model.capabilities.toolCalls && fitsLocalEdit(head.model,request,inputs) &&
      canOverlap(run.task,head.model,head.model);
    [examples,reference]=await paired(
      planUnitExamples(runtime,run,head,source,inputs,request,creating,missing),
      independent ? prepareReference({runtime,run,head,inputs,request},{file:source,fn:[...names][0]})
        : Promise.resolve(undefined),
    );
  }
  if(!examples||fs.existsSync(path.join(run.task.runtime!.workspace,exampleFile(examples))))return;
  if((creating||!guide)&&examples.some(row=>!names.has(row.fn)))return;
  return {inputs,targets:[source],examples,inferred:!supplied,reference,
    reason:(supplied?'文档示例':'需求推导')+' · '+examples.length+' 个用例，仅在隔离副本核对'+(creating?'候选和新模块的加载情况。':'原始版本和候选版本。'),
    checks:[{id:'K1',kind:'diff',target:source,operation:creating?'create':'modify'},
      {id:'K2',kind:'command',command:exampleCommand(examples),exitCode:0}]};
}

async function inferScope(
  runtime: AgentRuntime,
  run: TaskRun,
  request: string,
  index: WorkspaceInventory,
  head:ModelPair,
  choice?:WorkspaceAction,
): Promise<Scope | undefined> {
  const task = run.task;
  const board = task.runtime!;
  if (
    task.mode !== 'frankenstein' ||
    !board.tier ||
    board.tier === 'review' ||
    board.strategyProfile?.settings.review === 'always' ||
    board.coordinatorSwitched ||
    !['auto', 'fast'].includes(task.preferences?.mode ?? 'auto') ||
    task.preferences?.fusion ||
    !fitsLocalEdit(head.model,request,[])
  )
    return;
  const cwd = board.workspace;
  // Verbose examples do not make a named function a project. For an
  // otherwise unbounded request, require the host to identify the module
  // and the native contract reader to confirm its standalone interface.
  if (request.length > 480) {
    const paths = mentionedPaths(request,index.files);
    if (index.truncated || index.rules.length || paths.length !== 1 ||
        !executableModule(paths[0]) || testPath.test(paths[0]) || !index.files.includes(paths[0]) ||
        !namesPath(request,paths[0]) || functionNames(request).size !== 1 ||
        asksForTests.test(request) || asksForReference.test(request) ||
        pairedTests(paths[0]).some(name => index.files.includes(name))) return;
  }
  if(choice){
    // An agent can propose a task using natural language in any language.
    // It cannot supply the command, pick another module or edit the checks.
    const restricted = forbidsEdits.test(request);
    // A negative word may describe a transformation. Only a named argument
    // with a second, independent scope decision can enter this exception.
    let protectedArg = restricted ? immutableArgument(request) : undefined;
    if (restricted && !protectedArg && choice.action==='edit' && choice.targets.length===1) {
      const candidate=immutableArgument(request,true);
      if (candidate && await productConstraints(runtime,run,head,[],request)) protectedArg=candidate;
    }
    if (restricted && (!protectedArg || choice.action !== 'edit' || choice.targets.length !== 1 ||
      choice.inputs.length || choice.field || choice.substitution || choice.discoverGuide || index.rules.length)) return;
    const bound = choice.substitution && boundSubstitution(request,choice);
    const instruction = bound ? substitutionInstruction(request,bound.before,bound.after) : request;
    if(choice.access==='named'&&index.rules.length||routingRequest.test(request)||
      asksForTests.test(request)||
      /[?？]|先别|暂缓|确认|先问|只看|删除|推送|部署|密钥|安装|\b(?:wait|before|approve|confirm|deploy|push|install|commit|delete)\b/i.test(instruction))return;
    const joint=choice.action==='edit'||choice.action==='project'&&choice.targets.length>0&&!!choice.creates?.length;
    if (!restricted && joint && !complex.test(request) && !/合作|分工|\b(?:parallel|cooperate|team)\b/i.test(request)) {
      const group = await findJointEdit(runtime,run,head,request,index,diagnosticContext(runtime,run,'联合测试复现'),choice);
      if (group || runtime.db.runs.get(board.runId,'unitPermissionConflict')) return group;
    }
    if(choice.substitution) return bound ? checkSubstitution(runtime,run,bound) : undefined;
    if(choice.field){
      const {name,value}=choice.field;
      return checkJsonField(runtime,run,request,choice.targets[0],name,value,choice.evidence);
    }
    const files=unitFiles(choice,index,request);
    if(!files||forbidsExecution.test(request)||protectedArg && (files.test || files.creating || files.guides.length))return;
    const inputs:LocalInput[]=[];
    for(const name of [...files.guides,...(files.creating?[]:[files.target]),...(files.test?[files.test]:[])]){
      const input=await readLocalInput(runtime,run,name);
      if(!input)return;
      if(files.guides.includes(name)){
        if(substantialGuide(input.text)||asksForTests.test(input.text))return;
      }
      inputs.push(input);
      if(files.test&&files.guides.length===inputs.length&&
        inputs.some(i=>forbidsExecution.test(i.text)||forbidsEdits.test(i.text))&&
        !await productConstraints(runtime,run,head,inputs))return;
    }
    if(!files.test) {
      const scope = await exampleScope(runtime,run,head,files.target,inputs,request,!index.rules.length,files.creating);
      if(protectedArg) {
        const {fn, position} = protectedArg;
        const samples = scope?.examples;
        if(!samples?.every(row => row.fn===fn && row.unchangedInputs) ||
          !samples.some(row => row.args[position] !== null && typeof row.args[position] === 'object')) return;
      }
      return scope;
    }
    const command=testCommand(files.test,inputs.at(-1)!.text);
    if(!command)return;
    return {inputs,targets:[files.target],reason:'主控已选定现有模块，工作区提供对应的只读测试。',
      checks:[{id:'K1',kind:'diff',target:files.target,operation:'modify'},
        {id:'K2',kind:'command',command:isolatedRunner(command),exitCode:0}]};
  }
  if (allowsAutomaticEdit(request) && !/合作|分工|\b(?:parallel|cooperate|team)\b/i.test(request)) {
    const group = await findJointEdit(runtime,run,head,request,index,diagnosticContext(runtime,run,'联合测试复现'));
    if (group || runtime.db.runs.get(board.runId,'unitPermissionConflict')) return group;
  }
  if (checkRequest(request)) {
    const selected = await projectCheck(runtime, run, request, index);
    if (!selected) return;
    return {
      inputs: selected.inputs,
      targets: [],
      checks: [{ id: 'K1', kind: 'command', command: selected.command, exitCode: 0 }],
      reason: '在隔离副本执行 ' + selected.command + '，保留工作区原样。',
    };
  }
  const packageRequest = /\b((?:npm|pnpm|yarn) test)[。.！!]?$/.exec(request);
  const beforePackage = request.slice(0, packageRequest?.index);
  if (
    requestsGuideModules(request) ||
    !allowsAutomaticEdit(request) ||
    /\b(?:npm|pnpm|yarn|jest|cargo|bun|deno|make)\b/i.test(beforePackage)
  )
    return;
  const literal = literalChange(request);
  if(literal)return checkSubstitution(runtime,run,literal);
  if (/\.json\b/i.test(request)) return jsonScope(runtime, run, request);

  const mentioned = mentionedPaths(request,index.files);
  const intended = mentioned.filter((f) => executableModule(f) && !testPath.test(f));
  if (intended.length > 1 || onlyTestPaths(mentioned)) return;
  const exactFile = (f: string) =>
    safePath(cwd, f) && fs.statSync(path.join(cwd, f), { throwIfNoEntry: false })?.isFile();
  const exact = intended.find(exactFile);
  const namedRefs = mentioned.filter((f) => documentPath.test(f) && !isProjectRule(f));
  const exactRef = namedRefs.length === 1 && exactFile(namedRefs[0]) ? namedRefs[0] : undefined;
  const partial = index.truncated;
  if (partial && (asksForReference.test(request) ? !exactRef : !exact)) return;
  const inventory = exact && !index.files.includes(exact) ? [...index.files, exact] : index.files;
  const inputs: LocalInput[] = [];
  const read = async (file: string) => {
    const input = await readLocalInput(runtime, run, file);
    if (input) inputs.push(input);
    return !!input;
  };
  const docs = inventory.filter((f) => documentPath.test(f) && !/(?:^|\/)AGENTS\.md$/i.test(f));
  const namedDocs = exactRef
    ? [exactRef]
    : docs.filter((f) => namedRefs.includes(f) || namedRefs.includes(path.posix.basename(f)));
  const references = namedDocs.length
    ? namedDocs
    : asksForReference.test(request)
      ? selectGuide(docs, request)
      : [];
  if (references.length > 1 || (asksForReference.test(request) && !references.length)) return;
  for (const file of references) if (!(await read(file))) return;
  const reference = inputs.map((i) => i.text).join('\n');
  if (complex.test(reference) || substantialGuide(reference)) return;

  const sources = inventory.filter((f) => executableModule(f) && !testPath.test(f));
  const named = exact
    ? [exact]
    : sources.filter((f) => intended.includes(path.posix.basename(f)) || request.includes(f));
  const creating =
    /新建|创建|新增|\bcreate\b/i.test(request) &&
    !named.length &&
    intended.length === 1 &&
    safePath(cwd, intended[0]) &&
    !fs.existsSync(path.join(cwd, intended[0]));
  // The user named a new interface but the action may assume an existing
  // module. Bind that distinction and the examples together, before any
  // execution. Never reuse this path for a guide, a suite or a command.
  if(!creating&&!partial&&!references.length&&!named.length&&!packageRequest&&!index.rules.length&&
    mentioned.length===1&&intended.length===1&&
    functionNames(request).size&&!asksForTests.test(request)&&!forbidsExecution.test(request)&&
    !/运行|执行|跑|测试|\b(?:node|python3?|pytest|vitest|test|run|check)\b/i.test(request)&&
    safePath(cwd,intended[0])&&!fs.existsSync(path.join(cwd,intended[0]))&&
    !pairedTests(intended[0]).some(f=>fs.existsSync(path.join(cwd,f)))) {
    return exampleScope(runtime,run,head,intended[0],[],request,true,true,true);
  }
  const inGuide = mentionedPaths(reference,inventory).filter((f) => executableModule(f) && !testPath.test(f));
  const guideTarget = inGuide.length === 1 && exactFile(inGuide[0]) ? inGuide[0] : undefined;
  if (partial && !exact && (!guideTarget || intended.length)) return;
  const documented = guideTarget
    ? [guideTarget]
    : sources.filter((f) => inGuide.includes(f) || inGuide.includes(path.posix.basename(f)));
  let diagnosis: Diagnosis | undefined;
  if (
    !mentioned.length &&
    !references.length &&
    /\bnode --test(?:[，。,.！!]|$|\s+(?![-\w]))/.test(request) &&
    /失败|挂了|报错|不通过|没过|没通过|\bfailing\b/i.test(request) &&
    !asksForTests.test(request)
  ) {
    const rules = await projectRules(runtime, run, index.rules);
    if (!rules || rules.some((i) => forbidsExecution.test(i.text) || forbidsEdits.test(i.text))) return;
    inputs.push(...rules);
    diagnosis = await diagnoseUnit(runtime, run, inventory, sources);
    if (!diagnosis) return;
  }
  const candidates = diagnosis
    ? [diagnosis.source]
    : creating
      ? intended
      : named.length
        ? named
        : inGuide.length
          ? documented
          : sources;
  if (candidates.length !== 1) return;
  const source = candidates[0];
  if (!safePath(cwd, source) || inGuide.some((f) => f !== source && f !== path.posix.basename(source)))
    return;
  const tests = pairedTests(source);
  const existing = tests.filter(
    (f) => safePath(cwd, f) && fs.statSync(path.join(cwd, f), { throwIfNoEntry: false })?.isFile(),
  );
  if (existing.length > 1) return;
  const addTest = asksForTests.test(request) || asksForTests.test(reference);
  if (addTest && (preserveTests.test(reference) || preserveTests.test(request))) return;
  if (!existing.length && !addTest) {
    if (
      !reference&&(!functionNames(request).size||!namesPath(request,source)) ||
      packageRequest ||
      /运行|执行|跑|测试|\b(?:node|python3?|pytest|vitest|test|run|check)\b/i.test(request) ||
      mentioned.some((f) => ![source, ...references].some((p) => p === f || path.posix.basename(p) === f))
    )
      return;
    if(!creating&&!(await read(source)))return;
    return exampleScope(runtime,run,head,source,inputs,request,!index.rules.length&&namesPath(request,source),creating);
  }
  if((forbidsExecution.test(reference)||forbidsEdits.test(reference))&&
    (!existing.length||addTest||!await productConstraints(runtime,run,head,inputs.filter(i=>isGuide(i.path)))))return;
  const test = existing[0] ?? tests.find((f) => mentioned.includes(f)) ?? tests[0];
  for (const file of mentioned) {
    if (![source, test, ...references].some((f) => file === f || path.posix.basename(f) === file)) return;
  }
  if (!safePath(cwd, test) || (!existing.length && fs.existsSync(path.join(cwd, test)))) return;
  if ((!creating && !(await read(source))) || (existing.length && !(await read(test)))) return;
  let command = testCommand(test, existing.length ? inputs.at(-1)!.text : '');
  const explicit = request.match(
    /\b(?:node --test|python3 -m (?:unittest|pytest)|vitest run|pytest)\b(?:[ \t]+[\p{L}\d_./-]+\.(?:[cm]?js|ts|py)\b)?/gu,
  );
  if (!explicit && /\b(?:pytest|vitest)\b/i.test(request)) return;
  if (packageRequest) {
    if (explicit || addTest || !command) return;
    const entry = await defaultProjectCheck(runtime, run, index);
    if (
      !entry?.script ||
      !command.startsWith(entry.script + ' ') ||
      entry.command.split(' ').slice(0, 2).join(' ') !== packageRequest[1]
    )
      return;
    inputs.push(...entry.inputs);
    command = entry.command;
  } else if (explicit) {
    if (explicit[0].startsWith('pytest') && command?.startsWith('python3 -m pytest ')) {
      command = command.slice('python3 -m '.length);
    }
    if (
      explicit.length !== 1 ||
      !command ||
      !(command === explicit[0] || command.startsWith(explicit[0] + ' ')) ||
      /(?:--test|unittest|pytest|vitest run)\s+-/.test(request)
    )
      return;
    command = explicit[0];
  }
  if (!command) return;
  command = isolatedRunner(command);
  assertProjectRevision(task);
  const targets = addTest ? [source, test] : [source];
  const checks: VerificationCheck[] = targets.map((target, i) => ({
    id: 'K' + (i + 1),
    kind: 'diff',
    target,
    operation: target === source ? (!creating ? 'modify' : 'create') : existing.length ? 'modify' : 'create',
  }));
  checks.push({ id: 'K' + (checks.length + 1), kind: 'command', command, exitCode: 0 });
  return {
    inputs,
    targets,
    checks,
    diagnosis,
    reason: diagnosis
      ? '已在隔离副本中复现失败，定位到 ' +
        diagnosis.failedTest +
        ' 对应的 ' +
        diagnosis.source +
        '，修改后将重跑整套测试。'
      : creating
        ? '新建单个模块及测试，使用单 Agent 执行并隔离验证'
        : '已定位单个模块及对应测试，使用单 Agent 修改并隔离验证',
  };
}

export function startSolo(runtime: AgentRuntime, task: TaskRecord, scope: Scope, memory: MemoryEntry[]) {
  const board = task.runtime!;
  const runs = runtime.db.runs;
  assertProjectRevision(task);
  const itemId = randomUUID();
  const acceptance: AcceptanceCheck[] = [
    { id: 'C1', text: board.originalRequest, met: false, checks: scope.checks },
  ];
  const snapshot: Omit<FrozenRequirement, 'digest'> = {
    version: board.requirementVersion,
    request: board.originalRequest,
    workspace: board.workspace,
    workspaceRevision: board.workspaceRevision,
    confirmedAt: new Date().toISOString(),
    schemaVersion: 2,
    constraints: {
      browser: 'forbidden',
      network: 'forbidden',
      commands: scope.checks.some((k) => k.kind === 'command') ? 'permitted' : 'forbidden',
    },
    routing: { mode: 'fast', ...(board.providerId && { providerId: board.providerId }) },
    remember: [],
    intent: { what: board.originalRequest, why: '', how: [], constraints: [], preferences: [] },
    acceptance,
  };
  const references = scope.inputs.map((i) => ({ source: 'tool/read_file/' + i.path, text: i.text }));
  const tools = scope.inputs.map((i) => i.tool);
  if (scope.baseline) {
    const {kinds, durationMs}=scope.baseline;
    tools.unshift({id:randomUUID(),label:'原始接口核对',detail:'实测返回类型 '+[...new Set(kinds)].join('、'),status:'done',durationMs});
    const returns=scope.examples!.flatMap(r=>r.throws?[]:[resultKind(r.equals)]);
    references.push({source:'verification/interface',text:'自测覆盖的返回类型如下。以原始需求和公开接口为准，保留结果的完整结构。'+
      JSON.stringify({fn:scope.examples![0].fn,returnTypes:[...new Set(returns)]})});
  }
  if (scope.diagnosis) {
    references.push({
      source: 'tool/run_check/' + (scope.diagnosis.command ?? 'node --test'),
      text: '原始工作区的测试失败记录，仅供排错。\n' + scope.diagnosis.log,
    });
    tools.unshift({
      id: randomUUID(),
      label: '故障复现 · node --test',
      detail: '已复现 ' + scope.diagnosis.failedTest,
      status: 'error',
      durationMs: scope.diagnosis.durationMs,
    });
  }
  task.stream.push({
    id: itemId,
    kind: 'agent',
    roleTitle: '本地定位',
    executionSource: 'local-engine',
    seq: task.stream.length + 1,
    timestamp: nowTimeStr(),
    content: scope.reason,
    toolCalls: tools,
  });
  task.brief.goal = board.originalRequest;
  task.brief.openQuestions = [];
  task.brief.acceptanceCriteria = structuredClone(acceptance);
  // Keep the same version, replay and publication invariants as team runs.
  // There is no fabricated user reply or synthetic second model reading.
  runs.recordAll(task, [
    {
      type: 'StateChanged',
      detail: scope.reason,
      options: {
        next: 'AwaitingConfirmation',
        commit: () => {
          board.executionPath = scope.targets.length ? 'solo' : 'local';
          board.requirement = { ...snapshot, digest: digest(snapshot) };
          task.alignment = { ...snapshot, itemId, confirmed: true };
          runs.put(board.runId, 'automaticTargets', scope.targets);
          if (scope.examples) runs.put(board.runId, 'documentedCases', scope.examples);
          if(scope.inferred)runs.put(board.runId,'inferredExamples',true);
          if(scope.baseline)runs.put(board.runId,'exampleBaseline',scope.baseline);
          if (scope.targets.length&&board.profile?.arm!=='single') runs.put(board.runId, 'quickEdit', true);
          runs.put(board.runId, 'referenceFiles', references);
        },
      },
    },
    {
      type: 'RequirementConfirmed',
      detail: '系统已锁定本地修改范围和验证命令',
      options: {
        next: 'Planning',
        key: 'confirm',
        commit: () => runtime.db.knowledge.freezeRecall(task, runs, memory),
      },
    },
  ]);
}

// This verdict describes measured results only. No model score or blind
// reviewer is invented, and publication still rechecks the evidence hashes.
export function localVerdict(criteria: AcceptanceCheck[], evidence: Evidence[]) {
  const failures = blockingFailures(evidence, criteria);
  const extra = failures.filter((e) => !e.checkIds?.length);
  const checks = criteria.map((c): AcceptanceCheck => {
    const ids = new Set(c.checks?.map((k) => k.id));
    const refs = evidence.filter((e) => e.checkIds?.some((id) => ids.has(id))).map((e) => e.id);
    const rows = decideChecks(c, evidence, refs);
    const met = !extra.length && supportsCheck(c, evidence, refs);
    const status = met
      ? 'passed'
      : (rows.find((k) => k.status !== 'passed')?.status ??
        (extra.length ? (extra.some((e) => e.blocked) ? 'blocked' : 'failed') : 'unverified'));
    return {
      ...c,
      met,
      status,
      checkResults: rows,
      evidence: refs,
      reason: [
        ...rows.filter((r) => r.reason).map((r) => r.id + ' ' + r.reason),
        ...extra.map((e) => e.label + ' 未通过'),
      ].join('；'),
    };
  });
  const blockers = failures.map((e) => e.label + ' 未通过');
  const passed = !!checks.length && checks.every((c) => c.met) && !blockers.length;
  return {
    checks,
    blockers,
    passed,
    score: Math.round((100 * checks.filter((c) => c.met).length) / Math.max(1, checks.length)),
  };
}
