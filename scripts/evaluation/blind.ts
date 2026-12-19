
import fs from 'node:fs';
import path from 'node:path';
import { randomInt,randomUUID } from 'node:crypto';
import { publicPrompt } from './cases';
import { arms, readFreeze, type Condition, type Freeze } from './registration';
import { cell, collect, readAttempt, type Result } from './trials';
import { fingerprint, openSeal, seal, writeOnce } from './integrity';

interface Pair {
  code:string;
  id:string;
  left:string;
  right:string;
  attemptLeft:string;
  attemptRight:string;
}
export interface Ballot {
  profile:string;
  condition:Condition;
  arm:string;
  other:string;
  pairs:Pair[];
}
export interface Vote { code:string; pick:'left'|'right'|'tie' }
function file(root:string, condition:Condition, arm:string, other:string) {
  return path.join(root,'ballot-'+fingerprint([condition,[arm,other].sort()])+'.json');
}

// Only inert file contents and rendered PNGs are exported. The assignment
// key, logs, review decisions, prices and model metadata stay in the series.
export function blind(root:string, condition:Condition, arm:string, other:string) {
  const f=readFreeze(root);
  const names=arms(f.experiment);
  if (!Object.hasOwn(f.experiment.conditions,condition) || arm===other || !names.includes(arm) || !names.includes(other))
    throw new Error('没有这组对照');
  const {results,pending}=collect(root,f);
  if (pending.some(p => p.key.condition===condition && [arm,other].includes(p.key.arm)))
    throw new Error('本条件的配对试次尚未完成');
  const dest=file(root,condition,arm,other);
  const rows=results.filter(r=>r.key.condition===condition && r.key.repeat===1);
  if (!fs.existsSync(dest)) {
    const pairs:Pair[]=[];
    for (const c of f.cases) {
      const [a,b]=[arm,other].map(name=>rows.find(r=>r.key.arm===name && r.key.id===c.id)!);
      if (!a.final || !b.final || !a.flow.complete || !b.flow.complete || a.violations.length || b.violations.length || a.error || b.error) continue;
      const [left,right]=randomInt(2)?[a,b]:[b,a];
      pairs.push({code:randomUUID(),id:c.id,left:left.key.arm,right:right.key.arm,attemptLeft:left.attempt,attemptRight:right.attempt});
    }
    if (!pairs.length) throw new Error('没有两边均可盲评的提交');
    for(let i=pairs.length-1;i>0;i--) {
      const j=randomInt(i+1);
      [pairs[i],pairs[j]]=[pairs[j],pairs[i]];
    }
    seal(dest,{profile:fingerprint(f),condition,arm,other,pairs});
  }
  const saved=openSeal<Ballot>(dest);
  validate(saved,f,rows);
  const packet=path.join(root,'export-'+fingerprint(saved).slice(0,16)+'.json');
  const entries=saved.pairs.map(pair=>{
    const c=f.cases.find(c=>c.id===pair.id)!;
    const side=(hash:string)=>{
      const r=rows.find(r=>r.attempt===hash)!;
      const dir=cell(root,r.key);
      const submission=readAttempt(dir,c,r.key).final!;
      const images=r.final!.checks.flatMap(q=>q.image?
        [fs.readFileSync(path.join(dir,'images',q.image+'.png')).toString('base64')]:[]);
      return {files:submission.files,images};
    };
    return {code:pair.code,request:publicPrompt(c),initial:c.initial,left:side(pair.attemptLeft),right:side(pair.attemptRight)};
  });
  const body={ballot:fingerprint(saved),entries,votes:entries.map(e=>({code:e.code,pick:''}))};
  if (!fs.existsSync(packet)) writeOnce(packet,body);
  else if (fingerprint(JSON.parse(fs.readFileSync(packet,'utf8'))) !== fingerprint(body)) throw new Error('已导出的内容被改动');
  return {packet,eligible:entries.length,total:f.cases.length,ballot:fingerprint(saved)};
}

function validate(b:Ballot,f:Freeze,rows:Result[]) {
  if (b.profile!==fingerprint(f) || b.arm===b.other || !b.pairs.length ||
      new Set(b.pairs.map(p=>p.code)).size!==b.pairs.length || new Set(b.pairs.map(p=>p.id)).size!==b.pairs.length)
    throw new Error('盲评配对记录无效');
  for(const p of b.pairs) for(const [arm,hash] of [[p.left,p.attemptLeft],[p.right,p.attemptRight]]) {
    const r=rows.find(r=>r.attempt===hash);
    if (!r?.final || !r.flow.complete || r.key.arm!==arm || ![b.arm,b.other].includes(arm) || p.left===p.right ||
        r.key.id!==p.id || r.key.repeat!==1 || r.key.condition!==b.condition || r.error || r.violations.length)
      throw new Error('盲评结果与试次不一致');
  }
}

function votesFor(b:Ballot, input:{ballot:string; votes:Vote[]}) {
  if (input.ballot!==fingerprint(b) || !Array.isArray(input.votes) || input.votes.length!==b.pairs.length ||
      new Set(input.votes.map(v=>v.code)).size!==b.pairs.length ||
      input.votes.some(v=>!b.pairs.some(p=>p.code===v.code) || !['left','right','tie'].includes(v.pick)))
    throw new Error('缺票、重复票或选项无效');
  return input.votes.map(v => {
    const p=b.pairs.find(p=>p.code===v.code)!;
    return v.pick==='tie'?'tie':p[v.pick];
  });
}

export function recordVotes(root:string,condition:Condition,arm:string,other:string,input:{ballot:string;votes:Vote[]}) {
  const f=readFreeze(root);
  const dest=file(root,condition,arm,other);
  const b=openSeal<Ballot>(dest);
  validate(b,f,collect(root,f).results);
  votesFor(b,input);
  seal(dest+'.votes',{ballot:input.ballot,votes:input.votes.map(({code,pick})=>({code,pick}))});
  return {recorded:b.pairs.length};
}

export function blindResults(root:string,f:Freeze,results:Result[]) {
  return fs.readdirSync(root).filter(n=>/^ballot-[a-f0-9]{64}\.json$/.test(n)).map(name=>{
    const dest=path.join(root,name);
    const b=openSeal<Ballot>(dest);
    if (dest!==file(root,b.condition,b.arm,b.other)) throw new Error('盲评归档位置错误');
    // Late invoices may invalidate a previously eligible arm. Keep the
    // original assignments and exclude that pair from voting statistics.
    const invalid=new Set(results.filter(r=>r.violations.includes('费用超额') && r.bill).map(r=>r.attempt));
    validate(b,f,results.map(r=>invalid.has(r.attempt) ? {...r,violations:r.violations.filter(v=>v!=='费用超额')} : r));
    const rejected=new Set(b.pairs.filter(p=>invalid.has(p.attemptLeft)||invalid.has(p.attemptRight)).map(p=>p.code));
    const counts={condition:b.condition,arm:b.arm,other:b.other,total:f.cases.length,eligible:b.pairs.length-rejected.size,invalidated:rejected.size};
    if (!fs.existsSync(dest+'.votes')) return {...counts,votes:0,winRate:null};
    const input=openSeal<{ballot:string;votes:Vote[]}>(dest+'.votes');
    const picks=votesFor(b,input).filter((_,i)=>!rejected.has(input.votes[i].code));
    const wins=picks.filter(p=>p===b.arm).length;
    const ties=picks.filter(p=>p==='tie').length;
    return {...counts,votes:picks.length,wins,ties,losses:picks.length-wins-ties,winRate:picks.length?wins/picks.length:null};
  });
}
