import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {extensionTool} from './extensions';
import {SecretVault} from './keychain';
import {executeWorkspaceCommand} from './policy';
import {inspectWorkspaceWebpage,renderedPage} from './headlessInspect';
import {pageSurvey,type Survey,type UserFlow} from './userFlows';
import {assertions} from './negativeControls';

// Only fixed, bundled examples. This entry point never opens user settings,
// enumerates accounts or evaluates commands provided on the command line.
export async function doctor(){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'frank-health-')));
  const signal=AbortSignal.timeout(28000);
  type Health='passed'|'failed'|'unavailable';
  const check=async(run:()=>Promise<boolean>|boolean):Promise<Health>=>{
    try{return await run()?'passed':'failed'}catch{return 'failed'}
  };
  try{
    const storage=await check(()=>{
      const db=new DatabaseSync(path.join(dir,'sample.db'));
      try{
        db.exec("CREATE TABLE sample(n INTEGER);INSERT INTO sample VALUES (6);");
        return db.prepare('SELECT n FROM sample').get()?.n===6;
      }finally{db.close()}
    });
    const isolated=process.platform==='darwin'&&fs.existsSync('/usr/bin/sandbox-exec');
    const node=isolated?await check(async()=>{
      fs.writeFileSync(path.join(dir,'package.test.cjs'),[
        "require('node:assert/strict').equal(4+2,6);","console.log('test-checked');"
      ].join('\n'));
      const result=await executeWorkspaceCommand('node --test package.test.cjs',dir,new SecretVault(dir),6000,signal,true);
      return result.exitCode===0&&result.lines.some(line=>line.includes('test-checked'));
    }):'unavailable';
    const fixture={extensionInput(file:string){
      if(file!=='fixture.json')throw Error('unknown fixture');
      return '[{"value":"private-value"},{"value":3}]';
    }};
    const skill=await check(async()=>{
      const read=await extensionTool('skill_read',{name:'trace-contract'},fixture,signal);
      return read.status==='done'&&read.outputForModel.includes('name: trace-contract');
    });
    const mcp=isolated?await check(async()=>{
      const reply=await extensionTool('mcp_schema',{path:'fixture.json'},fixture,signal);
      if(reply.status!=='done'||reply.outputForModel.includes('private-value'))return false;
      const shape=JSON.parse(reply.outputForModel);
      return shape.protocol==='2025-06-18'&&shape.count===2&&shape.complete===true&&
        shape.fields[0]?.pointer==='/value'&&shape.fields[0].present===2;
    }):'unavailable';
    let motion:Health='unavailable';
    const browser=await check(async()=>{
      fs.writeFileSync(path.join(dir,'index.html'),[
        '<!doctype html><meta charset="utf-8"><title>Local health</title>',
        '<button id="press">Record</button><output id="state">ready</output>',
        '<div id="scale" style="width:200px;height:90px;background:#123"></div>',
        '<script>document.getElementById("press").onclick=()=>{document.getElementById("state").textContent="saved";',
        'let i=0;setInterval(()=>document.getElementById("scale").style.background=++i%2?"#e90":"#123",100)}</script>'
      ].join(''));
      const flow:UserFlow={goal:'check control',steps:[
        {act:'assert',target:'#state',field:'text',equals:'ready'},
        {act:'click',target:'#press'},{act:'assert',target:'#state',field:'text',equals:'saved'},
        {act:'motion',target:'#scale',ms:950,minChanges:2},
      ]};
      const result=await inspectWorkspaceWebpage({workspacePath:dir,entryPath:'index.html',isolatedWorld:true,
        signal,driveInput:true,evalScript:pageSurvey(flow.steps),waitMs:320,screenshotAbsPath:path.join(dir,'sample.png')});
      const observed=assertions(flow,result.evalResult);
      const clip=(result.evalResult as Survey|undefined)?.trace?.at(-1);
      motion=clip?.ok&&clip.motion?.source==='chromium-compositor'&&clip.motion.changes>=2?'passed':'failed';
      return renderedPage(result)&&result.mode==='electron-webgl'&&observed.length===2&&observed.every(o=>o.passed);
    });
    const checks={storage,node,skill,mcp,browser,motion};
    return {scope:'offline',platform:process.platform,arch:process.arch,node:process.versions.node,
      electron:process.versions.electron,checks,complete:Object.values(checks).every(c=>c==='passed')};
  }finally{fs.rmSync(dir,{force:true,recursive:true,maxRetries:3})}
}
