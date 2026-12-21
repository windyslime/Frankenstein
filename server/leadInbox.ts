import { objectFrom } from './delivery';
import type { TeamBoard } from './teamBoard';
import type { TeamMessage } from '../src/types/team';

/** A lead reply can suggest an experiment or defer a structural decision.
 * Only the scheduler and the checked replanning path can change authority. */
export async function resolveLead(board:TeamBoard,id:string,
  consult:(issue:TeamMessage)=>Promise<string>) {
  const {messages}=board.snapshot();
  const issue=messages.find(m=>m.id===id&&m.to==='@lead'&&m.status==='pending');
  if(!issue||issue.kind==='handoff')return;
  const repeated=messages.find(m=>m.id!==issue.id&&m.from===issue.from&&m.revision===issue.revision&&
    m.kind===issue.kind&&m.body===issue.body&&JSON.stringify(m.evidence)===JSON.stringify(issue.evidence)&&m.resolution);
  const answer=repeated&&messages.find(m=>m.from==='@lead'&&m.replyTo===repeated.id);
  if(answer&&repeated.resolution)return board.answerLead(id,repeated.resolution,answer.body);
  const {action,reason}=objectFrom(await consult(issue));
  if((action!=='advise'&&action!=='integrate')||typeof reason!=='string'||!reason.trim()||reason.length>2400)return;
  return board.answerLead(id,action,reason);
}
