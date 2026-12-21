// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { WorkspaceChanges } from '../../server/workspace';
import { SecretVault } from '../../server/keychain';
import { allowedCall } from '../../server/protocol';
import { executeAgentTool, getToolsForRole } from '../../server/tools';

it('sends deeply nested command edits and subsequent repairs to verification in clean repositories', () => {
  const root = mkdtempSync(join(tmpdir(), 'frank-command-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  const file = 'lib/a/b/c/d/e/f/parser.py';
  try {
    git('init', '-q');
    mkdirSync(join(root, 'lib/a/b/c/d/e/f'), { recursive: true });
    writeFileSync(join(root, file), 'before\n');
    git('add', '.');
    git('-c', 'user.name=test', '-c', 'user.email=example@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    const changes = new WorkspaceChanges(root);
    writeFileSync(join(root, file), 'after\n');
    expect(changes.compare().diffs).toMatchObject([{ path: file, additions: 1, deletions: 1 }]);
    changes.beginRepair();
    expect(changes.compare().changed).toBe(false);
    writeFileSync(join(root, file), 'fixed\n');
    expect(changes.compare().changed).toBe(true);
    writeFileSync(join(root, file), 'before\n');
    expect(changes.compare().diffs).toHaveLength(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('inserts replacement source verbatim even if it contains JS substitution sequences', async () => {
  const root = mkdtempSync(join(tmpdir(), 'frank-edit-'));
  const replacement = "re.match(r'^foo$', name) # $& $$ $`";
  try {
    const path = join(root, 'parser.py');
    writeFileSync(path, 'prefix\nold\nsuffix');
    const result = await executeAgentTool({
      id: 'edit', name: 'edit_file', arguments: { path: 'parser.py', target: 'old', replacement },
    }, {
      workspacePath: root, mode: 'frankenstein', roleTitle: '执行', modelName: 'mock',
      activeTier: 'turbo', rules: [], taskApprovedResources: new Set(), touchedFiles: new Set(),
      vault: new SecretVault(root), signal: new AbortController().signal,
      requestPermission: async () => false,
    });
    expect(result.status).toBe('done');
    expect(readFileSync(path, 'utf8')).toBe('prefix\n' + replacement + '\nsuffix');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('preserves the inherited Linux toolchain path without changing native desktop shell modes', async () => {
  const { commandShellArgs } = await import('../../server/policy');
  expect(commandShellArgs('go test ./...', 'linux')).toEqual(['-c', 'go test ./...']);
  expect(commandShellArgs('go test ./...', 'darwin')).toEqual(['-lc', 'go test ./...']);
  expect(commandShellArgs('go test ./...', 'win32')).toEqual(['/c', 'go test ./...']);
});

it('permits slow compiler runs only when the host explicitly enables long commands', async () => {
  const { commandTimeout } = await import('../../server/tools');
  expect(commandTimeout(undefined, false)).toBe(25000);
  expect(commandTimeout(120000, false)).toBe(60000);
  expect(commandTimeout(undefined, true)).toBe(180000);
  expect(commandTimeout(400000, true)).toBe(400000);
  expect(commandTimeout(9999999, true)).toBe(600000);
  expect(commandTimeout(-1, true)).toBe(1000);
});

it('requires a workspace approval for host edits even with a stale plan override', async () => {
  const { FRANKENSTEIN_HOST_ROOT } = await import('../../server/tools');
  const root = mkdtempSync(join(tmpdir(), 'frank-host-'));
  try {
    const requested: string[] = [];
    const ctx = {
      workspacePath: root, publicationRoot: FRANKENSTEIN_HOST_ROOT, mode: 'frankenstein' as const,
      roleTitle: '执行', modelName: 'mock', activeTier: 'sandbox' as const, rules: [],
      taskApprovedResources: new Set<string>(), touchedFiles: new Set<string>(),
      vault: new SecretVault(root), signal: new AbortController().signal, allowHostRepoEdits: true,
      requestPermission: async ({ approvalKey }: { approvalKey?: string }) => {
        requested.push(approvalKey ?? '');
        return false;
      },
    };
    const call = { id: 'host', name: 'write_file', arguments: { path: 'package.json', content: 'Frankenstein' } };
    expect((await executeAgentTool(call, ctx)).status).toBe('blocked');
    expect(requested).toEqual(['write:package.json']);
    ctx.taskApprovedResources.add('write:package.json');
    expect((await executeAgentTool(call, ctx)).status).toBe('done');
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe('Frankenstein');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('applies one batch against original bytes, preserving CRLF and a single permission and recovery boundary',async()=>{
  const root=mkdtempSync(join(tmpdir(),'frank-batch-'));
  try{
    const name='palette.js';
    const file=join(root,name);
    const original='\ufeffa\r\nα\r\nb\r\nc\r\n';
    writeFileSync(file,original);
    const writes:string[]=[];
    const touchedFiles=new Set<string>();
    const ctx={
      workspacePath:root,mode:'frankenstein' as const,roleTitle:'执行',modelName:'mock',
      activeTier:'turbo' as const,rules:[],taskApprovedResources:new Set<string>(),touchedFiles,
      vault:new SecretVault(root),signal:new AbortController().signal,
      requestPermission:async()=>false,beforeWrite:(path:string)=>writes.push(readFileSync(path,'utf8')),
    };
    const tools=getToolsForRole('frankenstein','executor');
    const call=(edits:unknown,extra:Record<string,unknown>={})=>({id:'batch',name:'edit_file',
      arguments:{path:name,edits,...extra}});
    const a={target:'a\nα',replacement:'b\nc'};
    const b={target:'b\nc',replacement:'a\nα$&'};
    expect(allowedCall(call([a,b]),tools,root,[name])).toBe(true);
    expect(allowedCall(call([a,b]),tools,root,['other.js'])).toBe(false);
    expect(allowedCall(call([a,b]),getToolsForRole('frankenstein','verifier'),root)).toBe(false);
    for(const bad of [call([]),call([{target:'a'}]),call([a,{...b,target:''}]),call([a,b],a),
        call([a,{...b,path:'other.js'}]),call([{target:'a',replacement:2}]),call([a,null])]){
      expect(allowedCall(bad,tools,root)).toBe(false);
      expect((await executeAgentTool(bad,ctx)).status).toBe('error');
    }
    for(const edits of [[a,{...b,target:'not present'}],[a,a],[a,{...b,target:'α\nb'}],[a,{...b,target:'\n'}]]){
      const failed=await executeAgentTool(call(edits),ctx);
      expect(failed.status).toBe('error');
      expect(failed.outputForModel).toContain('2');
      expect(readFileSync(file,'utf8')).toBe(original);
    }
    expect(writes).toHaveLength(0);
    expect(touchedFiles.size).toBe(0);
    const done=await executeAgentTool(call([b,a]),ctx);
    expect(done.status).toBe('done');
    expect(readFileSync(file,'utf8')).toBe('\ufeffb\r\nc\r\na\r\nα$&\r\n');
    expect([...touchedFiles]).toEqual([name]);
    expect(writes).toEqual([original]);
  }finally{rmSync(root,{recursive:true,force:true});}
});
