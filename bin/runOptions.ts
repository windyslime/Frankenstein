import readline from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import type { Readable, Writable } from 'node:stream';
import { isPermissionTier } from '../src/data/initialPolicies';
import { workBuddyConfigError,freeEndpoint,freeGatewayId } from '../src/services/workbuddy';
import { normalizeSecretKey } from '../server/keychain';
import type { PermissionTierId, TaskRecord } from '../src/types/domain';

export function parseProviderAdd(args: string[]) {
  const gateway = args.at(-1) === '--workbuddy' ? 'workbuddy' as const : undefined;
  const fields = gateway ? args.slice(0, -1) : args;
  const [name, baseUrl, explicitRef] = fields;
  if (fields.length < 2 || fields.length > 3 || fields.some(v => !v.trim() || v.startsWith('--')))
    throw new Error('用法 frankenstein provider add <名称> <BaseURL> [钥匙串引用] [--workbuddy]');
  const error = workBuddyConfigError({gateway, baseUrl, protocol:'openai-compatible'});
  if (error) throw new Error(error);
  if(gateway&&!freeEndpoint({gateway,baseUrl,protocol:'openai-compatible'}))
    throw Error('免费通道只支持本机 WorkBuddy 的 /v1 地址');
  const id = gateway?freeGatewayId:`custom-${Date.now()}`;
  const apiKeyRef = explicitRef ?? `KEYCHAIN://${id}_API_KEY`;
  normalizeSecretKey(apiKeyRef);
  return { id, name, baseUrl, apiKeyRef, gateway };
}

export function parseRun([prompt, ...args]: string[]) {
  if (!prompt?.trim() || prompt.startsWith('--')) throw new Error('请先填写任务描述');
  let policy: PermissionTierId | undefined;
  let workspace: string | undefined;
  let providerId: string | undefined;
  let tokenLimit:number|undefined,timeoutMs:number|undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const eq = token.indexOf('=');
    const name = eq < 0 ? token : token.slice(0,eq);
    const value = eq < 0 ? args[++i] : token.slice(eq+1);
    if (!value?.trim() || value.startsWith('--')) throw new Error('参数缺少值 ' + name);
    if (name === '--policy' && policy === undefined && isPermissionTier(value)) policy = value;
    else if (name === '--provider' && providerId === undefined && value.trim() === value && value.length <= 256) providerId = value;
    else if (name==='--tokens' && tokenLimit===undefined && /^[1-9]\d*$/.test(value)&&Number.isSafeInteger(Number(value)))
      tokenLimit=Number(value);
    else if (name==='--timeout-ms' && timeoutMs===undefined && /^[1-9]\d*$/.test(value)&&Number(value)>=100&&Number(value)<=86400000)
      timeoutMs=Number(value);
    else if (name === '--workspace' && workspace === undefined) workspace = value;
    else throw new Error('无效或重复的参数 ' + name + '。权限支持 review、sandbox、auto、turbo');
  }
  return { prompt: prompt.trim(), policy, workspace, providerId,tokenLimit,timeoutMs };
}

export function ask(input: Readable, output: Writable, question: string, signal?: AbortSignal) {
  return new Promise<string>(resolve => {
    if (input.destroyed || input.readableEnded || signal?.aborted) return resolve('');
    const rl = readline.createInterface({ input, output });
    const close = () => rl.close();
    const finish = (answer: string) => {
      signal?.removeEventListener('abort', close);
      resolve(answer);
    };
    rl.once('close', () => finish(''));
    rl.once('SIGINT', close);
    signal?.addEventListener('abort', close, {once:true});
    rl.question(question, answer => { finish(answer); close(); });
  });
}

// Exactly one live question, even when both executors request permission
// together. A decision in another window cancels the corresponding prompt.
export function permissionQueue(input: Readable, output: Writable, interactive: boolean,
  decide: (id:string, decision:'approved'|'rejected') => void) {
  const pending = new Map<string, string>();
  const answered = new Set<string>();
  let active: { id:string; controller:AbortController } | undefined;
  const next = async () => {
    if (active) return;
    while (pending.size) {
      const [id, detail] = pending.entries().next().value!;
      const controller = new AbortController();
      active = {id,controller};
      const answer = interactive
        ? await ask(input,output,'\n需要确认权限 ' + detail + '\n仅允许这一次吗？[y/N] ',controller.signal)
        : '';
      if (!interactive) output.write('非交互终端拒绝权限 ' + detail + '\n');
      if (pending.delete(id) && !controller.signal.aborted) {
        answered.add(id);
        decide(id,/^y(es)?$/i.test(answer.trim()) ? 'approved' : 'rejected');
      }
      active = undefined;
    }
  };
  return (stream: TaskRecord['stream']) => {
    pending.clear();
    for (const item of stream) {
      const p = item.permission;
      if (item.kind !== 'permission' || p?.decision !== 'pending' || answered.has(item.id)) continue;
      const quote = (s:string) => JSON.stringify(stripVTControlCharacters(s));
      pending.set(item.id,quote(p.commandOrResource) + '（' + quote(p.matchedRule) + '）');
    }
    if (active && !pending.has(active.id)) active.controller.abort();
    return next();
  };
}
