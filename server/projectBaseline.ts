import type { CompetitionMeasurement } from '../src/types/domain';
import { availableChecks, isolatedCheck } from './agentChecks';
import { projectCheckName } from './projectVerifier';
import type { Snapshots } from './snapshots';
import type { RunStore } from './runStore';
import type { IsolatedCommand, ToolExecutionContext } from './tools';

const operation = 'project/baseline';
interface Baseline {
  revision: string;
  check: string;
  measurement: CompetitionMeasurement;
}

export function readBaseline(runs: RunStore, runId: string) {
  const record = runs.operation<Baseline | null>(runId, operation);
  return record?.state === 'done' ? (record.result ?? undefined) : undefined;
}

// Reusable measurements are an explicit host capability. A baseline
// belongs to the original snapshot, never to a contestant or its tests.
export async function measureBaseline(
  pool: Snapshots,
  commands: string[],
  ctx: ToolExecutionContext,
  runs: RunStore,
  runId: string,
  remainingMs: number,
) {
  const { projectCheck: check, comparisonTimeoutMs: timeout } = ctx.isolatedCommand ?? {};
  if (!check || !timeout || !availableChecks(commands, ctx).includes(projectCheckName)) return;
  ctx.signal.throwIfAborted();
  const revision = pool.revision;
  const ticket = runs.begin<Baseline | null>(runId, operation, [revision, check, timeout]);
  if (ticket.replay) return ticket.result ?? undefined;
  let receipt: Baseline | null = null;
  try {
    // Leave budget for a real check on the candidate, even if the original
    // can only be measured by hitting the timeout.
    if (remainingMs > 2 * timeout) {
      const test = await isolatedCheck(projectCheckName, pool.fork(), {
        ...ctx,
        onCommandResult: undefined,
        requestPermission: async () => false,
      });
      ctx.signal.throwIfAborted();
      const sample = test.commandResult?.measurement;
      if (test.status === 'done' && test.commandResult?.exitCode === 0 && sample) {
        const { id, label, value, direction, samples, feedback } = sample;
        receipt = {
          revision,
          check,
          measurement: { id, label, value, direction, samples, feedback: ctx.vault.redact(feedback) },
        };
      }
    }
  } catch (error) {
    runs.settle(runId, operation, 'failed');
    throw error;
  }
  runs.settle(runId, operation, 'done', receipt);
  return receipt ?? undefined;
}

export function describeBaseline(base: Baseline) {
  return '改动前同一登记检查的实测数据（仅用于对照，不能替代当前版本的结果）' + JSON.stringify(base.measurement);
}

export function compareWithBaseline(
  base: Baseline | undefined,
  revision: string,
  tool: IsolatedCommand | undefined,
  current: CompetitionMeasurement,
) {
  if (
    !base ||
    base.revision !== revision ||
    !tool?.projectCheck ||
    base.check !== tool.projectCheck ||
    !tool.comparisonTimeoutMs
  )
    return '';
  const { id, label, samples, direction, value } = base.measurement;
  if (
    current.id !== id ||
    current.label !== label ||
    current.samples !== samples ||
    current.direction !== direction ||
    !Number.isFinite(value) ||
    !Number.isFinite(current.value)
  )
    return '';
  return (
    describeBaseline(base) +
    '\n当前版本 ' +
    current.value +
    '。比较同一口径，区分整体趋势、局部退步和测量波动。未覆盖的输入不能假设已测过。\n'
  );
}
