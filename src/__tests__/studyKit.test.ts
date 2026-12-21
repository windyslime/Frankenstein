// @vitest-environment node
import {it,expect} from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';

it('builds the isolated assessor tools, exercises two synthetic hand-ins and leaves no runs or secrets',()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'assessor-kit-'));
  try{
    const out=path.join(home,'standalone');
    const build=()=>execFileSync(process.execPath,['packaging/study.mjs',out],{stdio:'pipe',timeout:15000});
    build();
    const launch=(file:string,...args:string[])=>execFileSync(process.execPath,[path.join(out,file),...args],{
      cwd:home,env:{HOME:home,TMPDIR:home,LANG:'en_US.UTF-8'},encoding:'utf8',stdio:'pipe',timeout:10000});
    const list=fs.readdirSync(out).sort();
    expect(list).toEqual(['README.md','SHA256SUMS.txt','self-check.mjs','study.mjs','template.json']);
    expect(launch('study.mjs','help')).toContain('node study.mjs submit');
    expect(launch('study.mjs','help')).not.toMatch(/pnpm|telemetry|scope|development/);
    const summary=JSON.parse(launch('self-check.mjs'));
    expect(summary).toMatchObject({fixture:true,formal:false,deliveries:2,ties:1,reversed:true,replaced:false});
    expect(fs.readdirSync(out).sort()).toEqual(list);
    expect(fs.readdirSync(home)).toEqual(['standalone']);
    expect(()=>build()).toThrow();
    const checksums=fs.readFileSync(path.join(out,'SHA256SUMS.txt'),'utf8').trim().split('\n');
    expect(checksums).toHaveLength(list.length-1);
    for(const line of checksums){
      const [digest,file]=line.split('  ');
      expect(createHash('sha256').update(fs.readFileSync(path.join(out,file))).digest('hex')).toBe(digest);
    }
  }finally{fs.rmSync(home,{recursive:true,force:true})}
},30000);
