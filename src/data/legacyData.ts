import { isBeta } from './beta';
import { ANATOMICAL_SLOTS, createEmptyRig } from './anatomicalSlots';
import type { BenchmarkRow, ModelConfig, ProviderConfig, TaskRecord } from '../types/domain';

// Only the old installer used bare IDs. Manual and synced entries have their
// own IDs, even when their display names or remote model IDs match these.
const starterModels = new Map<string, string>(isBeta ? [] : [
  ['claude-opus-4-6', 'anthropic'], ['gpt-5-2-codex', 'openai'],
  ['deepseek-reasoner', 'deepseek'], ['deepseek-chat', 'deepseek'],
  ['glm-5', 'zhipu'], ['qwen3-max-coder', 'bailian'],
  ['minimax-m4', 'minimax'], ['codex-local-cli', 'local-cli'],
]);
const starterLatencies = new Map<string, number>(isBeta ? [] : [
  ['anthropic', 280], ['openai', 245], ['deepseek', 190], ['zhipu', 215],
  ['bailian', 210], ['minimax', 230], ['local-cli', 65],
]);

export function clearPlaceholderPrices(m: ModelConfig): ModelConfig {
  if (m.priceSource) return m;
  const manual = m.id.startsWith('model-') && m.tierLabel === '自定义' &&
    m.inputPricePer1M === 10 && m.cachedInputPricePer1M === 2 && m.outputPricePer1M === 30;
  const synced = m.id === `${m.providerId}:${m.modelId}` &&
    m.inputPricePer1M === 0 && m.cachedInputPricePer1M === 0 && m.outputPricePer1M === 0;
  return manual || synced
    ? { ...m, inputPricePer1M: null, cachedInputPricePer1M: null, outputPricePer1M: null }
    : m;
}

export function cleanModels(models: ModelConfig[]) {
  return models.filter(m => starterModels.get(m.id) !== m.providerId).map(clearPlaceholderPrices);
}

export function cleanSlots(slots: ReturnType<typeof createEmptyRig>) {
  const empty = createEmptyRig();
  const result = { ...empty, ...slots };
  for (const { id } of ANATOMICAL_SLOTS) {
    const slot = slots[id];
    if (!slot) {
      result[id] = empty[id];
      continue;
    }
    const backup = slot.backupModelId;
    const backupModelId = backup && starterModels.has(backup) ? null : backup;
    if (slot.modelId && starterModels.has(slot.modelId)) {
      result[id] = { ...empty[id], backupModelId };
    } else if (backup !== backupModelId) {
      result[id] = { ...slot, backupModelId };
    }
  }
  return result;
}

export function cleanCatalog(data: {
  models: ModelConfig[];
  providers: ProviderConfig[];
  rigSlots: ReturnType<typeof createEmptyRig>;
}) {
  return {
    models: cleanModels(data.models),
    providers: data.providers.map(p =>
      p.status === 'connected' && p.lastLatencyMs && starterLatencies.get(p.id) === p.lastLatencyMs && p.lastError === undefined
        ? { ...p, status: 'untested' as const, lastLatencyMs: undefined } : p),
    rigSlots: cleanSlots(data.rigSlots),
  };
}

const starterBenchmarks = new Set(['b-single', 'b-dual-exec', 'b-clean-review', 'b-full-frankenstein']);
export function cleanBenchmarks(rows: BenchmarkRow[]) {
  return rows.filter(row => !starterBenchmarks.has(row.id));
}

// FNV-1a checksums of the bundled test fixtures keep demo text out of the app.
// Compare individual fields as well, since real edits can reuse starter IDs.
function fingerprint(value: unknown) {
  const text = JSON.stringify(value);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return hash >>> 0;
}

const samples = new Map([
  ['task-startup-race', {
    title: '排查启动偶发崩溃并补上回归测试', turns: 4, cost: 0.42, original: 3249450010,
    count: 8, messages: 2908561456, events: 7, ledger: 1542716720,
    goal: 1578284241, scope: 3018819684, criteria: [1492376205, 4166946865, 1852109963],
    decisions: [1324651934, 3964650272], questions: [2404241020],
    terminal: 103955353, diff: 2063552695, profiles: [3587828857, 1352998180, 3213233647, 3572121938],
  }],
  ['task-auth-refactor', {
    title: '重构鉴权中间件，支持双密钥平滑轮换', turns: 2, cost: 0.19, original: 3255430858,
    count: 2, messages: 3276187876, events: 2, ledger: 3331394298,
    goal: 1110050588, scope: 1426932105, criteria: [1722784802, 2328627345],
    decisions: [908014912], questions: [2154663825],
    terminal: 1449219814, diff: 2122808978, profiles: [903040603],
  }],
  ['task-shangyang-pricing', {
    title: '整理几家模型缓存定价并写成对比表', turns: 3, cost: 0.16, original: 4039973622,
    count: 3, messages: 1986823106, events: 3, ledger: 2329653641,
    goal: 2701150798, scope: 1898751799, criteria: [1283204277, 1560280085],
    decisions: [44089686], questions: [],
    terminal: 2534095108, diff: 1947613349, profiles: [3100030071, 2901229024],
  }],
]);

function removeSample(task: TaskRecord): TaskRecord | null {
  const sample = samples.get(task.id);
  if (!sample) return task;
  const prefix = task.stream.slice(0, sample.count);
  if (fingerprint(prefix.map(i => [i.id, i.timestamp, i.content])) !== sample.messages) return task;
  if (fingerprint(task) === sample.original) return null;

  const stream = task.stream.slice(sample.count).map((item, i) => ({ ...item, seq: i + 1 }));
  const hasDemoLedger = fingerprint(task.ledger.slice(0, sample.events)) === sample.ledger;
  const ledger = task.ledger.slice(hasDemoLedger ? sample.events : 0).map((event, i) => ({ ...event, seq: i + 1 }));
  const goal = fingerprint(task.brief.goal) === sample.goal
    ? stream.find(item => item.kind === 'user')?.content?.trim() || '未命名会话'
    : task.brief.goal;
  return {
    ...task,
    title: task.title === sample.title ? goal.slice(0, 48) : task.title,
    stream, ledger,
    coordinatorModelId: starterModels.has(task.coordinatorModelId) ? '' : task.coordinatorModelId,
    pendingCoordinatorModelId: starterModels.has(task.pendingCoordinatorModelId ?? '') ? null : task.pendingCoordinatorModelId,
    spentCny: Math.max(0, Number((task.spentCny - sample.cost).toFixed(6))),
    turnCount: Math.max(0, task.turnCount - sample.turns),
    roleProfiles: task.roleProfiles.filter(p => !sample.profiles.includes(fingerprint(p))),
    brief: {
      ...task.brief, goal,
      scope: fingerprint(task.brief.scope) === sample.scope ? task.workspaceLabel : task.brief.scope,
      acceptanceCriteria: task.brief.acceptanceCriteria.filter(a => !sample.criteria.includes(fingerprint(a))),
      confirmedDecisions: task.brief.confirmedDecisions.filter(d => !sample.decisions.includes(fingerprint(d))),
      openQuestions: task.brief.openQuestions.filter(q => !sample.questions.includes(fingerprint(q))),
    },
    ...(fingerprint(task.terminalOutput) === sample.terminal ? {
      terminalOutput: { command: '', exitCode: 0, durationMs: 0, lines: [] },
    } : {}),
    ...(fingerprint(task.diffFiles) === sample.diff ? {
      diffFiles: [], branchOrCollection: '', worktreeCount: 0,
    } : {}),
    ...(task.id === 'task-shangyang-pricing' ? {
      desktopTrace: task.desktopTrace && fingerprint(task.desktopTrace.slice(0, 3)) === 441610656
        ? task.desktopTrace.slice(3) : task.desktopTrace,
      deliverableMarkdown: task.deliverableMarkdown && fingerprint(task.deliverableMarkdown) === 1111427751 ? undefined : task.deliverableMarkdown,
    } : {}),
  };
}

// Old local summaries were billed as model calls. Match the generated snapshot
// and its exact ledger template together. Keep the original audit log intact.
export function cleanLocalSummaries(task: TaskRecord): TaskRecord {
  if (!task.stream.some(item => item.kind === 'compression')) return task;
  const snapshots = new Map<string, number>();
  const stream = task.stream.map(item => {
    if (item.kind !== 'compression' || !item.compression || !/^m-cmp-\d+$/.test(item.id)) return item;
    const { compression, ...rest } = item;
    const { beforeTokens, afterTokens, compressionModel, preservedRequirements, preservedDecisions, pendingItems } = compression;
    const detail = `已压缩早期对话（${(beforeTokens / 1000).toFixed(1)}K → ${(afterTokens / 1000).toFixed(1)}K）`;
    const key = JSON.stringify([item.timestamp, compressionModel, detail]);
    snapshots.set(key, (snapshots.get(key) ?? 0) + 1);
    return { ...rest, kind: 'task_summary' as const, summary: { preservedRequirements, preservedDecisions, pendingItems } };
  });
  if (!snapshots.size) return task;
  let adjustment = 0;
  const ledger = task.ledger.map(event => {
    if (event.type !== 'context' || event.actor !== '上下文整理' ||
        event.tokens !== 420 || event.costCny !== 0.01) return event;
    const key = JSON.stringify([event.time, event.model, event.detail]);
    const count = snapshots.get(key);
    if (!count) return event;
    snapshots.set(key, count - 1);
    adjustment += event.costCny;
    return { ...event, model: '-', tokens: 0, costCny: 0, detail: '创建本地摘要，未调用模型' };
  });
  const spentCny = adjustment ? Math.max(0, Number((task.spentCny - adjustment).toFixed(12))) : task.spentCny;
  return { ...task, stream, ledger, spentCny };
}

// Early local turns were presented as three model responses, despite only
// running a local command. Match those templates, never user or API text.
export function cleanTask(record: TaskRecord): TaskRecord | null {
  const remaining = removeSample(record);
  if (!remaining) return null;
  const task = cleanLocalSummaries(remaining);
  const stream = task.stream.flatMap(item => {
    if (item.kind !== 'agent' || item.executionSource !== 'local-engine') return [item];
    const head = item.slotId === 'head' && item.tokens === 240 && item.content?.includes('本轮分工安排');
    const review = item.slotId === 'torso' && item.tokens === 210 && item.content?.includes('盲审');
    const local = item.slotId === 'right_arm' && item.tokens === 380 && item.content?.includes('现交给');
    if (!head && !review && !local) return [item];
    if (!item.toolCalls?.length && !local) return [];
    const content = local ? item.content?.replace(/，现交给 .+?进行盲审。$/, '。') : '本地工作区检查';
    return [{ ...item, roleTitle: '本地执行', modelName: undefined, content, reasoningText: '', tokens: 0, latencyMs: undefined }];
  });
  if (stream.length === task.stream.length && stream.every((item, i) => item === task.stream[i])) return task;
  const ledger = task.ledger.map(event =>
    event.type === 'tool' && event.tokens === 830 && event.costCny === 0 && event.detail.includes('盲审')
      ? { ...event, actor: '本地引擎', model: '-', tokens: 0, detail: event.detail.replace(/^第 .*?轮完成：/, '').replace(/并完成盲审$/, '') }
      : event);
  return { ...task, stream: stream.map((item, i) => ({ ...item, seq: i + 1 })), ledger };
}
