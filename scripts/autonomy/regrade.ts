// Re-evaluate submitted files offline. stdout is a new receipt, leaving the
// original receipt, model calls, elapsed time and submitted trees untouched.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SecretVault } from '../../server/keychain';
import { cases } from './cases';
import { grade } from './grade';
import { report } from './report';

const [file, ...names] = process.argv.slice(2);
if (!file || !names.length || process.platform !== 'darwin')
  throw Error('On macOS pass a matched results.json and case names');
const batch = JSON.parse(readFileSync(file, 'utf8')) as Parameters<typeof report>[0][number];
report([batch]);
if (!names.every((n) => batch.cases.some((c) => c.name === n))) throw Error('Unknown case');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'frankenstein-regrade-'));
try {
  const vault = new SecretVault(scratch);
  for (const result of batch.results) {
    if (!names.includes(result.name)) continue;
    const workspace = path.join(path.dirname(file), result.name + '-' + result.round, result.client);
    const next = await grade(cases[result.name], workspace, scratch, vault);
    // A revised count of executed tests must not conceal different files,
    // changed behavior, test outcomes or a new exit code.
    const original = result as typeof result & Partial<typeof next>;
    for (const key of [
      'files',
      'scope',
      'passed',
      'count',
      'testExit',
      'catchesOriginal',
      'linked',
    ] as const) {
      if (!isDeepStrictEqual(next[key], original[key]))
        throw Error('Changed ' + key + ' for ' + result.name + ' ' + result.client);
    }
    const correct =
      next.correct &&
      result.code === 0 &&
      !result.expired &&
      (result.client !== 'frank' || (result.state === 'Completed' && result.published === true));
    Object.assign(result, next, { correct });
  }
  report([batch]);
  console.log(JSON.stringify(batch));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
