import {createHash} from 'node:crypto';
import os from 'node:os';
import {commandBlocker} from './failures';
import type {ProbeSpec,ProcessSeries} from '../src/types/verification';
import type {Evidence} from '../src/types/domain';
import type {ToolExecutionOutput} from './tools';
type Timing=Extract<ProbeSpec,{kind:'performance'}>;
type Summary=Omit<Evidence,'id'>;
export type ProcessSample={exitCode:number;elapsed:number;rss?:number;output?:string;install?:string;
  blockedBy?:Evidence['blockedBy'];reused?:boolean};
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export const hardwareDigest=()=>hash(JSON.stringify([os.platform(),os.arch(),os.release(),os.cpus()[0]?.model,
  os.cpus().length,os.totalmem(),process.versions.node]));
export function captureSample(out:ToolExecutionOutput):ProcessSample {
  const result=out.commandResult;
  const code=result?.exitCode??-1;
  const blockedBy=commandBlocker(code,out.status==='blocked');
  return {exitCode:code,elapsed:out.durationMs,rss:result?.peakRssBytes,blockedBy,
    install:result?.install,reused:result?.reused,
    output:result&&out.status==='done'&&!result.truncated?hash(result.lines.join('\n')):undefined};
}

function statistics(samples:number[]){
  const ordered=[...samples].sort((a,b)=>a-b);
  const half=Math.floor(ordered.length/2);
  return {median:(ordered[half]+ordered[Math.floor((ordered.length-1)/2)])/2,
    p95:ordered[Math.ceil(ordered.length*0.95)-1]};
}

export function validSeries(p:Timing,v:ProcessSeries|undefined,actualMs:number|undefined) {
  if(p.samples===undefined)return true;
  if(!v||v.method!=='darwin-process-v1'||typeof p.expectedOutput!=='string'||v.outputDigest!==hash(p.expectedOutput)||
    !/^[a-f0-9]{64}$/.test(v.hardware)||p.warmups!==v.warmups||
    !Array.isArray(v.samples)||v.samples.length!==p.samples||v.samples.some(x=>!Number.isFinite(x)||x<0)||
    !Array.isArray(v.rssBytes)||v.rssBytes.length!==p.samples||v.rssBytes.some(x=>!Number.isSafeInteger(x)||x<=0))return false;
  const {median,p95}=statistics(v.samples);
  return median===v.median&&p95===v.p95&&actualMs===(p.statistic==='median'?median:p95)&&
    (p.maxRssMiB===undefined||Math.max(...v.rssBytes)<=p.maxRssMiB*1024*1024);
}

// Every sample is a fresh, byte-identical tree. Warmup here warms host caches,
// never a process's JIT. The output gate applies to warmups and timed runs.
export async function measureSeries(p:Timing,measure:(index:number,host:string)=>Promise<ProcessSample>):Promise<Summary>{
  const base={kind:'command' as const,command:p.command,label:p.command,expectedExitCode:0,ok:false};
  const count=p.samples, warmups=p.warmups;
  if(count===undefined||!Number.isSafeInteger(count)||count<3||count>100||warmups===undefined||!Number.isSafeInteger(warmups)||
      warmups<0||warmups>10||!p.expectedOutput||!p.statistic)
    return {...base,log:'缺少采样条件、计时统计量或预期输出'};
  const samples:number[]=[],rssBytes:number[]=[];
  const hardware=hardwareDigest(),outputDigest=hash(p.expectedOutput);
  let install:string|undefined;
  for(let i=0;i<count+warmups;i++) {
    const sample=await measure(i,hardware);
    const failure={...base,exitCode:sample.exitCode,blockedBy:sample.blockedBy,blocked:!!sample.blockedBy};
    if(sample.blockedBy||sample.exitCode!==0)return {...failure,log:'第 '+(i+1)+' 次运行失败，退出码 '+sample.exitCode};
    if(sample.output!==outputDigest)return {...failure,log:'第 '+(i+1)+' 次输出与固定预期不符或不完整，停止计时'};
    if(i===0)install=sample.install;
    if(sample.reused||sample.install!==install||!sample.rss||sample.elapsed<0||!Number.isFinite(sample.elapsed))
      return {...failure,blocked:true,blockedBy:'environment',log:'未取得相同安装环境下的独立计时和峰值内存'};
    if(i>=warmups){samples.push(sample.elapsed);rssBytes.push(sample.rss)}
  }
  const series:ProcessSeries={samples,rssBytes,...statistics(samples),warmups,outputDigest,hardware,method:'darwin-process-v1'};
  const durationMs=series[p.statistic];
  return {...base,ok:true,exitCode:0,durationMs,observation:{series},install,log:
    '逐次校验输出。每次新进程，含启动时间。预热 '+p.warmups+' 次，采样 '+p.samples+' 次，中位数 '+
    series.median+'ms，P95 '+series.p95+'ms，最高 RSS '+Math.max(...rssBytes)+' B。'};
}
