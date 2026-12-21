import { retiredDispatch } from '../legacyModels';
// Live, metered, opt-in CLI benchmark. No provider keys are written to the project or logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FrankensteinDatabase } from '../../server/db';
import { SecretVault } from '../../server/keychain';
import { flashId, readBenchmarkConfig } from './config';
import { buildAssignmentsFromPreset, FLASH_RIG } from '../../src/data/anatomicalSlots';
import { isDirectDeepSeek } from '../../src/data/availableModels';
import { maximumOutput, modelContext } from '../../server/modelLimits';
import { grade } from './grade';
import { bindChildLifetime, separateProcessGroup } from '../../server/childLifetime';
import { cases } from './cases';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../..', import.meta.url));
const args = process.argv.slice(2);
if (args.includes('--live')) retiredDispatch();
const option = (key: string, fallback: string) =>
  args.find((v) => v.startsWith(key + '='))?.slice(key.length + 1) ?? fallback;
const directOnly=args.includes('--direct-only');
const names = option('--cases', Object.keys(cases).join(',')).split(',');
const clients = option('--clients', 'frank,open,pi').split(',');
const repeats = Number(option('--repeat', '1'));
if (
  args.some((a) => a !== '--live' && a !== '--direct-only' && !/^--(?:cases|clients|repeat)=/.test(a)) ||
  new Set(args.map((a) => a.split('=')[0])).size !== args.length ||
  new Set(names).size !== names.length ||
  new Set(clients).size !== clients.length ||
  !args.includes('--live') ||
  !names.every((n) => Object.hasOwn(cases, n)) ||
  !clients.every((n) => ['frank', 'open', 'pi'].includes(n)) ||
  !Number.isSafeInteger(repeats) ||
  repeats < 1 ||
  repeats > 10
)
  throw Error(
    'Explicit --live required. Options: --cases=' +
      Object.keys(cases).join(',') +
      ' --clients=frank,open,pi --repeat=1 --direct-only',
  );
if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sandbox-exec'))
  throw Error('Live grading needs the macOS isolated runner');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frankenstein-compare-'));
console.log('Report directory', dir);
const pi = process.env.PI_BIN || 'pi';
const versions = Object.fromEntries(
  clients.map((c) => [
    c,
    c === 'frank'
      ? process.version
      : execFileSync(c === 'pi' ? pi : 'opencode', ['--version'], { encoding: 'utf8' }).trim(),
  ]),
);
const manifest = {
  versions,
  model: 'deepseek-flash',directOnly,
  clients,
  repeats,
  started: new Date().toISOString(),
  cases: names.map((name) => ({
    name,
    sha256: createHash('sha256').update(JSON.stringify(cases[name])).digest('hex'),
  })),
};
fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
const config=readBenchmarkConfig();
const { dataDir, rules }=config;
const slots=directOnly?buildAssignmentsFromPreset(FLASH_RIG):config.slots;
const models=directOnly?config.models.filter(m=>m.id===flashId):config.models;
const providers=directOnly?config.providers.filter(p=>isDirectDeepSeek(p)&&models.some(m=>m.providerId===p.id)):config.providers;
if(directOnly&&(providers.length!==1||models.length!==1||
  !Object.values(slots).every(s=>s.locked&&s.modelId===flashId&&!s.backupModelId)))
  throw Error('Direct Flash configuration unavailable');
const vault = new SecretVault(dataDir);
const provider = providers.find((p) => isDirectDeepSeek(p));
const key = provider && vault.getSecret(provider.apiKeyRef);
if (!key || !provider) throw Error('DeepSeek direct channel not configured');
const endpoint = provider.baseUrl;
const flash = 'deepseek-flash';
const flashModel = models.find(m => m.providerId === provider.id && m.modelId === flash);
if (!flashModel || slots.head.modelId !== flashModel.id) throw Error('Expected direct Flash coordinator');
const opModel = 'directds/' + flash;
const openConfig = JSON.stringify({
  model: opModel,
  small_model: opModel,
  enabled_providers:['directds'],
  provider: {
    directds: {
      npm: '@ai-sdk/openai-compatible',
      name: 'DeepSeek Direct',
      options: { baseURL: endpoint, apiKey: '{env:DEEPSEEK_API_KEY}' },
      models: { [flash]: { name: 'DeepSeek Flash' } },
    },
  },
});
const piConfig = path.join(dir, 'pi-config');
fs.mkdirSync(piConfig);
fs.writeFileSync(
  path.join(piConfig, 'models.json'),
  JSON.stringify({
    providers: {
      directds: {
        api: 'openai-completions',
        baseUrl: endpoint,
        apiKey: '$DEEPSEEK_API_KEY',
        models: [
          {
            id: flash,
            contextWindow: modelContext(flashModel),
            maxTokens: maximumOutput(flashModel),
            compat: { supportsDeveloperRole: false, supportsStore: false },
          },
        ],
      },
    },
  }),
);

const extra: NodeJS.ProcessEnv = {};
for (const p of providers) {
  const secret = vault.getSecret(p.apiKeyRef);
  if (!secret) throw Error('Missing provider ' + p.id);
  const name = p.id === 'deepseek' ? 'DEEPSEEK_API_KEY' : 'FRANKENSTEIN_COMPARE_API_KEY';
  extra[name] = secret;
  p.apiKeyRef = 'ENV://' + name;
}

function launch(client: string, cwd: string, dbDir: string, prompt: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: os.tmpdir(),
    LANG: 'en_US.UTF-8',
    PWD: cwd,
    DEEPSEEK_API_KEY: key ?? undefined,
    CI: '1',
    NO_COLOR: '1',
  };
  let bin: string, argv: string[];
  if (client === 'open') {
    bin = 'opencode';
    argv = ['run', '--dir', cwd, '--format', 'json', '-m', opModel, prompt];
    env.OPENCODE_CONFIG_CONTENT = openConfig;
    env.OPENCODE_DISABLE_AUTOUPDATE = '1';
    env.OPENCODE_DISABLE_MODELS_FETCH = '1';
    env.XDG_CONFIG_HOME = path.join(dir,'open-config');
    env.XDG_DATA_HOME = path.join(dir,'open-data');
  } else if (client === 'pi') {
    bin = pi;
    argv = [
      '--agent-dir',
      piConfig,
      '--offline',
      '--no-session',
      '--no-extensions',
      '--no-skills',
      '--no-mcp',
      '--mode',
      'json',
      '-p',
      '--provider',
      'directds',
      '--model',
      flash,
      prompt,
    ];
  } else {
    bin = path.join(root, 'node_modules/.bin/tsx');
    argv = [path.join(root, 'bin/frankenstein.ts'), 'run', prompt, '--workspace', cwd];
    Object.assign(env, extra, {
      FRANKENSTEIN_REQUIRE_MODEL_IDENTITY: '1',
      FRANKENSTEIN_DATA_DIR: dbDir,
      FRANKENSTEIN_DISABLE_KEYCHAIN: '1',
    });
  }
  const started = performance.now();
  const child = spawn(bin, argv, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: separateProcessGroup,
  });
  let logs = '',
    expired = false;
  const append = (chunk: Buffer) => {
    if (logs.length < 4_000_000) logs += chunk.toString();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  bindChildLifetime(child, undefined, 240000, () => {
    expired = true;
  });
  return new Promise<{ ms: number; code: number | null; logs: string; expired: boolean }>(
    (resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) =>
        resolve({ ms: Math.round(performance.now() - started), code, logs: vault.redact(logs), expired }),
      );
    },
  );
}

const results: Record<string, unknown>[] = [];
for (let round = 1; round <= repeats; round++)
  for (const name of names) {
    const scenario = cases[name];
    const base = path.join(dir, name + '-' + round);
    const initial = path.join(base, 'base');
    // A new-project task has no seed files. Give all clients the same
    // empty tracked baseline without adding a marker file to the prompt.
    fs.mkdirSync(initial, { recursive: true });
    for (const [file, content] of Object.entries(scenario.files)) {
      const dest = path.join(initial, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }
    const git = (...argv: string[]) =>
      execFileSync('git', [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        '-C',
        initial,
        ...argv,
      ]);
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Benchmark', '-c', 'user.email=bench@example.invalid', 'commit', '--allow-empty', '-qm', 'baseline');
    const dbDir = path.join(base, 'db');
    const db = new FrankensteinDatabase(dbDir, initial);
    db.saveProviders(providers);
    db.saveModels(models);
    db.saveRigSlots(slots);
    db.savePolicyRules(rules);
    db.saveSettings({ mode: 'frankenstein', activePermissionTier: 'turbo' });
    db.close();
    for (const client of clients) fs.cpSync(initial, path.join(base, client), { recursive: true });
    const runs = await Promise.all(
      clients.map((client) => launch(client, path.join(base, client), dbDir, scenario.prompt)),
    );
    for (const [i, client] of clients.entries()) {
      const { ms, code, logs, expired } = runs[i];
      const ws = path.join(base, client);
      const gradeResult = await grade(scenario, ws, dir, vault);
      const audit: Record<string, unknown> = {};
      if (client === 'frank') {
        const data = new FrankensteinDatabase(dbDir);
        const task = data.getTasks().find((t) => t.workspacePath === ws);
        audit.toolNames = task?.ledger
          .filter((e) => e.type === 'tool')
          .map((e) => e.detail.split(' · ')[0])
          .filter((n) => /^[a-z_]+$/.test(n));
        audit.userMessages = task?.stream.filter((s) => s.kind === 'user').length;
        audit.nodes = task?.runtime?.nodes.map((n) => ({
          owner: n.owner,
          status: n.status,
          files: n.files,
          dependencies: n.dependencies.length,
        }));
        audit.state = task?.runtime?.state;
        if(task?.runtime?.runId){
          const choice=data.runs.get<import('../../server/workspaceAction').WorkspaceAction>(task.runtime.runId,'workspaceAction');
          if(choice)audit.intent={action:choice.action,access:choice.access,inputs:choice.inputs,targets:choice.targets,verify:choice.verify};
        }
        audit.path = task?.runtime?.executionPath;
        audit.published = task?.delivery?.published;
        audit.operations = task?.runtime?.roleRequests?.map((r) =>
          r.operation.replace(/[a-f0-9-]{36}/gi, '[id]'),
        );
        audit.models = [...new Set(task?.ledger.filter((e) => e.type === 'usage').map((e) => e.modelId))];
        audit.verified = task?.delivery?.candidates.some(
          (c) => c.passed && c.evidence.some((e) => (e.kind === 'command' || e.kind === 'assertion') && e.ok),
        );
        audit.calls = task?.ledger.filter((e) => e.type === 'usage').length;
        audit.selected = task?.delivery?.mode;
        audit.roles = task?.runtime?.assignments;
        audit.unknownModel = task?.ledger.some((e) => e.identityUnconfirmed);
        data.close();
      } else {
        const events = logs.split('\n').flatMap((line) => {
          try {
            return [JSON.parse(line)];
          } catch {
            return [];
          }
        });
        const ok = new Set(
          events
            .filter((e) => e.type === 'tool_execution_end' && e.isError === false)
            .map((e) => e.toolCallId),
        );
        const commands = events
          .map((e) =>
            e.part?.state?.status === 'completed' && e.part.state.metadata?.exit === 0
              ? e.part.state.input?.command
              : ok.has(e.toolCallId)
                ? e.args?.command
                : undefined,
          )
          .filter(Boolean);
        audit.verified = scenario.test
          ? commands.some((cmd: string) => /node --test|python3? -m unittest|npm test|pytest/.test(cmd))
          : undefined;
        audit.calls = events.filter(
          (e) => e.type === 'step_finish' || (e.type === 'message_end' && e.message?.role === 'assistant'),
        ).length;
      }
      // Keep diagnostics private, without dumping model reasoning or config.
      if (client === 'frank') fs.writeFileSync(path.join(base, 'frank.log'), logs, { mode: 0o600 });
      else
        fs.writeFileSync(
          path.join(base, client + '.log'),
          logs
            .split('\n')
            .filter(
              (line) =>
                !line.startsWith('{') ||
                /^(tool_execution_start|tool_use|error|text)$/.test(
                  (() => {
                    try {
                      return JSON.parse(line).type;
                    } catch {
                      return '';
                    }
                  })(),
                ),
            )
            .join('\n'),
          { mode: 0o600 },
        );
      const row = {
        name,
        round,
        suite: scenario.suite ?? 'simple',
        client,
        ms,
        code,
        expired,
        ...gradeResult,
        ...audit,
        correct:
          gradeResult.correct &&
          code === 0 &&
          !expired &&
          (client !== 'frank' || (audit.state === 'Completed' && audit.published === true)),
      };
      results.push(row);
      console.log(JSON.stringify(row));
    }
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ ...manifest, results }, null, 2));
  }
