import { observesTarget, samePageTarget } from './proof';
import { RunFailure } from './failures';
import { isDeepStrictEqual } from 'node:util';
import type { FrozenRequirement } from '../src/types/runtime';
import type { Evidence } from '../src/types/domain';
import { hasVerificationTargets, type VerificationCheck } from '../src/types/verification';
import type { CoordinatorPlan } from './routing';
import type { Probe } from './probes';
import { usesBrowser, usesCommand } from './contract';

type PageCheck = Extract<VerificationCheck, { entry: string }>;
export interface TestPlan {
  publicMethods?: string[];
  protectedInputs?: {file:string;text:string}[];
  moduleCases?: import('./moduleChecks').ModuleCase[];
  soloGuard?: import('./soloProof').SoloGuard;
  // Explicit benchmark plans may omit the live, versioned obligations.
  obligations?: { criterion: string; check: VerificationCheck }[];
  pages?: PageCheck[];
  probes?: Probe[];
  parseJson?: string[];
  recipes?: import('../src/types/learning').Recipe[];
  commands: string[];
  noCommands: boolean;
  apiOnly?: true;
  browser: boolean;
  noBrowser?: boolean;
  replay: boolean;
  requireReplayEnd?: boolean;
}

export function compileVerification(spec: FrozenRequirement,
  suggestions: Pick<CoordinatorPlan, 'verificationCommands' | 'probes'> = {}): TestPlan {
  if (!hasVerificationTargets(spec)) throw new RunFailure('requirement', '请重新确认缺失的验证目标及执行限制');
  const noBrowser = spec.constraints.browser !== 'permitted';
  const apiOnly = spec.constraints.commands === 'permitted' && spec.constraints.apiOnly === true;
  const noCommands = spec.constraints.commands !== 'permitted' || apiOnly;
  const obligations = spec.acceptance.flatMap(c => c.checks!.map(check => ({ criterion: c.id, check })));
  const pages: PageCheck[] = [];
  const probes: Probe[] = [];
  const commands = new Set<string>();
  const ids = new Set<string>();
  for (const { criterion, check } of obligations) {
    if (!check.id || ids.has(check.id)) throw new RunFailure('requirement', '检查编号重复或为空');
    ids.add(check.id);
    const approvedHandler = apiOnly && check.kind === 'assertion' && check.probe.kind === 'api' && !check.anyOf;
    if ((noBrowser && usesBrowser(check)) || (noCommands && usesCommand(check) && !approvedHandler) ||
        (check.kind === 'workflow' && spec.constraints.commands !== 'forbidden'))
      throw new RunFailure('requirement', criterion + ' 的必验项与执行限制冲突，请重新确认');
    switch (check.kind) {
      case 'browser': case 'replay':
        if (!check.entry) throw new RunFailure('requirement', criterion + ' 缺少页面入口');
        if (!pages.some(page => samePageTarget(page, check))) pages.push(check);
        break;
      case 'command': commands.add(check.command); break;
      case 'assertion': probes.push({ ...check.probe, criterion }); break;
      case 'diff': case 'document': case 'workflow': case 'history': break;
      default: throw new RunFailure('requirement', '无法识别必验项');
    }
  }
  if (!noCommands) for (const cmd of suggestions.verificationCommands ?? []) commands.add(cmd.trim());
  for (const probe of suggestions.probes ?? []) {
    if ((noBrowser && 'width' in probe) ||
        (noCommands && (probe.kind === 'performance' || probe.kind === 'api'))) continue;
    if (!probes.some(p => isDeepStrictEqual(p, probe))) probes.push(probe);
  }
  return { ...(apiOnly && { apiOnly: true as const }), obligations, pages, probes, commands: [...commands], noCommands, noBrowser,
    browser: pages.length > 0, replay: pages.some(p => p.kind === 'replay') };
}

// Assign identifiers only to observations made against the declared target.
// Qualification independently checks the parameters and the result.
export function observedChecks(plan: TestPlan, e: Omit<Evidence, 'id'>) {
  return plan.obligations?.filter(({criterion,check}) => check.kind !== 'history' && observesTarget(check,criterion,e))
    .map(({check}) => check.id);
}
