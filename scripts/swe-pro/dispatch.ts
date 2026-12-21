import { retiredDispatch } from '../legacyModels';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { catalog, root } from './catalog';
import { report } from './report';
import { dispatchOptions } from './options';
import { queue, withImage } from './series';

// A failed trial stops new work. The sibling must still finish and persist
// its own result before the batch releases the shared image.
export async function runBatch<T>(jobs: T[], parallel: number, run: (job: T) => Promise<void>) {
  if (!Number.isInteger(parallel) || parallel < 1 || parallel > 5) throw new Error('并发数必须为 1 到 5');
  let next = 0;
  let failed = false;
  async function worker() {
    while (!failed && next < jobs.length) {
      try { await run(jobs[next++]); }
      catch (error) { failed = true; throw error; }
    }
  }
  const results = await Promise.allSettled(Array.from({ length: parallel }, worker));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// Preserve every failed start. Any received completion, mixed status, patch,
// missing request or agent timeout makes the trial ineligible for a restart.
export function quarantineOutages(base: string, ids: string[]) {
  let count = 0;
  for (const id of ids) {
    if (!existsSync(join(base, id))) continue;
    for (const repetition of ['1', '2', '3', '4', '5']) {
      const path = join(base, id, repetition);
      if (!existsSync(join(path, 'result.json'))) continue;
      const { engine, start } = JSON.parse(readFileSync(join(path, 'result.json'), 'utf8'));
      if (engine.usageEvents !== 0 || engine.timeout !== false || !engine.requests ||
          statSync(join(path, 'model.patch')).size !== 0) continue;
      const calls = readFileSync(join(path, 'trace.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      if (calls.length !== engine.requests || !calls.every(c => [429, 502, 503, 504].includes(c.status))) continue;
      const parent = join(base, 'outages', id, repetition);
      mkdirSync(parent, { recursive: true });
      renameSync(path, join(parent, String(Date.parse(start))));
      count++;
    }
  }
  return count;
}

async function dispatch() {
  retiredDispatch();
  const { name, parallel, taskParallel } = dispatchOptions(process.argv.slice(2),
    process.env.FRANKENSTEIN_ALLOW_PAID, process.env.SWE_PRO_TASK_PARALLEL);
  const { ids, verify } = catalog();
  const base = join(root, 'runs', name);
  mkdirSync(base, { recursive: true });
  const lock = join(base, 'dispatch.pid');
  writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try {
    // Parallel trials and tasks can finish together: serialize progress writes.
    let progressQueue: Promise<unknown> = Promise.resolve();
    const refresh = (current?: ReturnType<typeof report>) => {
      const work = progressQueue.then(() => {
        const value = current ?? report(base, ids);
        writeFileSync(join(base, 'progress.tmp'), JSON.stringify(value, null, 2) + '\n');
        renameSync(join(base, 'progress.tmp'), join(base, 'progress.json'));
        if (value.invalid) throw new Error('存在未确认的模型调用，已保留记录');
        return value;
      });
      progressQueue = work.catch(() => undefined);
      return work;
    };
    const plan = join(base, 'plan.json');
    if (existsSync(plan)) {
      const previous = report(base, ids);
      if (previous.invalid) {
        const archived = quarantineOutages(base, ids);
        if (archived) console.log('已归档无模型响应的启动故障', archived);
      }
      await refresh(previous.invalid ? undefined : previous);
    }
    const jobs = queue(ids, base);
    const batches = new Map<string, typeof jobs>();
    for (const job of jobs) {
      const out = join(base, job.id, job.repetition);
      if (job.mode === 'run' && existsSync(out)) throw new Error('存在未完成的作答，请先核对 ' + out);
      if (!batches.has(job.id)) batches.set(job.id, []);
      batches.get(job.id)!.push(job);
    }
    const list = [...batches];
    let cursor = 0;
    let firstFailure: unknown;
    console.log('待完成', jobs.length, '并发上限', parallel, '题并行', taskParallel);
    const runTask = async ([id, batch]: (typeof list)[number]) => {
      const spec = verify(id);
      console.log('当前任务', id, '轮次', batch.map(b => b.repetition));
      await withImage(spec.image, async () => {
        const trial = async (job: typeof jobs[number]) => {
          const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/swe-pro/cli.ts',
            job.mode, name, id, job.repetition], { stdio: 'inherit' });
          const [code] = await once(child, 'close');
          if (code !== 0) throw new Error('第 ' + job.repetition + ' 轮中断');
          const result = report(base, ids);
          if (result.invalid && quarantineOutages(base, [id])) {
            await refresh();
            throw new Error('gateway unavailable before first response');
          }
          console.log('有效进度', (await refresh(result)).graded);
        };
        // First creation of the plan and worker must be exclusive.
        if (!existsSync(plan)) await trial(batch.shift()!);
        await runBatch(batch, parallel, trial);
      });
    };
    const lane = async () => {
      while (!firstFailure) {
        const index = cursor++;
        if (index >= list.length) return;
        try { await runTask(list[index]); }
        catch (error) { if (!firstFailure) firstFailure = error; }
      }
    };
    // The first plan and worker must exist before any other task can open them.
    if (!existsSync(plan) && list.length) await runTask(list[cursor++]);
    await Promise.all(Array.from({ length: Math.min(taskParallel, list.length - cursor) }, lane));
    if (firstFailure) throw firstFailure;
    console.log(await refresh());
  } finally {
    unlinkSync(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  dispatch().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
