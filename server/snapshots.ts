import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeSnapshotDiff } from './workspace';

const excluded = new Set([
  '.git',
  '.swe-pro',
  'node_modules',
  '.next',
  '.turbo',
  'coverage',
  'scratch',
  '.DS_Store',
]);
const skip = (name: string) => excluded.has(name) || /^\.env($|\.)|\.db(-wal|-shm)?$/.test(name);

export function safePath(root: string, name: string) {
  const rel = path.relative(root, path.resolve(root, name));
  if (path.isAbsolute(rel)) return false;
  let current = root;
  for (const part of rel.split(path.sep)) {
    if (part === '..' || skip(part)) return false;
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  return true;
}

function copy(from: string, to: string) {
  fs.cpSync(from, to, {
    recursive: true,
    mode: fs.constants.COPYFILE_FICLONE,
    filter: (src) => {
      if (src !== from && skip(path.basename(src))) return false;
      const stat = fs.lstatSync(src);
      return stat.isFile() || stat.isDirectory();
    },
  });
}

function equal(a: string, b: string) {
  const left = fs.lstatSync(a, { throwIfNoEntry: false });
  const right = fs.lstatSync(b, { throwIfNoEntry: false });
  if (!left || !right) return !left && !right;
  return (
    left.isFile() &&
    right.isFile() &&
    left.size === right.size &&
    fs.readFileSync(a).equals(fs.readFileSync(b))
  );
}

function changes(base: string, candidate: string) {
  const paths: string[] = [];
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        const rel = path.relative(candidate, file);
        if (!entry.isFile()) throw new Error('不支持的候选文件类型 ' + rel);
        if (!equal(path.join(base, rel), file)) paths.push(rel);
      }
    }
  }
  walk(candidate);
  return paths.sort();
}

// Candidates have file tools only. Commands run on a disposable verification copy.
// Deletions, links and generated test artifacts are never promoted.
export class Snapshots {
  private readonly temp = fs.mkdtempSync(path.join(os.tmpdir(), 'frankenstein-'));
  private readonly base = path.join(this.temp, 'base');
  constructor(private readonly workspace: string) {
    try {
      if (!path.relative(workspace, this.temp).startsWith('..' + path.sep))
        throw new Error('临时目录不能位于工作区内');
      copy(workspace, this.base);
    } catch (err) {
      this.close();
      throw err;
    }
  }

  fork(source = this.base) {
    const dir = path.join(this.temp, randomUUID());
    copy(source, dir);
    return dir;
  }

  merge(a: string, b: string) {
    const first = new Set(changes(this.base, a));
    const second = changes(this.base, b);
    const conflicts = second.filter((f) => first.has(f) && !equal(path.join(a, f), path.join(b, f)));
    if (conflicts.length) throw new Error('候选修改冲突 ' + conflicts.join('、'));
    const merged = this.fork(a);
    for (const f of second) fs.cpSync(path.join(b, f), path.join(merged, f));
    return merged;
  }

  diff(dir: string) {
    const files = changes(this.base, dir);
    const read = (root: string) => {
      const map = new Map<string, string>();
      for (const f of files) {
        const full = path.join(root, f);
        if (fs.existsSync(full)) map.set(f, fs.readFileSync(full, 'utf8'));
      }
      return map;
    };
    return computeSnapshotDiff(read(this.base), read(dir), files.length);
  }

  publish(dir: string) {
    const files = changes(this.base, dir);
    const check = (f: string) => {
      if (!safePath(this.workspace, f) || !equal(path.join(this.base, f), path.join(this.workspace, f)))
        throw new Error('工作区已变更，未覆盖 ' + f);
    };
    files.forEach(check);
    const written: string[] = [];
    try {
      for (const f of files) {
        const target = path.join(this.workspace, f);
        check(f);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const tmp = target + '.' + randomUUID();
        try {
          fs.copyFileSync(path.join(dir, f), tmp, fs.constants.COPYFILE_EXCL);
          check(f);
          if (fs.existsSync(path.join(this.base, f))) fs.renameSync(tmp, target);
          else fs.linkSync(tmp, target);
          written.push(f);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
      }
    } catch (err) {
      for (const f of written.reverse()) {
        const target = path.join(this.workspace, f);
        if (!safePath(this.workspace, f) || !equal(target, path.join(dir, f))) continue;
        const prior = path.join(this.base, f);
        if (fs.existsSync(prior)) fs.copyFileSync(prior, target);
        else fs.unlinkSync(target);
      }
      throw err;
    }
  }

  close() {
    fs.rmSync(this.temp, { recursive: true, force: true });
  }
}
