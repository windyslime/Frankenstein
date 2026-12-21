import type { ActionSkillId, AnatomicalSlotId, DeliveryMode } from './domain';

export type Constraint = (typeof CONSTRAINT_VALUES)[number];
export interface ExecutionConstraints {
  browser: Constraint;
  commands: Constraint;
  network: Constraint;
  // Derived by reconciliation only. Never accepted from model JSON.
  apiOnly?: true;
}

// One source of truth for the extraction prompt, the requirement checklist
// validator and the probe runner. Adding a kind or enum value here must be
// reflected by these shared tables instead of hand-written copies.
export const CONSTRAINT_NAMES = ['browser', 'commands', 'network'] as const;
export const CONSTRAINT_VALUES = ['permitted', 'forbidden', 'unknown'] as const;
export const READING_FIELDS = ['schemaVersion', 'what', 'why', 'how', 'restrictions', 'preferences', 'constraints', 'routing', 'acceptance', 'remember', 'question', 'note'] as const;
export const ROUTING_FIELDS = ['providerId', 'excludedExecutorIds', 'assignments', 'requiredSkills', 'mode', 'highRisk', 'continuation'] as const;
export const CHECK_KINDS = ['diff', 'document', 'workflow', 'history', 'command', 'browser', 'replay', 'assertion'] as const;
export const PROBE_KINDS = ['json', 'data', 'spatial', 'api', 'fullstack', 'performance', 'viewport', 'interaction', 'desktop'] as const;
export const DIFF_OPERATIONS = ['create', 'modify', 'change'] as const;
export const API_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export const PROBE_RELATIONS = ['above', 'separated', 'contains'] as const;
export const TIMING_COMPARISONS = ['lt', 'lte'] as const;
export const ROUTING_MODES = ['fast', 'standard', 'compete', 'cooperate'] as const;
export const ROUTING_SCOPES = ['task', 'global'] as const;
export const CONSTRAINT_LABELS = { browser: '浏览器', commands: '命令', network: '联网' } as const;

export type CheckKind = (typeof CHECK_KINDS)[number];
export type ProbeKind = (typeof PROBE_KINDS)[number];
export type DiffOperation = (typeof DIFF_OPERATIONS)[number];
export type ApiMethod = (typeof API_METHODS)[number];
export type ProbeRelation = (typeof PROBE_RELATIONS)[number];
export type TimingComparison = (typeof TIMING_COMPARISONS)[number];
export type RoutingMode = (typeof ROUTING_MODES)[number];
export type RoutingScope = (typeof ROUTING_SCOPES)[number];

// Allowed keys per check kind (besides `kind`, `id` and `anyOf`). The prompt
// examples and the validator both read this table.
export const CHECK_FIELDS: Record<CheckKind, readonly string[]> = {
  diff: ['target', 'operation'],
  document: [],
  workflow: ['rule'],
  history: ['repair'],
  command: ['command', 'exitCode'],
  browser: ['entry', 'selector', 'assert', 'screenshot', 'width', 'height', 'visualReview'],
  replay: ['entry', 'screenshot', 'width', 'height', 'visualReview', 'fps'],
  assertion: ['probe', 'visualReview'],
};

// Allowed keys per probe kind (besides `file`, which every probe requires).
export const PROBE_FIELDS: Record<ProbeKind, readonly string[]> = {
  json: [],
  data: ['pointer', 'expected'],
  spatial: ['left', 'right', 'relation'],
  api: ['next','method', 'url', 'body', 'status', 'pointer', 'expected', 'maxMs', 'comparison'],
  fullstack: ['width','height','handler','url','input','click','target','value','beforeText','text','pointer','status'],
  performance: ['command', 'maxMs', 'comparison','samples','warmups','statistic','maxRssMiB','expectedOutput'],
  viewport: ['width', 'height', 'target', 'click', 'input', 'value', 'text', 'beforeText', 'repeatText', 'separateFrom'],
  interaction: ['width', 'height', 'target', 'click', 'input', 'value', 'text', 'beforeText', 'repeatText', 'separateFrom'],
  desktop: ['width', 'height', 'target', 'click', 'input', 'value', 'text', 'beforeText', 'repeatText', 'separateFrom'],
};

export interface RoutingChoices {
  providerId?: string;
  excludedExecutorIds?: string[];
  assignments?: { slotId: AnatomicalSlotId; modelId: string; scope: RoutingScope }[];
  requiredSkills?: ActionSkillId[];
  mode?: DeliveryMode;
  highRisk?: boolean;
  continuation?: boolean;
}

export interface DecisionContract {
  schemaVersion: 2;
  remember?: string[];
  constraints: ExecutionConstraints;
  routing: RoutingChoices;
}

export type JsonValue = string | number | boolean | null;
export type Bounds3D = { min: [number,number,number]; max: [number,number,number] };
// Match the actual local page host. Reject out-of-range requests before
// capture, since the renderer would silently clamp them to another size.
export const VIEWPORT_LIMITS = { minWidth: 320, maxWidth: 3840, minHeight: 240, maxHeight: 2160 } as const;
export const validPlaybackRate = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
type Dimensions = { width: number; height: number };
export interface ApiRequest {
  method:ApiMethod;
  url:string;
  status:number;
  body?:string;
  pointer?:string;
  expected?:JsonValue;
  maxMs?:number;
  comparison?:TimingComparison;
  restart?:true;
  concurrent?:true;
}
export type ApiObservation={stage:number;status:number;actualMs:number;actual?:JsonValue};
export interface ProcessSeries {
  samples:number[];
  rssBytes:number[];
  warmups:number;
  median:number;
  p95:number;
  outputDigest:string;
  hardware:string;
  method:'darwin-process-v1';
}
export interface Observation {
  roundTrip?:{post?:number;reload?:number;sent:boolean;readBack:boolean;changedRead:boolean};
  series?:ProcessSeries;
  responses?:ApiObservation[];
  /** Operation dispatch only. A completed path does not certify the outcome. */
  flowComplete?:boolean;
  assertions?:{step:number;passed:boolean;expected:string|boolean;actual?:string|boolean;scenario?:string}[];
  negativeControl?:{kind:'clearStorage'|'wrongResult';detected:boolean;scenario:string;failedAt?:number;observation:string};
  publicExamples?:number;
  jsonValid?: boolean;
  left?: Bounds3D;
  right?: Bounds3D;
  actual?: JsonValue;
  status?: number;
  actualMs?: number;
  viewport?: Dimensions;
  image?: Dimensions;
  visible?: boolean;
  changed?: boolean;
  match?: boolean;
  separate?: boolean;
  frame?: number;
  frames?: number;
  segmentIndex?: number;
  /** Argument to the public export API, not a wall-clock rendering speed. */
  requestedFps?: number;
}
export type ProbeSpec = { file: string } & (
  | { kind: 'json' }
  | { kind: 'data'; pointer: string; expected: JsonValue }
  | { kind: 'spatial'; left: string; right: string; relation: ProbeRelation }
  | { kind: 'api'; next?:ApiRequest[]; url: string; method: ApiMethod;
      body?: string; status: number; pointer?: string; expected?: JsonValue; maxMs?: number; comparison?: TimingComparison }
  | { kind:'fullstack'; width:number; height:number; handler:string; url:string;
      input:string; click:string; target:string; value:string; beforeText:string; text:string; pointer:string; status:number }
  | { kind: 'performance'; command: string; maxMs: number; comparison?: TimingComparison;
      samples?:number; warmups?:number; statistic?:'median'|'p95'; maxRssMiB?:number; expectedOutput?:string }
  | { kind: 'viewport' | 'interaction' | 'desktop'; width: number; height: number; target: string;
      click?: string; input?: string; value?: string; text?: string; beforeText?: string;
      repeatText?: string; separateFrom?: string }
);

export type CheckSpec =
  | { kind: 'diff'; target: string; operation?: DiffOperation }
  | { kind: 'document' }
  | { kind: 'workflow'; rule: 'noCommands' }
  | { kind: 'history'; repair?: boolean }
  | { kind: 'command'; command: string; exitCode?: number }
  | { kind: 'browser' | 'replay'; entry: string; width?: number; height?: number; fps?: number;
      selector?: string; assert?: 'visible'; screenshot?: true; visualReview?: boolean; entrySource?: 'unique' }
  | { kind: 'assertion'; probe: ProbeSpec; visualReview?: boolean };

// Every independent requirement is mandatory. An explicitly named group
// within one criterion may be satisfied by any one of its members.
export type VerificationCheck = CheckSpec & { id: string; anyOf?: string };

type Frozen = import('./runtime').FrozenRequirement;
export function hasVerificationTargets(spec: Frozen): spec is Frozen & Required<Pick<DecisionContract, 'constraints'>> {
  return spec.schemaVersion === 2 && !!spec.constraints && !!spec.acceptance.length &&
    spec.acceptance.every(c => !!c.checks?.length);
}
