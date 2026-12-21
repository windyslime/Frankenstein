import type { RunStore } from './runStore';
import type { ToolExecutionOutput } from './tools';

// Never re-evaluate the time in the input to an already dispatched model call.
export function assignmentTime(
  store: Pick<RunStore, 'get' | 'put'>,
  runId: string,
  operation: string,
  left: number,
) {
  if (!Number.isFinite(left)) return '';
  const key = 'progress/time/' + operation;
  let minutes = store.get<number>(runId, key);
  if (minutes === undefined) {
    minutes = Math.max(0, Math.floor(left / 60000));
    store.put(runId, 'progress/turns/' + operation, {0:minutes});
    store.put(runId, key, minutes);
  }
  return (
    '本阶段首次派发时全任务' +
    (minutes ? '约剩 ' + minutes + ' 分钟' : '剩余不足一分钟') +
    '，包括其他分工、最终验收和发布。优先完成可运行的主流程，再核实边界。批量请求互不依赖的资料。'
  );
}

// Keep the observation at the tool boundary, outside the user's text and
// the verification log. Even a quiet turn must replay with the same input.
export function turnTime(
  store: Pick<RunStore, 'get' | 'put'>,
  runId: string,
  operation: string,
  turn: number,
  left: number,
) {
  if (!Number.isFinite(left) || turn < 1) return '';
  const key = 'progress/turns/' + operation;
  const times = store.get<Record<number,number>>(runId,key);
  if (!times) return '';
  let previous = times[0];
  for (let i=turn-1; i>0; i--) {
    if (times[i] !== undefined) { previous=times[i]; break; }
  }
  if (times[turn] === undefined) {
    times[turn]=Math.min(previous, Math.max(0, Math.floor(left/60000)));
    store.put(runId,key,times);
  }
  const minutes=times[turn];
  if (minutes===previous) return '';
  return '\n[宿主计时] 工具返回时全任务' +
    (minutes ? '约剩 ' + minutes + ' 分钟' : '剩余不足一分钟') +
    '，还需合并、自测与独立验收。优先完成可验证的改动。';
}

type Span = [number, number];
function merge(previous: Span[], range: Span) {
  const result: Span[] = [];
  for (const [start, end] of [...previous, range].sort((a, b) => a[0] - b[0])) {
    const tail = result.at(-1);
    if (tail && tail[1] + 1 >= start) tail[1] = Math.max(end, tail[1]);
    else result.push([start, end]);
  }
  return result;
}

// Per executor, per exact file version. Hints describe earlier tool results
// only. They don't authorize access, replace a read or qualify as evidence.
export function trackReads() {
  const reads = new Map<string, { version: string; lines: Span[] }>();
  return (result: ToolExecutionOutput) => {
    const read = result.textRead;
    if (result.status !== 'done' || !read?.range) return '';
    const { start, end, version } = read.range;
    if (end < start) return '';
    const previous = reads.get(read.path);
    const saved = previous?.version === version ? previous.lines : [];
    const duplicate = saved.some(([a, b]) => a <= start && b >= end);
    const lines = merge(saved, [start, end]);
    reads.set(read.path, { version, lines });
    if (!saved.length) return '';
    const visible = lines
      .slice(0, 8)
      .map(([a, b]) => (a === b ? String(a) : a + '–' + b))
      .join('、');
    return (
      '\n[宿主记录] 此版已显示完整行 ' +
      visible +
      (lines.length > 8 ? ' 等' : '') +
      '。' +
      (duplicate ? '本次范围重复，核实后可直接编辑或检查。' : '独立范围可同轮读取，不必逐段遍历。')
    );
  };
}
