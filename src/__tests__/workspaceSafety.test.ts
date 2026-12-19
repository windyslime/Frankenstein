// @vitest-environment node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { it, expect } from 'vitest';
import { Snapshots, workspaceRevision } from '../../server/snapshots';
import { applyUnifiedPatchToWorkspace, createRepoArenaSandbox, getRepoUnifiedDiff,
  promoteSandboxPatchToWorkspace, scrubRepoSandboxArtifacts } from '../../server/repoArena';

it('never cleans user files, including dirty staged, untracked and scratch files on failed or successful publication', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arena-user-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const file = (name: string) => path.join(root, name);
  try {
    git('init', '-q');
    fs.writeFileSync(file('a.txt'), 'original');
    fs.writeFileSync(file('b.txt'), 'before');
    git('add', '.');
    git('-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    const winner = createRepoArenaSandbox(root);
    try {
      fs.writeFileSync(path.join(winner.sandboxDir, 'a.txt'), 'winner');
      fs.writeFileSync(file('b.txt'), 'staged');
      git('add', 'b.txt');
      fs.writeFileSync(file('b.txt'), 'uncommitted');
      fs.mkdirSync(file('scratch'));
      fs.writeFileSync(file('scratch/progress'), 'keep');
      fs.writeFileSync(file('repro_user.py'), 'keep');
      const index = git('ls-files', '--stage');
      scrubRepoSandboxArtifacts(root);
      const expected = getRepoUnifiedDiff(root);
      expect(expected).toContain('repro_user.py');
      expect(applyUnifiedPatchToWorkspace('not a patch', root).ok).toBe(false);
      fs.writeFileSync(file('a.txt'), 'concurrent');
      expect(promoteSandboxPatchToWorkspace(winner.sandboxDir, root, expected).ok).toBe(false);
      expect(fs.readFileSync(file('a.txt'), 'utf8')).toBe('concurrent');
      fs.writeFileSync(file('a.txt'), 'original');
      expect(promoteSandboxPatchToWorkspace(winner.sandboxDir, root, expected)).toEqual({ ok: true });
      expect(fs.readFileSync(file('a.txt'), 'utf8')).toBe('winner');
      expect(fs.readFileSync(file('b.txt'), 'utf8')).toBe('uncommitted');
      expect(fs.readFileSync(file('scratch/progress'), 'utf8')).toBe('keep');
      expect(fs.readFileSync(file('repro_user.py'), 'utf8')).toBe('keep');
      expect(git('ls-files', '--stage')).toBe(index);
    } finally { winner.cleanup(); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('invalidates a whole candidate when an untouched dependency changes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-revision-'));
  fs.writeFileSync(path.join(root, 'config'), '1');
  const rev = workspaceRevision(root);
  const pool = new Snapshots(root, rev);
  try {
    const candidate = pool.fork();
    fs.writeFileSync(path.join(candidate, 'index.js'), '1');
    fs.writeFileSync(path.join(root, 'config'), '2');
    expect(() => pool.publish(candidate)).toThrow(/变更/);
    expect(() => new Snapshots(root, rev)).toThrow(/变更/);
    expect(fs.existsSync(path.join(root, 'index.js'))).toBe(false);
  } finally {
    pool.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('checks stage names, archived contents and file modes before completing interrupted publication', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'stage-files-'));
  fs.writeFileSync(path.join(root,'a'),'initial');
  const pool=new Snapshots(root);
  try {
    const dir=pool.fork();
    fs.writeFileSync(path.join(dir,'a'),'winner',{mode:0o644});
    fs.chmodSync(path.join(dir,'a'),0o444);
    fs.mkdirSync(path.join(dir,'nested'));
    fs.writeFileSync(path.join(dir,'nested','z'),'second',{mode:0o600});
    const archive=pool.archive(dir);
    const plan=pool.publicationPlan(dir);
    const [first,second]=plan.files;
    const bad=structuredClone(plan);
    bad.files[1].temp=first.temp;
    expect(()=>pool.publish(dir,bad)).toThrow(/临时发布/);
    expect(workspaceRevision(root)).toBe(plan.base);
    fs.copyFileSync(path.join(dir,first.name),path.join(root,first.name));
    fs.mkdirSync(path.dirname(path.join(root,second.name)));
    fs.writeFileSync(path.join(root,second.temp),'do not remove');
    const unexpected=workspaceRevision(root);
    expect(()=>Snapshots.finishPublication(root,plan,archive)).toThrow(/临时文件/);
    expect(workspaceRevision(root)).toBe(unexpected);
    fs.copyFileSync(path.join(dir,second.name),path.join(root,second.temp));
    const pending=workspaceRevision(root);
    const corrupt=structuredClone(archive);
    corrupt[1].bytes=Buffer.from('bad').toString('base64');
    expect(()=>Snapshots.finishPublication(root,plan,corrupt)).toThrow(/不一致/);
    expect(workspaceRevision(root)).toBe(pending);
    Snapshots.finishPublication(root,plan,archive);
    expect(workspaceRevision(root)).toBe(plan.revision);
    expect(fs.statSync(path.join(root,'a')).mode & 0o777).toBe(0o444);
    expect(fs.existsSync(path.join(root,second.temp))).toBe(false);
    Snapshots.finishPublication(root,plan,archive);
    expect(workspaceRevision(root)).toBe(plan.revision);
  } finally {pool.close();fs.rmSync(root,{recursive:true,force:true});}
});
