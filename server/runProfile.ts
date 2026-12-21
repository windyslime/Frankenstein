import type { DeliveryMode } from '../src/types/domain';
import type { ProjectStrategy, RunProfile, Capability } from '../src/types/runtime';
import {parsePublicScope} from './singleControl';
export const capabilities:readonly Capability[]=[
  'messages','claims','facts','integration','competition','independentReview','memory','takeover'
];

// Host-only controls. No prompt, tool or HTTP request may relax a contract,
// verification requirement, model restriction, spending limit or permission.
export function readProfile(value?:string,scope=process.env.FRANKENSTEIN_PUBLIC_SCOPE):RunProfile|undefined {
  if(value===undefined)return;
  if(value==='single')return {arm:'single',disabled:[...capabilities],scope:parsePublicScope(JSON.parse(scope??'null'))};
  if(value==='first')return {arm:'first',disabled:['memory']};
  const [arm,...items]=value.split(',');
  const disabled=items as Capability[];
  if((arm!=='product'&&arm!=='one'&&arm!=='independent')||items.some(v=>!capabilities.includes(v as Capability))||
    new Set(items).size!==items.length||arm==='independent'&&disabled.includes('competition'))
    throw Error('开发对照配置无效，请核对运行组和能力名称');
  return {arm,disabled};
}
export function validateProfile(value?:RunProfile) {
  if(!value)return;
  if(value.arm==='single'){
    if(value.disabled.join(',')!==capabilities.join(',')||!value.scope)throw Error('单会话对照配置不完整');
    return readProfile('single',JSON.stringify(value.scope));
  }
  if(value.scope)throw Error('对照范围与运行组不符');
  if(value.arm==='first' && (value.disabled.length!==1||value.disabled[0]!=='memory'))
    throw Error('首次独立评测仅关闭记忆');
  return readProfile(value.arm==='first'?'first':[value.arm,...value.disabled].join(','));
}
export const enabled=(profile:RunProfile|undefined,capability:Capability)=>!profile?.disabled.includes(capability);
export function applyProfile(profile:RunProfile|undefined,current:ProjectStrategy|undefined):ProjectStrategy|undefined {
  if(enabled(profile,'memory'))return current;
  return {version:current?.version??'isolated.1',models:current?.models??[],settings:{...current?.settings,recall:'off'}};
}

export function routeProfile(profile:RunProfile|undefined,route:{mode:DeliveryMode;reason:string}) {
  if(profile?.arm==='one')return {mode:'standard' as const,reason:'同一件需求交给一位执行者'};
  if(profile?.arm==='independent')return {mode:'compete' as const,reason:'独立副本，统一择优'};
  if(route.mode==='compete'&&!enabled(profile,'competition'))
    return {mode:'standard' as const,reason:'对照组关闭竞争'};
  return route;
}
