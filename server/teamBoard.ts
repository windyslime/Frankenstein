import { priorities } from './criticalPath';
import { effectiveFacts } from './projectFacts';
import type { ProjectFact, Reservation, Lane } from '../src/types/team';
import type { Candidate } from './tournament';
import { randomUUID } from 'node:crypto';
import { messageKinds, type MessageDraft, type TeamMessage, type Handoff, type TeamSnapshot, type TeamTask } from '../src/types/team';
import type { WorkNode } from '../src/types/runtime';
import type { ArchivedFile } from './snapshots';
import { digest, type RunStore } from './runStore';
import { RunFailure } from './failures';

type Note = Pick<ProjectFact,'key'|'value'|'scope'|'source'|'replaces'> & {kind:'observation'|'hypothesis'};
type State = TeamSnapshot & { graph:string; leases:Lease[]; generation:number };
export type Lease = {
  id:string; epoch:number; token:string; worker:string; base:string; version:number;
};
const problem=(reason:string):never=>{throw new RunFailure('conflict',reason);};
const taskFor=(s:State,id:string)=>s.tasks.find(t=>t.id===id) ?? problem('任务不存在');
const current=(s:State,lease:Lease,now:number)=>{
  const task=taskFor(s,lease.id);
  const active=s.leases.find(l=>l.id===lease.id);
  return active && active.token===lease.token && active.epoch===lease.epoch &&
    active.base===lease.base && active.worker===lease.worker && active.version===lease.version &&
    task.state==='claimed' && (task.expires??0)>now ? task : undefined;
};

function reservation(s:State,task:TeamTask,now:number) {
  const claim=task.reservation;
  if(!claim)return;
  const source=taskFor(s,claim.from);
  if (claim.epoch===source.epoch &&
    (source.state==='submitted'||source.state==='claimed'&&source.expires!>now))return claim;
}

function awaitingAgreement(state:State,id:string) {
  return state.messages.some(m=>m.status==='pending'&&m.to===id&&
    (m.change||m.kind==='regression'&&m.key.startsWith('notice/')));
}

function grant(state:State, task:TeamTask, worker:string, base:string, ttl:number, now:number):Lease {
  if(!Number.isSafeInteger(ttl)||ttl<=0||!worker.trim()||!base)problem('租约参数无效');
  const lease:Lease={id:task.id,worker,base,token:randomUUID(),epoch:task.epoch+1,version:task.version};
  state.leases=state.leases.filter(l=>l.id!==task.id);
  state.leases.push(lease);
  Object.assign(task,{epoch:lease.epoch,state:'claimed',worker,base,expires:now+ttl,lastProgress:now,
    workspace:[state.wave,task.id,lease.epoch].join('/')});
  return {...lease};
}

/** Only the host sees lease tokens. No patch enters a shared tree until the
 * submitting lease, requirement, base and write set have been checked together. */
export class TeamBoard {
  private readonly key:string;
  private readonly graph:string;
  private readonly initial:State;
  constructor(private store:RunStore,private runId:string,requirement:number,wave:number,
    nodes:WorkNode[],private clock=Date.now) {
    this.key='team/'+requirement+'/'+wave;
    this.graph=digest(nodes.map(n=>[n.id,n.files,n.owner,n.dependencies,n.contract,n.input,n.output,n.acceptance,...(n.focus?[n.focus]:[])]));
    const rank=priorities(nodes);
    this.initial={requirement,wave,graph:this.graph,leases:[],generation:0,rejected:[],messages:[],
      facts:nodes.map(node=>({key:'contract/'+node.id,kind:'decision',value:node.contract,version:1,
        owner:node.id,source:'plan/'+node.id,scope:nodes.map(n=>n.id),requirement,revision:'planning'})),
      tasks:nodes.map(n=>({id:n.id,owner:n.owner,goal:n.input,output:n.output,files:[...n.files],
        dependencies:[...n.dependencies],contract:n.contract,version:1,acceptance:[...n.acceptance],
        priority:rank.get(n.id)!,...(n.focus?{focus:structuredClone(n.focus)}:{}),
        state:n.dependencies.length?'waiting':'ready',epoch:0}))};
    this.change(()=>{});
  }
  private change<T>(fn:(state:State)=>T) {
    return this.store.update(this.runId,this.key,()=>structuredClone(this.initial),s=>{
      if(s.graph!==this.graph)problem('任务图或有效约定已改变，请刷新任务黑板');
      return fn(s);
    });
  }
  private read() {
    const state=this.store.get<State>(this.runId,this.key);
    if(!state||state.graph!==this.graph)return problem('任务黑板不存在或版本不一致');
    return state;
  }
  snapshot():TeamSnapshot {
    const {leases:_,graph:__,generation:___,...snapshot}=this.read();
    return snapshot;
  }
  // Called only after the run owner has been replaced by the guarded
  // recovery transaction. A live task cannot recover itself by tool call.
  recover(generation:number) {
    this.change(s=>{
      if(generation<=s.generation)return;
      for(const task of s.tasks)if(task.state==='claimed'){
        task.state='ready';
        task.expires=undefined;
      }
      s.generation=generation;
      s.leases=[];
    });
  }
  release(lease:Lease,details:Omit<Handoff,'patch'>,files:ArchivedFile[]) {
    this.change(s=>{
      const task=current(s,lease,this.clock());
      if(!task)return;
      task.handoff={...details,patch:this.archive(task,files)};
      task.state='ready';
      task.expires=undefined;
      s.leases=s.leases.filter(l=>l.id!==lease.id);
    });
  }
  // Reserving the next job never changes the current lease or write set.
  // Admission is synchronous with scheduling, before a merge check can await.
  reserve(lease:Lease,target:string,key:string):Reservation {
    return this.change(s=>{
      const now=this.clock();
      const own=current(s,lease,now)??problem('认领者租约已失效');
      const role=lease.worker.split('/')[0];
      if(role!=='right_arm' && role!=='left_arm')return problem('此角色不能认领其他节点');
      const next=taskFor(s,target);
      const prior=reservation(s,next,now);
      if(prior?.from===own.id&&prior.key===key)return prior;
      if(!key.trim()||key.length>180||next.state!=='ready'||next.dispatched||prior||next.handoff||
        next.dependencies.some(id=>taskFor(s,id).state!=='submitted')||
        s.tasks.some(t=>t.state==='ready'&&reservation(s,t,now)?.from===own.id))
        return problem('依赖未完成、节点已派出，或已有下一项认领');
      return next.reservation={from:own.id,epoch:own.epoch,role,key};
    });
  }
  schedule(){
    const s=this.read(),now=this.clock();
    return new Map(s.tasks.map(t=>{
      const claim=reservation(s,t,now);
      return [t.id,{role:t.dispatched??claim?.role,priority:!!claim,
        waiting:!!claim&&taskFor(s,claim.from).state!=='submitted'}] as const;
    }));
  }
  dispatch(id:string,role:Lane) {
    this.change(s=>{
      const task=taskFor(s,id);
      const claim=reservation(s,task,this.clock());
      if(task.dispatched&&role!==task.dispatched||claim&&
          (claim.role!==role||taskFor(s,claim.from).state!=='submitted'))
        problem('实际执行者与认领不一致');
      if(!claim)delete task.reservation;
      task.dispatched=role;
    });
  }
  claim(id:string,worker:string,base:string,ttl:number) {
    return this.change(s=>{
      const task=taskFor(s,id);
      const now=this.clock();
      const claim=reservation(s,task,now);
      if (!claim) delete task.reservation;
      if(claim&&(taskFor(s,claim.from).state!=='submitted'||worker!=='checkpoint'&&worker.split('/')[0]!==claim.role)||
         task.state==='submitted'||task.state==='cancelled'||
         task.state==='claimed'&&(task.expires??0)>now||
         task.dependencies.some(d=>taskFor(s,d).state!=='submitted'))return;
      return grant(s,task,worker,base,ttl,now);
    });
  }
  assertMember(lease:Lease) {
    if(!current(this.read(),lease,this.clock()))problem('写入租约已失效，需要重新领取');
  }
  canWrite(lease:Lease) {
    const s=this.read();
    const task=current(s,lease,this.clock())??problem('写入租约已失效，需要重新领取');
    return task.version===lease.version&&!awaitingAgreement(s,task.id);
  }
  assertWriter(lease:Lease) {
    if(!this.canWrite(lease))problem('接口已更新或有待核对的更正，先确认最新接口与回归样例');
  }
  progress(lease:Lease,ttl:number) {
    this.change(s=>{
      const now=this.clock();
      const task=current(s,lease,now)??problem('写入租约已失效');
      if(!Number.isSafeInteger(ttl)||ttl<=0)problem('续租时间非法');
      task.lastProgress=now;
      task.expires=now+ttl;
    });
  }
  private archive(task:TeamTask,files:ArchivedFile[]) {
    const paths=files.map(f=>f.path);
    if(new Set(paths).size!==paths.length || paths.some(f=>!task.files.includes(f)))
      problem('补丁不在任务范围内');
    const id=digest(files);
    this.store.put(this.runId,'team-patch/'+id,files);
    return id;
  }
  patch(id:string) {
    const files=this.store.get<ArchivedFile[]>(this.runId,'team-patch/'+id);
    if(!files||digest(files)!==id)return problem('交接补丁摘要不符');
    return files;
  }
  handoff(lease:Lease,worker:string,details:Omit<Handoff,'patch'>,files:ArchivedFile[],ttl:number) {
    return this.change(s=>{
      const now=this.clock();
      const task=current(s,lease,now)??problem('交接时原租约已失效');
      if(!details.next.trim()||!details.remaining.trim()||!details.hypothesis.trim())problem('缺少交接说明');
      task.handoff={...details,patch:this.archive(task,files)};
      if(details.lead)for(const m of s.messages)
        if(m.from===task.id&&m.to==='@lead'&&m.kind==='handoff'&&m.status==='pending'&&details.evidence.includes(m.id)){
          m.status='acknowledged';m.resolvedAt=now;
        }
      return grant(s,task,worker,lease.base,ttl,now);
    });
  }
  /** Freeze the input to a trial independently of the worker's write tree.
   * A sibling finishing between a crash and replay cannot change that trial. */
  preview(lease:Lease,operation:string) {
    const key=this.key+'/preview/'+digest([lease.id,operation]);
    const prior=this.store.get<{id:string;patch:string}[]>(this.runId,key);
    const state=this.read();
    const own=taskFor(state,lease.id);
    if(!prior)this.assertWriter(lease);
    const inputs=prior??state.tasks.flatMap(t=>t.state==='submitted'&&t.patch&&t.id!==lease.id
      ?[{id:t.id,patch:t.patch}]:[]);
    const files=inputs.flatMap(ref=>{
      const t=taskFor(state,ref.id);
      const patch=this.patch(ref.patch);
      if(patch.some(f=>!t.files.includes(f.path)||own.files.includes(f.path)))
        return problem('试跑补丁超出同伴权限');
      return patch;
    });
    if(!prior)this.store.put(this.runId,key,inputs);
    return {inputs,files};
  }
  accepted(id:string,base:string) {
    const task=taskFor(this.read(),id);
    if(task.state!=='submitted')return;
    if(task.base!==base||!task.patch||!task.revision)return problem('已接收的补丁与当前基线不符');
    const files=this.patch(task.patch);
    if(files.some(f=>!task.files.includes(f.path)))return problem('保存的补丁超出节点范围');
    const result=this.store.get<Omit<Candidate,'dir'>>(this.runId,[this.key,'result',id,task.epoch].join('/'));
    if(!result)return problem('已接收补丁缺少结果记录');
    return {files,revision:task.revision,result};
  }
  submit(lease:Lease,revision:string,files:ArchivedFile[],result?:Omit<Candidate,'dir'>) {
    return this.change(s=>{
      const task=taskFor(s,lease.id);
      const now=this.clock();
      if(!files.length||!revision)problem('缺少提交版本或实际补丁');
      const patch=this.archive(task,files);
      if(!current(s,lease,now)||lease.version!==task.version||awaitingAgreement(s,lease.id)){
        if(!s.rejected.some(r=>r.id===lease.id&&r.epoch===lease.epoch&&r.patch===patch))
          s.rejected.push({id:lease.id,worker:lease.worker,epoch:lease.epoch,revision,patch,time:now});
        return {accepted:false,patch};
      }
      this.store.put(this.runId,[this.key,'result',task.id,task.epoch].join('/'),result??{authors:[lease.worker]});
      Object.assign(task,{state:'submitted',revision,patch,lastProgress:now,expires:undefined});
      s.leases=s.leases.filter(l=>l.id!==lease.id);
      for(const waiting of s.tasks) if(waiting.state==='waiting'&&waiting.dependencies.every(d=>taskFor(s,d).state==='submitted'))
        waiting.state='ready';
      return {accepted:true,patch};
    });
  }
  private deliver(s:State,from:string,draft:MessageDraft):TeamMessage {
    const signature=digest(draft);
    const id=digest([this.runId,s.wave,from,draft.key]);
    const prior=s.messages.find(m=>m.id===id);
    if(prior){
      if(prior.signature!==signature)problem('重复消息编号对应不同内容');
      return prior;
    }
    if(draft.to!=='@lead')taskFor(s,draft.to);
    const valid=(s:unknown,max=3000)=>typeof s==='string'&&!!s.trim()&&s.length<=max;
    if(draft.to===from||!valid(draft.key,180)||!valid(draft.body)||!valid(draft.revision,128)||
       !messageKinds.includes(draft.kind)||!Array.isArray(draft.evidence)||draft.evidence.length>24||
       draft.evidence.some(e=>!valid(e,320))||s.messages.length>=2048)
      return problem('无效的团队消息或团队通信额度耗尽');
    if(draft.replyTo&&!s.messages.some(m=>m.id===draft.replyTo&&m.from===draft.to&&m.to===from))
      return problem('消息关联不符');
    if(draft.change){
      const c=draft.change;
      const task=taskFor(s,c.node);
      if(c.replaces!==task.version)problem('更正引用过期接口');
      if(draft.kind!=='interface'||draft.to==='@lead'||![from,draft.to].includes(task.id)||
         task.state==='submitted'||taskFor(s,draft.to).state==='submitted'||!draft.evidence.length||
         !valid(c.contract)||!valid(c.compatibility)||!valid(c.sample)||c.contract===task.contract||
         !c.regressions.length||!c.regressions.every(k=>s.tasks.some(t=>t.acceptance.includes(k))))
        problem('接口更正需要当事人、证据、兼容措施、样例及原验收编号');
    }
    const requiresReply=draft.requiresReply||['interface','handoff','challenge','proposal'].includes(draft.kind);
    const row:TeamMessage={...draft,requiresReply,id,from,requirement:s.requirement,
      created:this.clock(),status:requiresReply?'pending':'delivered',signature};
    s.messages.push(row);
    return row;
  }
  send(lease:Lease,draft:MessageDraft) {
    return this.change(s=>{
      if(!current(s,lease,this.clock()))problem('发送者租约已失效');
      return this.deliver(s,lease.id,draft);
    });
  }
  answerLead(id:string,action:'advise'|'integrate',reason:string) {
    return this.change(s=>{
      const request=s.messages.find(m=>m.to==='@lead'&&m.id===id)??problem('未找到发给主控的请求');
      if(request.status!=='pending')return;
      if(request.kind==='handoff'||!['advise','integrate'].includes(action))problem('请求不能通过回复转让授权');
      const reply=this.deliver(s,'@lead',{key:'answer/'+id,to:request.from,kind:'review',body:reason,
        revision:request.revision,requiresReply:false,evidence:request.evidence,replyTo:id});
      request.status='acknowledged';
      request.resolution=action;
      request.resolvedAt=this.clock();
      return reply;
    });
  }
  inbox(lease:Lease) {
    const s=this.read();
    if(!current(s,lease,this.clock()))problem('收件者租约已失效');
    return s.messages.filter(m=>m.to===lease.id&&(m.status==='pending'||m.status==='delivered'));
  }
  acknowledge(lease:Lease,id:string,decision:'agreed'|'disputed') {
    let refreshed:Lease|undefined;
    const result=this.change(s=>{
      if(!current(s,lease,this.clock()))problem('收件者租约已失效');
      const row=s.messages.find(m=>m.id===id&&m.to===lease.id)??problem('只有收件人可以确认消息');
      const status=decision==='agreed'?'acknowledged':'disputed';
      if(row.status===status)return row;
      if(row.resolvedAt!==undefined)problem('消息已处理');
      const c=row.change;
      if(c&&decision==='agreed'){
        const owner=taskFor(s,c.node);
        if(c.replaces!==owner.version)problem('确认时接口已有更新，旧更正已过期');
        const previous=owner.contract;
        const scope=new Set([owner.id,row.from,row.to]);
        for(let i=0;i<s.tasks.length;i++){
          const count=scope.size;
          for(const t of s.tasks)if(t.dependencies.some(dep=>scope.has(dep)))scope.add(t.id);
          if(scope.size===count)break;
        }
        if(s.tasks.some(t=>scope.has(t.id)&&t.state==='submitted'))
          problem('受影响的结果已经提交，需主控重开并复验');
        for (const member of s.tasks) {
          if (!scope.has(member.id)||member.contract!==previous) continue;
          member.contract=c.contract;
          member.version++;
          s.facts.push({key:'contract/'+member.id,kind:'decision',value:c.contract,version:member.version,source:row.id,
            owner:owner.id,scope:s.tasks.map(t=>t.id),requirement:s.requirement,revision:row.revision,replaces:member.version-1});
        }
        const sampleKey='fixture/'+owner.id;
        const prior=s.facts.filter(f=>f.key===sampleKey).at(-1);
        s.facts.push({key:sampleKey,kind:'decision',version:(prior?.version??0)+1,replaces:prior?.version,
          scope:[...scope],owner:owner.id,requirement:s.requirement,source:row.id,revision:row.revision,
          value:JSON.stringify({sample:c.sample,compatibility:c.compatibility,regressions:c.regressions})});
        for(const to of scope)if(to!==row.to&&to!=='@lead')this.deliver(s,row.to,{
          key:'notice/'+row.id+'/'+to,to,kind:'regression',revision:row.revision,
          body:[owner.id+' v'+owner.version,c.contract,c.compatibility,c.sample].join('\n').slice(0,3000),
          requiresReply:true,evidence:c.regressions,
        });
      }
      row.status=status;
      row.resolvedAt=this.clock();
      const member=taskFor(s,lease.id);
      if(decision==='agreed'&&member.version!==lease.version&&!awaitingAgreement(s,lease.id)&&
          (c||row.kind==='regression'&&row.key.startsWith('notice/'))){
        const active=s.leases.find(l=>l.id===lease.id)!;
        active.version=member.version;
        active.token=randomUUID();
        refreshed={...active};
      }
      return row;
    });
    if(refreshed)Object.assign(lease,refreshed);
    return result;
  }
  note(lease:Lease,note:Note,revision:string){
    return this.change(s=>{
      if(!current(s,lease,this.clock()))problem('发送者租约已失效');
      if(!['observation','hypothesis'].includes(note.kind))problem('团队记录不能直接改写决定');
      if(!/^[a-zA-Z0-9._-]{1,64}$/.test(note.key)||!note.value.trim()||note.value.length>2000||
          !note.source.trim()||note.source.length>256||!note.scope.includes(lease.id)||!revision||
          note.scope.some(member=>!s.tasks.some(t=>t.id===member))||s.facts.length>=2048)
        problem('记录必须包含授权范围、来源与内容');
      const key='note/'+lease.id+'/'+note.key;
      const prior=s.facts.filter(f=>f.key===key).at(-1);
      if(prior?.version!==note.replaces)problem('记录版本已变化，核对后再更正');
      const fact:ProjectFact={kind:note.kind,key,owner:lease.id,revision,scope:[...new Set(note.scope)],source:note.source,
        value:note.value,version:(prior?.version??0)+1,requirement:s.requirement,replaces:note.replaces};
      s.facts.push(fact);
      return fact;
    });
  }
  currentFacts(id:string) {
    const s=this.read();
    taskFor(s,id);
    return effectiveFacts(s.facts,s.requirement,id);
  }
  blockers() {
    const s=this.read(),now=this.clock();
    const waiting=s.messages.filter(m=>m.status==='pending'&&m.requiresReply);
    const cycles:string[][]=[];
    const visited=new Set<string>();
    function visit(id:string,trail:string[]) {
      const index=trail.indexOf(id);
      if(index>=0){cycles.push(trail.slice(index));return;}
      if(visited.has(id))return;
      visited.add(id);
      for(const m of waiting)if(m.from===id)visit(m.to,[...trail,id]);
    }
    for(const t of s.tasks)visit(t.id,[]);
    return {cycles,expired:s.tasks.filter(t=>t.state==='claimed'&&t.expires!<=now).map(t=>t.id),
      disputed:s.messages.filter(m=>m.status==='disputed').map(m=>m.id),
      requests:waiting.filter(m=>m.to==='@lead').map(m=>m.id)};
  }
}
