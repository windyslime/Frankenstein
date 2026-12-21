import { packager } from '@electron/packager';
import { build as bundle } from 'esbuild';
import { build as buildUI } from 'vite';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeAssets } from './assets.mjs';
import { checkMac } from './check.mjs';
import { checkChannel } from './cli-smoke.mjs';
import { checkDesktop } from './desktop-smoke.mjs';
import { inventory } from './dependencies.mjs';
import { checkDependencies } from './check-dependencies.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const { version } = readJSON('package.json');
const electronVersion = readJSON('node_modules/electron/package.json').version;
const name = 'Frankenstein Beta';
const id = 'app.frankenstein.desktop.beta';
const mode = process.argv[2] || 'release';
if (!['release', '--stage-only', '--verify-mac'].includes(mode) || process.argv.length > 3)
  throw Error('Usage: node packaging/build.mjs [--stage-only|--verify-mac]');
const destination = path.resolve('release', version + '-beta');
if (mode === 'release' && fs.existsSync(destination)) throw Error('Refusing to replace ' + destination);
const cache = path.resolve('.release-work', 'cache');
fs.mkdirSync(cache, { recursive: true });
const work = fs.mkdtempSync(path.resolve('.release-work', 'beta-' + version + '-'));
console.log('BUILD_DIR=' + path.relative(root, work));
const staging = path.join(work, 'app');
const output = path.join(work, 'installers');
const assets = path.join(work, 'assets');
const run = (bin, args, opts = {}) => execFileSync(bin, args, { stdio: 'inherit', ...opts });
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const define = { __FRANKENSTEIN_BETA__: 'true' };
const base = 'Frankenstein-' + version + '-beta';
const mac = base + '-macOS-universal.pkg';
const win = base + '-Windows-x64.exe';

function runtime(target) {
  const file = 'electron-v' + electronVersion + '-' + target + '.zip';
  const zip = path.join(cache, file);
  if (!fs.existsSync(zip)) {
    run('curl', ['-fsSL', '--retry', '2', '-o', zip + '.part',
      'https://github.com/electron/electron/releases/download/v' + electronVersion + '/' + file]);
    fs.renameSync(zip + '.part', zip);
  }
  if (digest(zip) !== readJSON('node_modules/electron/checksums.json')[file]) {
    throw new Error('Electron checksum mismatch: ' + file);
  }
}

// Only copy files needed at runtime, never the project root or an existing dist.
async function stage() {
  fs.mkdirSync(path.join(staging, 'electron'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'package.json'), JSON.stringify({
    name: 'frankenstein-beta', productName: name, version, type: 'module', main: 'electron/start.cjs',
  }));
  for (const file of ['start.cjs', 'main.mjs', 'preload.cjs', 'windowGuards.mjs', 'embedded.mjs']) {
    fs.copyFileSync('electron/' + file, path.join(staging, 'electron', file));
  }
  const host=await bundle({
    metafile:true,
    entryPoints: { index: 'server/index.ts', diagnostics: 'server/diagnostics.ts', cli: 'bin/frankenstein.ts' },
    outdir: path.join(staging, 'server'),
    outExtension: { '.js': '.mjs' },
    platform: 'node', format: 'esm', target: 'node22', bundle: true,
    define: { ...define, 'process.env.NODE_ENV': '"production"' }, minifySyntax: true,
  });
  fs.copyFileSync('server/piWorker.mjs', path.join(staging, 'server/piWorker.mjs'));
  fs.copyFileSync('server/schemaMcp.mjs', path.join(staging, 'server/schemaMcp.mjs'));
  const skill = 'server/skills/trace-contract/SKILL.md';
  fs.mkdirSync(path.dirname(path.join(staging, skill)), { recursive: true });
  fs.copyFileSync(skill, path.join(staging, skill));
  fs.copyFileSync('server/electronPageProbe.cjs', path.join(staging, 'server/electronPageProbe.cjs'));
  fs.copyFileSync('server/motionProbe.cjs', path.join(staging, 'server/motionProbe.cjs'));
  const web=await buildUI({
    define, mode: 'beta', envFile: false, publicDir: false,
    build: { outDir: path.join(staging, 'dist'), sourcemap: false },
  });
  inventory(staging,host,web);
  console.log(JSON.stringify(checkDependencies(staging)));
  fs.copyFileSync('public/favicon.svg', path.join(staging, 'dist/favicon.svg'));
  fs.cpSync('public/model-credits', path.join(staging, 'dist/model-credits'), { recursive: true });
  for (const file of fs.readdirSync(staging, { recursive: true })) {
    if (!/\.(m?js|cjs|html|json|css|md|svg)$/.test(file)) continue;
    const content = fs.readFileSync(path.join(staging, file), 'utf8');
    if (/https:\/\/(api\.(anthropic|openai|deepseek|minimaxi)\.com|open\.bigmodel\.cn|dashscope\.aliyuncs\.com)|workbuddy-gateway:|deepseek:deepseek-flash|gpt-5-2-codex|claude-opus-4-6|claude-3-5-sonnet-latest|sk-[a-zA-Z0-9_-]{24,}|\/Users\/[^/\s]+\//.test(content)) {
      throw new Error('Unexpected development configuration in ' + file);
    }
  }
}

async function desktop(platform, arch) {
  const [folder] = await packager({
    name, platform, arch, appBundleId: id, appVersion: version, electronVersion,
    electronZipDir: cache, dir: staging, out: path.join(work, 'desktop'),
    asar: true, prune: false, overwrite: true, icon: path.join(assets, platform === 'darwin' ? 'app.icns' : 'app.ico'),
    win32metadata: { CompanyName: 'Frankenstein', FileDescription: name },
  });
  return folder;
}

async function buildMac() {
  runtime('darwin-arm64');
  runtime('darwin-x64');
  const folder = await desktop('darwin', 'universal');
  const app = path.join(folder, name + '.app');
  for (const file of ['LICENSE', 'LICENSES.chromium.html']) {
    fs.copyFileSync(path.join(folder, file), path.join(app, 'Contents/Resources', file));
  }
  run('codesign', ['--force', '--deep', '--sign', '-', app]);
  run('codesign', ['--verify', '--deep', '--strict', app]);
  const executable = path.join(app, 'Contents/MacOS', name);
  console.log(JSON.stringify(await checkMac(executable)));
  console.log(JSON.stringify(await checkChannel(executable)));
  run(process.execPath,['scripts/qa/interruptionCheck.mjs',executable],{timeout:90000});
  if (mode === '--verify-mac') return;
  const component = path.join(work, 'desktop.pkg');
  run('pkgbuild', ['--component', app, '--install-location', '/Applications', '--identifier', id,
    '--version', version, component]);
  const xml = fs.readFileSync('packaging/mac/distribution.xml', 'utf8').replaceAll('@VERSION@', version);
  const distribution = path.join(work, 'distribution.xml');
  fs.writeFileSync(distribution, xml);
  run('productbuild', ['--distribution', distribution, '--package-path', work,
    '--resources', 'packaging/mac/resources', path.join(output, mac)]);
}

async function buildWindows() {
  runtime('win32-x64');
  const folder = await desktop('win32', 'x64');
  // Remove only installed files. Never recursively delete an installation directory.
  const removal = fs.readdirSync(folder, { recursive: true }).reverse().map(file => {
    const command = fs.statSync(path.join(folder, file)).isDirectory() ? 'RMDir' : 'Delete';
    return command + ' "$INSTDIR\\' + file.replaceAll('/', '\\') + '"';
  });
  fs.writeFileSync(path.join(assets, 'remove-files.nsh'), removal.join('\n'));
  run(process.env.MAKENSIS || 'makensis', ['-WX', '-V2', '-DAPPDIR=' + folder, '-DASSETS=' + assets,
    '-DVERSION=' + version, '-DOUTPUT=' + path.join(output, win), 'packaging/windows/setup.nsi']);
}

fs.mkdirSync(output, { recursive: true });
await stage();
if (mode !== '--stage-only') {
  console.log(JSON.stringify(await checkDesktop(staging)));
  makeAssets(assets);
  await buildMac();
}
if (mode === 'release') {
  await buildWindows();
  for (const file of ['dependencies.json','THIRD-PARTY-NOTICES.txt']) {
    fs.copyFileSync(path.join(staging,file), path.join(output,file));
  }
  fs.copyFileSync('packaging/README.md',path.join(output,'README.md'));
  fs.writeFileSync(path.join(output, 'SHA256SUMS.txt'),
    [mac, win, 'dependencies.json', 'THIRD-PARTY-NOTICES.txt','README.md']
      .map(file => digest(path.join(output, file)) + '  ' + file + '\n').join(''));
  fs.mkdirSync('release', { recursive: true });
  fs.renameSync(output, destination);
}
