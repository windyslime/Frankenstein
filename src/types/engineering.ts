export interface Trial {
  revision: string;
  requirement: number;
  environment: string;
  phase: 'baseline' | 'preview' | 'join' | 'integration' | 'acceptance' | 'package';
  members: string[];
  scenario: string;
  evidence: string;
  expected: string;
  actual: string;
  outcome: 'passed' | 'failed' | 'blocked';
  time: string;
  exitCode?: number;
  durationMs?: number;
}

export interface Refinement {
  candidate:string;
  revision:string;
  previous?:string;
  retained:string;
  selected:boolean;
  reason:string;
  added:number;
  lost:number;
  metric?:{id:string;direction:'min'|'max';samples:number;before?:number;after:number};
}

/** A development report never grants acceptance or an extension of write scope. */
export interface Defect {
  id: string;
  requirement: number;
  scenario: string;
  owner: string;
  assignedTo: string;
  file?: string;
  line?: number;
  firstRevision: string;
  verifiedRevision?: string;
  status: 'open' | 'blocked' | 'retest' | 'verified';
  next: string;
  attempts: Trial[];
}

export type Diagnostic = 'unbound'|'export'|'callable';
export interface DiagnosticSet {
  version: string;
  enabled: Diagnostic[];
  used: Diagnostic[];
}
