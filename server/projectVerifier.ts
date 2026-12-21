import {createHash} from 'node:crypto';
import type {IsolatedCommand} from './tools';
import type {CommandExecutionResult} from './policy';
import type {CompetitionMeasurement} from '../src/types/domain';
import {workspaceRevision} from './snapshots';

export const projectCheckName='project-check';

export type ProjectObjective=Pick<CompetitionMeasurement,'id'|'label'|'direction'|'samples'>;
interface ProjectOptions {
  /** Opt in only for an immutable, isolated recipe with all inputs pinned. */
  reuse?: boolean;
  objective?: ProjectObjective;
  timeoutMs?: number;
  assertReady?():void;
}

/** Only a host may register a recipe. Neither the project nor an inference
 * can supply arguments, replace the check or turn it into a shell. */
export function buildProjectVerifier(identity:string, run:IsolatedCommand, options:ProjectOptions={}):IsolatedCommand {
  if(!identity.trim())throw new Error('项目检查缺少版本标识');
  const objective=options.objective&&{...options.objective};
  if(objective&&(!objective.id.trim()||!objective.label.trim()||!['min','max'].includes(objective.direction)||
      !Number.isSafeInteger(objective.samples)||objective.samples<1))throw new Error('项目度量登记不完整');
  if(options.timeoutMs!==undefined&&(!Number.isSafeInteger(options.timeoutMs)||options.timeoutMs<1))
    throw new Error('项目测量超时配置无效');
  const cache=options.reuse?new Map<string,CommandExecutionResult>():undefined;
  const version=cache||objective?JSON.stringify([identity,!!cache,objective,...(options.timeoutMs?[options.timeoutMs]:[])]):identity;
  const projectCheck=createHash('sha256').update(version).digest('hex');
  const verify:IsolatedCommand=async(command,dir,timeout,signal)=>{
    signal.throwIfAborted();
    if(command!==projectCheckName)return {command,exitCode:126,durationMs:0,lines:['未登记这条项目检查']};
    options.assertReady?.();
    const revision=cache?workspaceRevision(dir):'';
    const prior=cache?.get(revision);
    if(prior)return {...structuredClone(prior),reused:true};
    const {measurement,...result}=await run(command,dir,timeout,signal);
    signal.throwIfAborted();
    if(result.command!==command)throw new Error('检查结果与登记命令不一致');
    if(result.exitCode!==0)return result;
    if(objective&&(!measurement||measurement.id!==objective.id||measurement.label!==objective.label||
        measurement.direction!==objective.direction||measurement.samples!==objective.samples||
        !Number.isFinite(measurement.value)||typeof measurement.feedback!=='string'))
      return {command,exitCode:126,durationMs:result.durationMs,lines:['项目检查未提供匹配的可信度量']};
    const verified=objective?{...result,measurement}:result;
    if(cache){
      if(cache.size>=64)cache.delete(cache.keys().next().value!);
      cache.set(revision,structuredClone(verified));
    }
    return verified;
  };
  const comparison = cache && objective && options.timeoutMs ? {comparisonTimeoutMs: options.timeoutMs} : {};
  return Object.freeze(Object.assign(verify,{projectCheck,...comparison}));
}
