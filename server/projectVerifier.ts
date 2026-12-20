import {createHash} from 'node:crypto';
import type {IsolatedCommand} from './tools';

export const projectCheckName='project-check';

/** Only a host may register a recipe. Neither the project nor an inference
 * can supply arguments, replace the check or turn it into a shell. */
export function buildProjectVerifier(identity:string, run:IsolatedCommand):IsolatedCommand {
  if(!identity.trim())throw new Error('项目检查缺少版本标识');
  const projectCheck=createHash('sha256').update(identity).digest('hex');
  const verify:IsolatedCommand=async(command,dir,timeout,signal)=>{
    signal.throwIfAborted();
    if(command!==projectCheckName)return {command,exitCode:126,durationMs:0,lines:['未登记这条项目检查']};
    return run(command,dir,timeout,signal);
  };
  return Object.freeze(Object.assign(verify,{projectCheck}));
}
