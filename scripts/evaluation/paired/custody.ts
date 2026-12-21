import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {openSeal,fingerprint as hash,sha256} from '../integrity';
import {blindOrder,checkRun,checkStudy,code,digest,ensure,exact,formalSplit,freezeStudy,makeOrder,profiles,
  readResults,replication,sides,type Grade,type Plan,type Run,type Side,type Study} from './protocol';

type Absent={task:string;side:Side;reason:string;evidence:string};
type Snapshot={at:number;commitment:string;missing:Absent[]};
type Ticket={id:string;task:string;side:Side;at:number;base:string;prompt:string};
type Submission={id:string;task:string;side:Side;at:number;package:string};
type IssuedEvent={id:string;task:string;side:Side;index:number;at:number;digest:string};
// Identical host dispatch tolerance for both sides. An absent or late event
// leaves the trial pending instead of being silently supplied at a later turn.
const graceMs=1000;
const named=(id:string,side:Side)=>id+'.'+side;
function ordinary(file:string){
  const st=fs.lstatSync(file);
  ensure(st.isFile()&&st.nlink===1,'只接受独立普通文件');
  return st;
}
function directory(dir:string){
  ensure(fs.lstatSync(dir).isDirectory(),'目录不可用或链接越界');
  return fs.realpathSync(dir);
}
/** Includes file names, executable bits, contents and empty directories.
 * Public resource manifests are custodian-approved before this point. */
export function archiveTree(dir:string) {
  const origin=directory(dir);
  const rows:(string|number)[][]=[];
  function walk(prefix:string){
    for(const entry of fs.readdirSync(path.join(origin,prefix)).sort()){
      const file=path.join(prefix,entry),abs=path.join(origin,file);
      ensure(!/^(?:\.git|\.frank-eval|\.env(?:\..*)?|\.frankenstein|\.ssh|\.aws)$/i.test(entry)&&
        !/[\\\x00-\x1f]/.test(entry),'交付材料包含私有状态或非法文件名');
      if(fs.lstatSync(abs).isDirectory()){rows.push([file,'directory']);walk(file)}
      else{const stat=ordinary(abs);rows.push([file,stat.mode&0o111,stat.size,sha256(fs.readFileSync(abs))])}
    }
  }
  walk('');return hash(rows);
}
export function copy(from:string,to:string,expected:string){
  const root=directory(from);
  ensure(!fs.existsSync(to)&&!path.resolve(to).startsWith(root+path.sep)&&archiveTree(root)===expected,'材料摘要不符或目录重叠');
  fs.cpSync(root,to,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
  ensure(archiveTree(to)===expected,'复制过程材料变化');
}
export function emit(output:string,body:(staging:string)=>void){
  ensure(!fs.existsSync(output),'禁止覆盖已有目录');
  const stage=path.join(path.dirname(output),'.staging-'+randomUUID());
  fs.mkdirSync(stage,{mode:0o700});
  try{body(stage);ensure(!fs.existsSync(output),'目录已存在');fs.renameSync(stage,output)}
  finally{fs.rmSync(stage,{force:true,recursive:true})}
}
const read=<T>(file:string)=>{ordinary(file);return openSeal<T>(file)};
const contents=<T>(dir:string)=>fs.readdirSync(directory(dir)).sort().map(f=>read<T>(path.join(dir,f)));

// This is an offline custody tool, intentionally without any "run", network,
// secret or auto-approval API. Use one vault on a separate assessor machine.
export class Custody {
  constructor(readonly root:string){
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    directory(root);
  }
  private exclusive<T>(fn:()=>T) {
    // The OS releases an SQLite write lock after process termination. A
    // mkdir lock can outlive the writer and strand a sealed submission.
    const db=new DatabaseSync(path.join(this.root,'.custody.sqlite'));
    try{
      db.exec('BEGIN IMMEDIATE');
      return fn();
    }finally{db.close()}
  }
  private seal(file:string,value:unknown){
    // The vault has a single writer. Readers only see complete documents.
    const stage=path.join(this.root,'.pending-'+randomUUID());
    ensure(!fs.existsSync(file),'记录已经封存');
    try{
      fs.writeFileSync(stage,JSON.stringify({hash:hash(value),value})+'\n',{mode:0o600,flag:'wx',flush:true});
      fs.renameSync(stage,file);
    }finally{fs.rmSync(stage,{force:true})}
  }
  location(id:string){
    ensure(digest(id),'未知批次');
    return path.join(this.root,id);
  }
  study(id:string) {
    const dir=this.location(id);
    directory(dir);
    const s=read<Study>(path.join(dir,'study.json'));
    ensure(s.id===id,'登记批次不符');checkStudy(s);return s;
  }
  register(plan:Plan){
    return this.exclusive(()=>{
      const prior=fs.readdirSync(this.root).filter(digest).map(id=>this.study(id));
      if(formalSplit(plan)){
        const example=profiles('','','');
        ensure(sides.every(i=>plan.profiles[i].settings!==example[i].settings&&plan.profiles[i].prompts!==example[i].prompts),
          '不能把示例指纹登记为正式配置');
        ensure(!prior.some(p=>p.plan.split===plan.split&&p.plan.version===plan.version),'正式批次版本不可重复登记');
      }
      const study=freezeStudy(plan,prior);
      emit(this.location(study.id),dir=>{
        for(const name of ['issued','events','receiving','runs','submissions','deliveries','grades'])
          fs.mkdirSync(path.join(dir,name),{mode:0o700});
        this.seal(path.join(dir,'study.json'),study);
      });
      return study;
    });
  }
  private unlocked(id:string){
    const dir=this.location(id);
    ensure(!fs.existsSync(path.join(dir,'frozen.json'))&&!fs.existsSync(path.join(dir,'retired.json')),'已封卷或退役，禁止续答');
    return dir;
  }
  private outgoing(output:string){
    const dest=path.join(directory(path.dirname(output)),path.basename(output));
    ensure(!dest.startsWith(directory(this.root)+path.sep)&&!fs.existsSync(dest),'作答区、评审区和保管库必须隔离');
  }
  issue(id:string,task:string,side:Side,prompt:string,base:string,output:string){
    return this.exclusive(()=>{
      const s=this.study(id),dir=this.unlocked(id),t=s.plan.tasks.find(t=>t.id===task);
      ensure(t&&sides.includes(side),'未登记的作答方');
      const key=named(task,side),[first]=makeOrder(s,task);
      const previous=path.join(dir,'runs',named(task,first));
      if(first!==side)ensure(fs.existsSync(previous),'请按预登记顺序独立运行');
      const ticket=path.join(dir,'issued',key);
      ensure(!fs.existsSync(ticket),'已经发卷，不能重发');
      ordinary(prompt);this.outgoing(output);
      const bytes=fs.readFileSync(prompt);
      ensure(sha256(bytes)===t.prompt&&archiveTree(base)===t.base,'题面或起点摘要不符');
      let at=0;
      emit(output,d=>{
        fs.writeFileSync(path.join(d,'request.txt'),bytes,{flag:'wx',mode:0o600});
        copy(base,path.join(d,'work'),t.base);
        // Start the clock just before the prepared directory becomes visible.
        // A lost acknowledgment cannot create a second attempt.
        at=Date.now();
        this.seal(ticket,{id,task,side,at,base:t.base,prompt:t.prompt});
      });
      return {ok:true,at};
    });
  }
  event(id:string,task:string,side:Side,index:number,source:string,output:string){
    return this.exclusive(()=>{
      const s=this.study(id),dir=this.unlocked(id);
      const t=s.plan.tasks.find(t=>t.id===task),event=t?.events[index];
      ensure(t&&event&&sides.includes(side)&&Number.isSafeInteger(index),'未登记事件');
      const key=named(task,side);
      const ticket=read<Ticket>(path.join(dir,'issued',key));
      const record=path.join(dir,'events',key+'.'+index);
      ensure(ticket.id===id&&ticket.side===side&&ticket.task===task&&!fs.existsSync(record)&&
        !fs.existsSync(path.join(dir,'submissions',key))&&!fs.existsSync(path.join(dir,'receiving',key))&&!fs.existsSync(path.join(dir,'runs',key))&&
        (!index||fs.existsSync(path.join(dir,'events',key+'.'+(index-1)))),'事件未按顺序发放或已结束');
      ordinary(source);this.outgoing(output);
      const bytes=fs.readFileSync(source);
      ensure(sha256(bytes)===event.digest,'追加原文不符');
      let at=0;
      emit(output,d=>{
        fs.writeFileSync(path.join(d,'event.txt'),bytes,{flag:'wx',mode:0o600});
        at=Date.now();
        const elapsed=at-ticket.at;
        ensure(elapsed>=event.atMs&&elapsed<=event.atMs+graceMs&&elapsed<s.plan.limits.windowMs,'不在事件发放窗口');
        this.seal(record,{id,task,side,index,at,digest:event.digest});
      });
      return {ok:true,at};
    });
  }
  private issued(s:Study,r:Run){
    const dir=this.location(s.id),key=named(r.task,r.side);
    const t=checkRun(s,r),ticket=read<Ticket>(path.join(dir,'issued',key));
    ensure(ticket.id===s.id&&ticket.task===r.task&&ticket.side===r.side&&ticket.prompt===t.prompt&&ticket.base===t.base&&
      r.start>=ticket.at&&r.end<=Date.now(),'发卷记录或实际时刻不符');
    for(const [index,event] of r.events.entries()){
      const expected=t.events[index];
      const release=read<IssuedEvent>(path.join(dir,'events',key+'.'+index));
      const elapsed=release.at-ticket.at;
      ensure(expected&&hash(event)===hash(expected)&&release.id===s.id&&release.task===r.task&&
        release.side===r.side&&release.index===index&&release.digest===expected.digest&&release.at<=r.end&&
        elapsed>=expected.atMs&&elapsed<=expected.atMs+graceMs,'事件发放记录与回执不一致');
    }
    return ticket.at;
  }
  private submission(dir:string,key:string){
    const file=path.join(dir,'submissions',key);
    return fs.existsSync(file)?read<Submission>(file):null;
  }
  private store(ticket:Ticket,dir:string,artifact:string,expected:string) {
    const {id,task,side}=ticket,key=named(task,side);
    const target=path.join(dir,'deliveries',key);
    const existing=this.submission(dir,key);
    ensure(!fs.existsSync(target)&&(!existing||existing.package===expected),'只能保管首次交付的原件');
    // Measure when the assessor can read the complete artifact. Do not
    // charge copying or later accounting to the submitting program.
    ensure(archiveTree(artifact)===expected,'实收包与回执摘要不同');
    const receipt=existing??{id,task,side,at:Date.now(),package:expected};
    ensure(receipt.at>=ticket.at,'收件早于发题');
    if(!existing)this.seal(path.join(dir,'submissions',key),receipt);
    const stage=path.join(dir,'receiving','.copy-'+randomUUID());
    try{
      copy(artifact,stage,expected);
      fs.renameSync(stage,target);
    }finally{fs.rmSync(stage,{recursive:true,force:true})}
    return receipt;
  }
  /** Keep the first observable delivery before metrics or grading exist. */
  submit(id:string,task:string,side:Side,artifact:string){
    return this.exclusive(()=>{
      const dir=this.unlocked(id),s=this.study(id);
      ensure(s.plan.tasks.some(t=>t.id===task)&&sides.includes(side),'未登记作答方');
      const key=named(task,side);
      ensure(!fs.existsSync(path.join(dir,'receiving',key))&&!fs.existsSync(path.join(dir,'runs',key)),'已经接收回执');
      const ticket=read<Ticket>(path.join(dir,'issued',key));
      ensure(ticket.id===id&&ticket.task===task&&ticket.side===side,'与发卷记录不符');
      return this.store(ticket,dir,artifact,archiveTree(artifact));
    });
  }
  receive(id:string,r:Run,artifact?:string) {
    this.exclusive(()=>{
      const s=this.study(id),dir=this.unlocked(id);
      this.issued(s,r);
      const key=named(r.task,r.side),target=path.join(dir,'runs',key);
      const arrival=this.submission(dir,key),dest=path.join(dir,'deliveries',key);
      const stored=fs.existsSync(dest);
      ensure(!fs.existsSync(target)&&(!arrival||arrival.package===r.package)&&
        (r.package?stored||!!artifact:!artifact&&!stored),'只能接收一次实际交付');
      if(stored)ensure(arrival&&archiveTree(dest)===r.package&&(!artifact||archiveTree(artifact)===r.package),
        '提交的计量回执与已保管原件不同');
      const reservation=path.join(dir,'receiving',key);
      if(fs.existsSync(reservation))ensure(hash(read<Run>(reservation))===hash(r),'收包中断后只能补齐原交付');
      else this.seal(reservation,r);
      if(!stored&&r.package&&artifact)this.store(read<Ticket>(path.join(dir,'issued',key)),dir,artifact,r.package);
      fs.renameSync(reservation,target);
    });
  }
  status(id:string){
    const dir=this.location(id),s=this.study(id);
    const tasks=s.plan.tasks.flatMap(t=>sides.map(side=>{
      const key=named(t.id,side),ticket=path.join(dir,'issued',key);
      return {task:t.id,side,issued:fs.existsSync(ticket)?read<Ticket>(ticket).at:null,
        events:t.events.map((_,i)=>fs.existsSync(path.join(dir,'events',key+'.'+i))),
        submission:this.submission(dir,key),stored:fs.existsSync(path.join(dir,'deliveries',key)),
        receiving:fs.existsSync(path.join(dir,'receiving',key)),received:fs.existsSync(path.join(dir,'runs',key)),
        graded:fs.existsSync(path.join(dir,'grades',t.id))};
    }));
    return {id,locked:fs.existsSync(path.join(dir,'frozen.json')),retired:fs.existsSync(path.join(dir,'retired.json')),tasks};
  }
  private inventory(s:Study){
    const dir=this.location(s.id);
    const records=contents<Run>(path.join(dir,'runs'));
    const tickets=contents<object>(path.join(dir,'issued'));
    const events=contents<IssuedEvent>(path.join(dir,'events'));
    const submissions=contents<Submission>(path.join(dir,'submissions'));
    const incoming=records.map(r=>{
      const start=this.issued(s,r),key=named(r.task,r.side);
      const receipt=this.submission(dir,key);
      if(!r.package){
        ensure(!receipt,'已有交付物，不能记作缺交');
        return {...r,start};
      }
      ensure(receipt&&receipt.id===s.id&&receipt.task===r.task&&receipt.side===r.side&&receipt.package===r.package&&
        Number.isSafeInteger(receipt.at)&&receipt.at>=start&&receipt.at<=Date.now()&&
        archiveTree(path.join(dir,'deliveries',key))===r.package,'已收包发生变化');
      return {...r,start,end:receipt.at};
    });
    const commitment=hash([s.id,tickets,events,submissions,records]);
    return {dir,incoming,commitment};
  }
  lock(id:string,missing:Absent[]){
    return this.exclusive(()=>{
      this.unlocked(id);
      const s=this.study(id);
      const {dir,incoming,commitment}=this.inventory(s);
      const pending=s.plan.tasks.flatMap(t=>sides.map(i=>named(t.id,i))).filter(k=>!incoming.some(r=>named(r.task,r.side)===k));
      for(const item of missing){
        exact(item,'task side reason evidence');
        ensure(code(item.reason)&&digest(item.evidence)&&sides.includes(item.side),'未决样本须说明缺失原因和证据');
      }
      ensure(hash(missing.map(m=>named(m.task,m.side)).sort())===hash(pending.sort()),'未决清单和登记分母不一致');
      const snapshot:Snapshot={commitment,at:Date.now(),missing};
      this.seal(path.join(dir,'frozen.json'),snapshot);
      return snapshot;
    });
  }
  private frozen(id:string) {
    const s=this.study(id),{dir,incoming,commitment}=this.inventory(s);
    const snapshot=read<Snapshot>(path.join(dir,'frozen.json'));
    ensure(commitment===snapshot.commitment,'封卷后记录变更');
    return {s,dir,incoming,snapshot};
  }
  ballot(id:string,task:string,index:number,output:string){
    const {s,dir,incoming}=this.frozen(id);
    this.outgoing(output);
    ensure(s.plan.tasks.some(t=>t.id===task)&&[0,1,2].includes(index),'无此评审或任务');
    const first=blindOrder(s,task,index);
    emit(output,d=>{
      for(const round of [1,2]){
        const where=path.join(d,String(round));
        fs.mkdirSync(where);
        for(const side of sides){
          const r=incoming.find(r=>r.task===task&&r.side===side);
          ensure(r?.package,'无成对实际交付物，不制作主观比较票');
          copy(path.join(dir,'deliveries',named(task,side)),path.join(where,(side===first)===(round===1)?'A':'B'),r.package);
        }
      }
    });
  }
  grade(id:string,grade:Grade) {
    this.exclusive(()=>{
      const {s,dir,incoming,snapshot}=this.frozen(id);
      ensure(grade.frozenAt>=snapshot.at&&grade.frozenAt<=Date.now(),'外部评分必须晚于封卷');
      readResults(s,incoming,[grade]);
      this.seal(path.join(dir,'grades',grade.task),grade);
    });
  }
  report(id:string) {
    const {s,dir,incoming,snapshot}=this.frozen(id);
    const grades=contents<Grade>(path.join(dir,'grades'));
    const r=readResults(s,incoming,grades);
    return {...r,snapshot,grades:hash(grades),retired:fs.existsSync(path.join(dir,'retired.json'))};
  }
  compare(one:string,two:string) {
    return replication(this.study(one),this.report(one),this.study(two),this.report(two));
  }
  retire(id:string,reason:string){
    this.exclusive(()=>{
      const {dir}=this.frozen(id);
      ensure(code(reason),'需要诊断原因编号');
      this.seal(path.join(dir,'retired.json'),{id,at:Date.now(),reason});
    });
  }
}
