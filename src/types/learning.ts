export type MemoryType = 'user' | 'project' | 'model' | 'experience';
export type KnowledgeState = 'observation' | 'candidate' | 'verified' | 'degraded' | 'invalid';
export type PreferenceRole = 'head' | 'right_arm' | 'left_arm';
export interface MemoryEntry {
  scopeHash?: string;
  role?: PreferenceRole;
  id: string;
  kind: MemoryType;
  text: string;
  source: string;
  state: KnowledgeState;
  enabled: boolean;
  version: string;
  updatedAt: string;
  problem?: string;
  appliesTo?: string;
  rootCause?: string;
  method?: string;
  evidence: string[];
  origins?: {run:string;version:string}[];
  successes: number;
  failures: number;
  reliability: number | null;
  lastVerified?: string;
}
export interface Observation {
  run: string;
  candidate: string;
  model: string;
  version: string;
  category: string;
  difficulty: string;
  role: 'execution' | 'repair' | 'review';
  objective: boolean | null;
  delivered: boolean;
  confidence: number | null;
  tokens: number;
  cost: number | null;
  elapsed: number | null;
  checks: Record<string, boolean>;
  defects: string[];
  reworks: number;
  window: number;
  date: string;
}
export interface Reliability {
  count: number;
  uncertain: boolean;
  brier: number | null;
  ece: number | null;
  bins: { count: number; mean: number; actual: number }[];
}
export interface ModelProfile {
  model: string;
  version: string;
  category: string;
  difficulty: string;
  role: Observation['role'];
  samples: number;
  successes: number;
  avgReworks: number;
  avgLatency: number | null;
  avgCost: number | null;
  avgTokens: number;
  window: number;
  reliability: Reliability;
  defects: string[];
}
export interface PairProfile {
  a: string;
  b: string;
  count: number;
  failedTogether: number;
  complement: number;
  correlation: number | null;
  uncertain: boolean;
}
export interface RecipeScope {
  mode: import('./domain').WorkMode;
  category: string;
  tier: import('./domain').PermissionTierId;
  constraintsHash: string;
}
export interface Recipe {
  scope?: RecipeScope;
  id: string;
  version: number;
  state: 'candidate' | 'tested' | 'active' | 'disabled';
  kind: 'syntax' | 'json' | 'page';
  file: string;
  created: string;
  evidence: string[];
  origins?: {run:string;version:string}[];
  tests: string[];
  permission: 'isolated-read';
  reviewedAt?: string;
}
export interface ProjectKnowledge {
  revision: string;
  enabled: boolean;
  entries: MemoryEntry[];
  profiles: ModelProfile[];
  pairs: PairProfile[];
  recipes: Recipe[];
}
