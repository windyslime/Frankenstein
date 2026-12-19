import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';

export function sha256(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

export function fingerprint(value: unknown) {
  return sha256(JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v))
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
    return v;
  }));
}

export function sources(extra: string[] = []) {
  const hashes: Record<string, string> = {};
  function read(file: string) {
    if (statSync(file).isDirectory()) {
      for (const entry of readdirSync(file, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) throw new Error('源码冻结不接受外部链接 ' + entry.name);
        if (entry.isDirectory() || /\.(?:tsx?|py|cjs|mjs|json|js)$/.test(entry.name)) read(path.join(file, entry.name));
      }
    } else hashes[file] = sha256(readFileSync(file));
  }
  for (const file of ['server', 'src/services', 'src/types', 'src/data', 'scripts/evaluation',
    'scripts/swe-verified', 'package.json', 'pnpm-lock.yaml', 'tsconfig.json', ...extra]) read(file);
  return hashes;
}

export function writeOnce(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

export function seal<T>(file: string, value: T) {
  writeOnce(file, { hash: fingerprint(value), value });
}

export function openSeal<T>(file: string): T {
  const { hash, value } = JSON.parse(readFileSync(file, 'utf8'));
  if (!hash || fingerprint(value) !== hash) throw new Error('记录摘要不匹配 ' + path.basename(file));
  return value as T;
}
