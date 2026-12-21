export interface Handoff {
  hypothesis:string;
  remaining:string;
  next:string;
  evidence:string[];
  patch:string;
  revision?:string;
  attempt?:number;
  lead?:boolean;
}
export type Lane='right_arm'|'left_arm';
export interface Reservation {from:string;epoch:number;role:Lane;key:string}
export interface TeamTask {
  reservation?:Reservation;
  dispatched?:Lane;
  id:string;
  goal:string;
  output:string;
  owner:string;
  files:string[];
  dependencies:string[];
  acceptance:string[];
  priority:number;
  focus?:import('./runtime').CriticalWorkflow;
  contract:string;
  version:number;
  state:'ready'|'waiting'|'claimed'|'submitted'|'cancelled';
  epoch:number;
  worker?:string;
  base?:string;
  revision?:string;
  patch?:string;
  expires?:number;
  lastProgress?:number;
  workspace?:string;
  handoff?:Handoff;
}
export interface TeamSnapshot {
  requirement:number;
  wave:number;
  tasks:TeamTask[];
  messages:TeamMessage[];
  facts:ProjectFact[];
  rejected:{id:string;worker:string;epoch:number;revision:string;patch:string;time:number}[];
}

export const messageKinds = ['question','help','interface','debug','challenge','regression','review','handoff','proposal'] as const;
export interface ContractChange {
  node:string;
  replaces:number;
  contract:string;
  compatibility:string;
  sample:string;
  regressions:string[];
}
export interface MessageDraft {
  key:string;
  to:string;
  kind:typeof messageKinds[number];
  revision:string;
  body:string;
  evidence:string[];
  requiresReply:boolean;
  change?:ContractChange;
  replyTo?:string;
}
export interface TeamMessage extends MessageDraft {
  id:string;
  from:string;
  requirement:number;
  created:number;
  status:'pending'|'delivered'|'acknowledged'|'disputed';
  resolvedAt?:number;
  resolution?:'advise'|'integrate';
  signature:string;
}
export interface ProjectFact {
  key:string;
  kind:'observation'|'hypothesis'|'decision';
  value:string;
  version:number;
  owner:string;
  source:string;
  scope:string[];
  requirement:number;
  revision:string;
  replaces?:number;
}
