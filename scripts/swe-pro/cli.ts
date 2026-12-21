import { retiredDispatch } from '../legacyModels';
import { proOptions } from './options';
import { queue, withImage } from './series';
import { report } from './report';
import { buildSync } from 'esbuild';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { catalog, pilotId, revision, root, sha256 } from './catalog';
import { docker, grade, inContainer } from './docker';
import { localRig, runEngine } from './relay';

const save = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });

async function main() {
  const { action, name, task, repetition } = proOptions(process.argv.slice(2), process.env.FRANKENSTEIN_ALLOW_PAID);
  if (action === 'run' || action === 'series') retiredDispatch();
  const { ids, verify } = catalog();
  if (action === 'check') {
    ids.forEach(verify);
    console.log({ revision, tasks: ids.length, pilot: pilotId(ids) });
    return;
  }
  const base = join(root, 'runs', name);
  if (action === 'report') {
    console.log(JSON.stringify(report(base, ids), null, 2));
    return;
  }
  if (action === 'series') {
    const frozen = freeze(base);
    const current = report(base, ids);
    if (current.invalid) throw new Error('存在未确认的模型调用，已保留记录');
    const jobs = queue(ids, base);
    if (!existsSync(join(base, 'progress.json'))) save(join(base, 'progress.json'), current);
    const batches = new Map<string, typeof jobs>();
    for (const job of jobs) {
      if (!batches.has(job.id)) batches.set(job.id, []);
      batches.get(job.id)!.push(job);
    }
    console.log('待完成', jobs.length);
    for (const [id, batch] of batches) {
      console.log('当前任务', id, '轮次', batch.map(b => b.repetition));
      const spec = verify(id);
      await withImage(spec.image, async imageId => {
        for (const job of batch) {
          await execute(job.mode, base, spec, job.repetition, imageId, frozen);
          const summary = report(base, ids);
          writeFileSync(join(base, 'progress.tmp'), JSON.stringify(summary, null, 2) + '\n');
          renameSync(join(base, 'progress.tmp'), join(base, 'progress.json'));
          if (summary.invalid) throw new Error('存在未确认的模型调用，已保留记录');
        }
      });
    }
    console.log(report(base, ids));
    return;
  }
  const spec = verify(task || pilotId(ids));
  await withImage(spec.image, imageId => execute(action, base, spec, repetition, imageId));
}

function freeze(base: string) {
  const rig = localRig();
  const node = join(root, 'package/bin/node');
  const runtime = sha256(readFileSync(node));
  if (runtime !== '1bec56ef7cfa9a76f3e0b7c0a87f220eb73f23102b9c0b4c7529a3f7c3ce7c31') throw new Error('运行时版本不符');
  const code = buildSync({ entryPoints: ['scripts/swe-pro/worker.ts'], bundle: true, platform: 'node',
    target: 'node22', format: 'esm', write: false }).outputFiles[0].contents;
  const worker = sha256(Buffer.from(code));
  const harness = sha256(['relay', 'rig', 'docker', 'assess', 'catalog', 'series', 'cli', 'report', 'options', 'dispatch', '../evaluation/container', '../../server/policy']
    .map(file => sha256(readFileSync(new URL('./' + file + '.ts', import.meta.url)))).join(''));
  const settings = { revision, worker, runtime, harness, lockfile: sha256(readFileSync('pnpm-lock.yaml')), config: rig.config, flash: rig.flash };
  const profile = sha256(JSON.stringify(settings));
  const plan = join(base, 'plan.json');
  mkdirSync(base, { recursive: true });
  if (!existsSync(plan)) save(plan, { profile, ...settings });
  if (JSON.parse(readFileSync(plan, 'utf8')).profile !== profile) throw new Error('配置或引擎变更，请另开系列');
  const agent = join(base, 'agent.mjs');
  if (!existsSync(agent)) writeFileSync(agent, code, { flag: 'wx' });
  if (sha256(readFileSync(agent)) !== worker) throw new Error('执行器校验失败');
  return { node, rig, profile, agent };
}

async function execute(action: string, base: string, { id, dir }: ReturnType<ReturnType<typeof catalog>['verify']>, repetition: string, imageId: string, frozen?: ReturnType<typeof freeze>) {
  const out = join(base, id, repetition);
  if (action === 'controls') {
    for (const expected of [0, 1]) {
      const control = join(root, 'controls', id, expected ? 'oracle' : 'empty');
      mkdirSync(control, { recursive: true });
      const reward = await grade(imageId, dir, expected ? join(dir, 'solution/gold_patch.diff') : '', control);
      console.log(id, { expected, reward });
      if (reward !== expected) throw new Error('对照失败');
    }
    return;
  }
  const patch = join(out, 'model.patch');
  const metadata = join(out, 'attempt.json');
  if (existsSync(join(out, 'result.json'))) throw new Error('本轮已有结果，禁止覆盖');
  if (action === 'run') {
    const { node, rig, profile, agent } = frozen ?? freeze(base);
    mkdirSync(join(base, id), { recursive: true });
    mkdirSync(out);
    const start = new Date().toISOString();
    const engine = await inContainer(imageId, 'agent', async container => {
      docker('exec', container, 'mkdir', '-p', '/tmp/frank');
      docker('cp', node, container + ':/tmp/frank/node');
      docker('cp', agent, container + ':/tmp/frank/agent.mjs');
      const result = await runEngine(container, imageId, rig, readFileSync(join(dir, 'instruction.md'), 'utf8'), out);
      const enter = result.gradingDraft === true
        ? 'cd /tmp/frank/grading || exit 2' : 'cd /app 2>/dev/null || cd /testbed || exit 2';
      const diff = docker('exec', container, 'bash', '-c', enter + '; git add -A && git diff --cached --no-ext-diff');
      writeFileSync(patch, diff);
      return result;
    });
    save(metadata, { revision, profile, id, imageId, repetition: Number(repetition), start,
      end: new Date().toISOString(), patchHash: sha256(readFileSync(patch)), engine });
  }
  const attempt = JSON.parse(readFileSync(metadata, 'utf8'));
  if (attempt.profile !== JSON.parse(readFileSync(join(base, 'plan.json'), 'utf8')).profile ||
      attempt.repetition !== Number(repetition) || attempt.imageId !== imageId || attempt.id !== id || attempt.patchHash !== sha256(readFileSync(patch))) {
    throw new Error('重放时镜像或补丁发生改变');
  }
  const score = await grade(imageId, dir, patch, out);
  save(join(out, 'result.json'), { ...attempt, score });
  console.log({ id, repetition, score, requests: attempt.engine.requests });
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
