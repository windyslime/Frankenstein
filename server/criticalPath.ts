import type { CriticalWorkflow, WorkNode } from '../src/types/runtime';
import { RunFailure } from './failures';

const fields=['action','expected','risk','impact','experiment'] as const;
const detail={type:'string',minLength:1,maxLength:512};
export function focusSchema(criteria:string[]){
  return {type:'object',additionalProperties:false,required:['criterion',...fields],
    properties:{criterion:{type:'string',enum:criteria},...Object.fromEntries(fields.map(k=>[k,detail]))}};
}

// A planning decision is data. It never becomes an executable command,
// new criterion, test result, permission or work queue by itself.
export function readFocus(raw:unknown,acceptance:string[],alreadyChosen:boolean):CriticalWorkflow|undefined{
  if(raw===undefined)return;
  const f=raw as CriticalWorkflow;
  if(alreadyChosen||!f||typeof f!=='object'||Array.isArray(f)||!acceptance.includes(f.criterion)||
    Object.keys(f).length!==fields.length+1||
    fields.some(k=>typeof f[k]!=='string'||!f[k].trim()||f[k].length>detail.maxLength))
    throw new RunFailure('planning','依赖图无效，关键流程只能指定一次，须对应本节点必验项，完整描述操作、结果、风险、代价和实验');
  return structuredClone(f);
}

// The DAG is validated before ranking. Every predecessor of a nominated
// workflow takes precedence over noncritical work competing for the same
// capacity. Inside each group prefer the longer remaining path. Ties use
// original plan order. A free unrelated lane need never wait.
export function priorities(nodes:WorkNode[]){
  const rank=new Map<string,number>();
  function visit(node:WorkNode):number{
    const saved=rank.get(node.id);
    if(saved!==undefined)return saved;
    const tails=nodes.filter(n=>n.dependencies.includes(node.id)).map(visit);
    const score=(node.focus?nodes.length:0)+Math.max(0,...tails.map(n=>n+1));
    rank.set(node.id,score);
    return score;
  }
  nodes.forEach(visit);
  return rank;
}
