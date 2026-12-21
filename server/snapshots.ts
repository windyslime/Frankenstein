import { RunFailure } from './failures';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeSnapshotDiff } from './workspace';

import { skipSnapshotEntry } from './fileScope';
export { skipSnapshotEntry };
const skip = skipSnapshotEntry;

// Hash paths, modes and complete bytes, including dirty and untracked files.
// The inspection preview intentionally truncates and is not a revision identifier.
export function workspaceRevision(root: string, recordPath?: (relative: string) => void) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  function walk(dir: string) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (skip(name)) continue;
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) { walk(file); continue; }
      if (!stat.isFile()) continue;
      const relative = path.relative(root, file);
      recordPath?.(relative);
      hash.update(JSON.stringify([relative, stat.mode & 0o777, stat.size]));
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        let bytes: number;
        while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, bytes));
      } finally { fs.closeSync(fd); }
    }
  }
  walk(root);
  return hash.digest('hex');
}

export function safePath(root: string, name: string) {
  if (!name || name.includes('\0') || path.isAbsolute(name) || name.includes('\\') ||
      name.split('/').includes('..') || /^[a-z]:/i.test(name)) return false;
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
    (left.mode & 0o777) === (right.mode & 0o777) &&
    fs.readFileSync(a).equals(fs.readFileSync(b))
  );
}

export interface ArchivedFile { path: string; bytes: string; mode: number }
export interface PublicationPlan {
  base: string;
  revision: string;
  files: { name:string; temp:string; before:string|null; after:string }[];
}

function validatePublication(workspace:string, plan:PublicationPlan) {
  const paths=new Set<string>();
  for (const {name,temp} of plan.files) {
    if (path.posix.normalize(name)!==name || path.posix.normalize(temp)!==temp || !safePath(workspace,name) ||
        !safePath(workspace,temp) || path.dirname(temp)!==path.dirname(name) ||
        !/^\.frank-stage-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(path.basename(temp)) ||
        name===temp || paths.has(name) || paths.has(temp)) throw new RunFailure('conflict', '临时发布记录不合法');
    paths.add(name);
    paths.add(temp);
  }
}

function fileIdentity(root:string, name:string) {
  if (!safePath(root,name)) throw new RunFailure('conflict', '发布路径不安全 '+name);
  const file=path.join(root,name);
  const stat=fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat) return null;
  if (!stat.isFile()) throw new RunFailure('conflict', '发布对象不是普通文件 '+name);
  const fd=fs.openSync(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const hash=createHash('sha256').update(String(stat.mode & 0o777)+'\n');
    const buffer=Buffer.allocUnsafe(128*1024);
    let bytes:number;
    while ((bytes=fs.readSync(fd,buffer,0,buffer.length,null))) hash.update(buffer.subarray(0,bytes));
    return hash.digest('hex');
  } finally {fs.closeSync(fd);}
}

const maxArchiveBytes = 64 * 1024 * 1024;

function changes(base: string, candidate: string) {
  const paths: string[] = [];
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else {
        // The model, frozen plan, archive and allowed-file list use '/' even
        // when the underlying filesystem uses Windows path separators.
        const rel = path.relative(candidate, file).split(path.sep).join('/');
        if (!entry.isFile()) throw new RunFailure('conflict', '不支持的候选文件类型 ' + rel);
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
  readonly revision: string;
  constructor(private readonly workspace: string, expectedRevision?: string) {
    try {
      if (!path.relative(workspace, this.temp).startsWith('..' + path.sep))
        throw new RunFailure('conflict', '临时目录不能位于工作区内');
      copy(workspace, this.base);
      this.revision = workspaceRevision(this.base);
      if (expectedRevision && this.revision !== expectedRevision)
        throw new RunFailure('conflict', '工作区已变更，请重新核对需求与基线');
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

  subset(from:string,paths:string[]) {
    const dir=path.join(this.temp,randomUUID());
    fs.mkdirSync(dir,{mode:0o700});
    for(const name of new Set(paths)){
      if(!safePath(from,name)||!safePath(dir,name)||name!==path.posix.normalize(name))
        throw new RunFailure('permission','交付资源路径非法');
      const source=path.join(from,name);
      const stat=fs.lstatSync(source,{throwIfNoEntry:false});
      if(!stat)continue;
      if(!stat.isFile())throw new RunFailure('permission','交付资源必须是已授权的普通文件');
      const target=path.join(dir,name);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.copyFileSync(source,target,fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target,stat.mode & 0o777);
    }
    return dir;
  }

  preserves(dir:string,name:string) {
    return safePath(this.base,name)&&safePath(dir,name)&&this.wasPresent(name)&&
      equal(path.join(this.base,name),path.join(dir,name));
  }

  changedPaths(dir: string, base = this.base) { return changes(base, dir); }

  archive(dir: string, previous:ArchivedFile[]=[]): ArchivedFile[] {
    // Re-check inherited paths in the new fork. A resumed wave may have a
    // published candidate as its base, while the archive must remain usable
    // against the original, frozen workspace.
    let total = 0;
    const names=new Set([...previous.map(f=>f.path), ...changes(this.base,dir)]);
    return [...names].sort().map(name => {
      const file = path.join(dir, name);
      if (!safePath(dir, name)) throw new RunFailure('conflict', '检查点包含越界文件');
      const stat = fs.lstatSync(file);
      total += stat.size;
      if (total > maxArchiveBytes) throw new RunFailure('conflict', '本轮变更超过检查点存储上限，未发布');
      return { path: name, bytes: fs.readFileSync(file).toString('base64'), mode: stat.mode & 0o777 };
    });
  }

  restore(files: ArchivedFile[], expected: string, staged: string[] = [], base = this.base) {
    const dir=this.forkWithPatch(files,base,staged);
    if (workspaceRevision(dir) !== expected) throw new RunFailure('conflict', '恢复后的候选版本不一致');
    return dir;
  }

  forkWithPatch(files:ArchivedFile[],base=this.base,staged:string[]=[]) {
    const dir = this.fork(base);
    for (const name of staged) {
      if (!safePath(dir,name)) throw new RunFailure('conflict', '临时发布路径无效');
      fs.unlinkSync(path.join(dir,name));
    }
    let total = 0;
    for (const entry of files) {
      if (!safePath(dir, entry.path) || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777)
        throw new RunFailure('conflict', '检查点文件路径或权限非法');
      const bytes = Buffer.from(entry.bytes, 'base64');
      total += bytes.length;
      if (total > maxArchiveBytes) throw new RunFailure('conflict', '检查点过大');
      const dest = path.join(dir, entry.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // The fork may already contain a read-only version of the file.
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
      fs.writeFileSync(dest, bytes, { flag: 'wx' });
      fs.chmodSync(dest, entry.mode);
    }
    return dir;
  }

  merge(a: string, b: string, base = this.base) {
    const first = new Set(changes(base, a));
    const second = changes(base, b);
    const conflicts = second.filter((f) => first.has(f));
    if (conflicts.length) throw new RunFailure('implementation', '候选修改冲突 ' + conflicts.join('、'), true);
    const merged = this.fork(a);
    for (const f of second) fs.cpSync(path.join(b, f), path.join(merged, f));
    return merged;
  }

  /** Assemble an input tree from already scoped, disjoint node deltas.
   * Only changed files are copied. A node's inherited siblings never travel
   * with it, even when several nodes share an ancestor. */
  compose(base: string, deltas: {dir:string; files:readonly string[]}[]) {
    const destination = this.fork(base);
    const seen = new Set<string>();
    for (const delta of deltas) for (const file of delta.files) {
      const key = file.normalize('NFC').toLowerCase();
      if (seen.has(key) || !safePath(delta.dir,file) || !safePath(destination,file) ||
          path.posix.normalize(file) !== file || !fs.lstatSync(path.join(delta.dir,file)).isFile())
        throw new RunFailure('conflict','节点合并的文件无效或重复 ' + file);
      seen.add(key);
      const dest = path.join(destination,file);
      fs.mkdirSync(path.dirname(dest), {recursive:true});
      fs.copyFileSync(path.join(delta.dir,file),dest,fs.constants.COPYFILE_FICLONE);
    }
    return destination;
  }

  wasPresent(file: string) {
    return safePath(this.base, file) && fs.existsSync(path.join(this.base, file));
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

  publicationPlan(dir: string):PublicationPlan {
    return { base:this.revision,revision:workspaceRevision(dir),files:changes(this.base,dir).map(name=>({
      name, temp:path.posix.join(path.posix.dirname(name),'.frank-stage-'+randomUUID()),
      before:fileIdentity(this.base,name),after:fileIdentity(dir,name)!,
    })) };
  }

  // A process may die after any rename. Reconstruct the exact candidate
  // offline first, then finish only the files whose preimages still match.
  static finishPublication(workspace:string, plan:PublicationPlan, archive:ArchivedFile[]) {
    validatePublication(workspace,plan);
    const observed=workspaceRevision(workspace);
    if (observed===plan.revision) return;
    const staged:string[]=[];
    for (const f of plan.files) {
      const now=fileIdentity(workspace,f.name);
      if (now!==f.before && now!==f.after) throw new RunFailure('conflict', '工作区已变更，未修复 '+f.name);
      const tmp=fileIdentity(workspace,f.temp);
      if (tmp!==null) {
        if (tmp!==f.after) throw new RunFailure('conflict', '临时文件无法核对，保留现场 '+f.temp);
        staged.push(f.temp);
      }
    }
    const pool=new Snapshots(workspace,observed);
    try {
      // Even an edit in an unrelated file changes the projected tree.
      const candidate=pool.restore(archive,plan.revision,staged);
      if (plan.files.some(f=>fileIdentity(candidate,f.name)!==f.after) ||
          pool.changedPaths(candidate).some(name=>!plan.files.some(f=>f.name===name)))
        throw new RunFailure('conflict', '候选发布清单与归档不一致');
      if (workspaceRevision(workspace)!==observed) throw new RunFailure('conflict', '工作区已变更，请重新核对');
      // The only files eligible for cleanup are exact, randomly named
      // staging files from this same operation. Retain unexpected bytes.
      for (const name of staged) {
        if (fileIdentity(workspace,name)!==fileIdentity(pool.base,name)) throw new RunFailure('conflict', '临时文件已变化');
        fs.unlinkSync(path.join(workspace,name));
        fs.unlinkSync(path.join(pool.base,name));
      }
      pool.publish(candidate,plan,workspaceRevision(pool.base));
      if (workspaceRevision(workspace)!==plan.revision) throw new RunFailure('conflict', '发布后的完整工作区版本不一致');
    } finally {pool.close();}
  }

  publish(dir: string, plan=this.publicationPlan(dir), baseRevision=this.revision) {
    validatePublication(this.workspace,plan);
    if (workspaceRevision(this.workspace) !== baseRevision)
      throw new RunFailure('conflict', '工作区已变更，原验证证据失效，未覆盖任何文件');
    if (workspaceRevision(dir)!==plan.revision) throw new RunFailure('conflict', '发布中的候选已变化');
    const files = changes(this.base, dir);
    const intents = new Map(plan.files.map(f=>[f.name,f]));
    for (const name of files) {
      const intent=intents.get(name);
      if (!intent || !safePath(this.workspace,intent.temp) ||
          fileIdentity(this.base,name)!==intent.before || fileIdentity(dir,name)!==intent.after)
        throw new RunFailure('conflict', '发布版本不一致 '+name);
    }
    const check = (f: string) => {
      if (!safePath(this.workspace, f) || !equal(path.join(this.base, f), path.join(this.workspace, f)))
        throw new RunFailure('conflict', '工作区已变更，未覆盖 ' + f);
    };
    files.forEach(check);
    const written: string[] = [];
    try {
      for (const f of files) {
        const target = path.join(this.workspace, f);
        check(f);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const record = intents.get(f)!;
        const tmp = path.join(this.workspace,record.temp);
        let created=false;
        try {
          fs.copyFileSync(path.join(dir, f), tmp, fs.constants.COPYFILE_EXCL);
          created=true;
          fs.chmodSync(tmp,fs.statSync(path.join(dir,f)).mode & 0o777);
          if (fileIdentity(this.workspace,record.temp)!==record.after) throw new RunFailure('conflict', '临时文件摘要不匹配');
          check(f);
          if (fs.existsSync(path.join(this.base, f))) fs.renameSync(tmp, target);
          else fs.linkSync(tmp, target);
          written.push(f);
        } finally {
          if (created && fileIdentity(this.workspace,record.temp)===record.after) fs.rmSync(tmp, { force: true });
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
