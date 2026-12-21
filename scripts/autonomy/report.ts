// Offline aggregation. Complete matched trials only, including timeouts and
// wrong answers. Never export workspaces, provider keys or raw model output.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cases } from './cases';
import { flashId, teamIds } from './config';

const clients = ['frank', 'open', 'pi'] as const;
type Client = (typeof clients)[number];
interface Trial {
  name: string;
  round: number;
  client: Client;
  ms: number;
  code: number | null;
  expired: boolean;
  scope: boolean;
  testsPassed: boolean;
  catchesOriginal?: boolean;
  linked?: boolean;
  passed: number;
  count: number;
  correct: boolean;
  verified?: boolean;
  calls: number;
  state?: string;
  path?: string;
  userMessages?: number;
  published?: boolean;
  models?: string[];
  roles?: Record<string, string>;
  unknownModel?: boolean;
  selected?: string;
  nodes?: { owner: string; status: string; dependencies: number }[];
  toolNames?: string[];
}
interface Batch {
  directOnly?: boolean;
  versions: Partial<Record<Client, string>>;
  started: string;
  model: string;
  clients: Client[];
  repeats: number;
  cases: { name: string; sha256: string }[];
  results: Trial[];
}
function stats(rows: Trial[]) {
  if (!rows.length) throw Error('Expected nonempty trials');
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return {
    n: rows.length,
    passed: rows.filter((r) => r.correct).length,
    medianMs: (times[mid] + times[times.length - 1 - mid]) / 2,
    p90Ms: times[Math.ceil(times.length * 0.9) - 1],
    calls: rows.reduce((n, r) => n + r.calls, 0),
  };
}
export function summarize(rows: Trial[]) {
  const byClient = (c: Client) => rows.filter((r) => r.client === c);
  const ours = byClient('frank');
  const peers = (row: Trial) => {
    const group = rows.filter((r) => r.name === row.name && r.round === row.round);
    if (group.length !== clients.length || clients.some(c => !group.some(r => r.client === c)))
      throw Error('Missing matched trial ' + row.name);
    return group;
  };
  const matches = ours.map(peers);
  const passed = matches.filter(group => group.every(r => r.correct));
  const fastest = { frank: 0, open: 0, pi: 0 };
  let ties = 0;
  for (const group of passed) {
    const minimum = Math.min(...group.map(r => r.ms));
    const winners = group.filter(r => r.ms === minimum);
    if (winners.length === 1) fastest[winners[0].client]++;
    else ties++;
  }
  const medianMs = passed.length ? Object.fromEntries(clients.map(c => [
    c, stats(passed.flat().filter(r => r.client === c)).medianMs,
  ])) : null;
  const beats = (c: Client) => matches.filter((group, i) =>
    ours[i].correct && group.some(peer => peer.client === c && peer.correct && ours[i].ms < peer.ms),
  ).length;
  return {
    paired: { n: passed.length, fastest, ties, medianMs },
    frank: stats(ours),
    open: stats(byClient('open')),
    pi: stats(byClient('pi')),
    fasterWhenBothPass: {
      open: beats('open'),
      pi: beats('pi'),
      both: fastest.frank,
    },
  };
}
function compact(r: Trial) {
  const {
    name,
    round,
    client,
    ms,
    code,
    expired,
    scope,
    testsPassed,
    catchesOriginal,
    linked,
    passed,
    count,
    correct,
    verified,
    calls,
  } = r;
  return {
    name,
    round,
    client,
    ms,
    code,
    expired,
    scope,
    testsPassed,
    catchesOriginal,
    linked,
    passed,
    count,
    correct,
    verified,
    calls,
    ...(client === 'frank' && {
      state: r.state,
      path: r.path,
      mode: r.selected,
      turns: r.userMessages,
      published: r.published,
      models: r.models,
      unconfirmed: r.unknownModel,
      owners: r.nodes?.map((n) => [n.owner, n.status, n.dependencies]),
      tools: r.toolNames,
    }),
  };
}
export function report(batches: Batch[], retests: Batch[] = []) {
  const seen = new Set<string>();
  const validate = (batch: Batch, retest: boolean) => {
    const required = retest ? ['frank' as const] : clients;
    const within = new Set<string>();
    const { versions, model, started, repeats, results } = batch;
    if (
      model !== 'deepseek-flash' ||
      !Number.isSafeInteger(repeats) ||
      repeats < 1 ||
      batch.clients.length !== required.length ||
      !batch.cases.length ||
      required.some((c) => !batch.clients.includes(c) || !versions[c]) ||
      results.length !== batch.cases.length * repeats * required.length
    )
      throw Error('Incomplete comparison');
    for (const spec of batch.cases) {
      const { name } = spec;
      if (
        within.has(name) ||
        seen.has(name) !== retest ||
        !Object.hasOwn(cases, name) ||
        createHash('sha256').update(JSON.stringify(cases[name])).digest('hex') !== spec.sha256
      )
        throw Error('Duplicate or changed fixture ' + name);
      within.add(name);
      if (!retest) seen.add(name);
      for (let round = 1; round <= repeats; round++)
        for (const client of required) {
          const pair = results.filter((r) => r.name === name && r.round === round && r.client === client);
          const r = pair[0];
          if (
            pair.length !== 1 ||
            !Number.isSafeInteger(r.ms) ||
            r.ms < 0 ||
            r.count !== cases[name].count ||
            !Number.isSafeInteger(r.passed) || r.passed < 0 || r.passed > r.count ||
            !Number.isSafeInteger(r.calls) ||
            r.calls < 0
          )
            throw Error('Missing or invalid result ' + name + ' ' + round + ' ' + client);
          if (client === 'frank' && batch.directOnly &&
            (r.userMessages !== 1 || r.models?.some(id => id !== flashId) ||
             (r.calls > 0 && (r.models?.length !== 1 || r.unknownModel !== false)) ||
             Object.values(r.roles ?? {}).some(id => id !== flashId)))
            throw Error('Invalid direct-only run ' + name + ' ' + round);
          const scenario = cases[name];
          if (r.correct && scenario.addTests) {
            const testsOriginal = scenario.expected.every((file) => Object.hasOwn(scenario.files, file));
            if ((testsOriginal ? r.catchesOriginal : r.linked) !== true)
              throw Error('Missing test control for ' + name + ' ' + round);
          }
          const ok =
            r.scope &&
            r.testsPassed &&
            r.catchesOriginal !== false &&
            r.linked !== false &&
            r.passed === r.count &&
            r.code === 0 &&
            !r.expired &&
            (r.client !== 'frank' || (r.state === 'Completed' && r.published === true));
          if (
            client === 'frank' &&
            (r.unknownModel === true ||
              r.models?.some((id) => !teamIds.includes(id)) ||
              (ok &&
                (r.unknownModel !== false ||
                  !r.models?.includes(flashId) ||
                  (r.path === 'solo' && r.models.length !== 1))))
          )
            throw Error('Unconfirmed model identity ' + name + ' ' + round);
          if (ok !== r.correct) throw Error('Inconsistent outcome ' + name);
        }
    }
    return { versions, model, started, repeats, cases: batch.cases, directOnly: batch.directOnly };
  };
  const meta = batches.map((batch) => validate(batch, false));
  const followups = retests.map((batch) => ({
    ...validate(batch, true),
    trials: batch.results.map(compact),
  }));
  const rows = batches.flatMap((b) => b.results);
  const suites = Object.fromEntries(
    ['simple', 'complex'].flatMap((s) => {
      const items = rows.filter((r) => (cases[r.name].suite ?? 'simple') === s);
      return items.length ? [[s, summarize(items)]] : [];
    }),
  );
  const tasks = Object.fromEntries(
    [...seen].map((name) => [name, summarize(rows.filter((r) => r.name === name))]),
  );
  return { batches: meta, suites, tasks, trials: rows.map(compact), followups };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const files = args.filter((f) => !f.startsWith('--followup='));
  const retests = args.filter((f) => f.startsWith('--followup=')).map((f) => f.slice('--followup='.length));
  if (!files.length) throw Error('Pass one or more disjoint results.json files');
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as Batch;
  console.log(JSON.stringify(report(files.map(read), retests.map(read))));
}
