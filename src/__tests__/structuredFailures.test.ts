// @vitest-environment node
import { expect, it } from 'vitest';
import { failure, RunFailure } from '../../server/failures';
import { extractTextToolCalls, providerIssue } from '../../server/adapters';

it('only decodes complete, explicitly tagged XML tool batches in compatibility mode', () => {
  const allowed = new Set(['read_file']);
  const data = '{"name":"read_file","arguments":{"path":"app.js"}}';
  const tag = '<tool_call>' + data + '</tool_call>';
  const batch = extractTextToolCalls('读取项目。\n' + tag + '\n' + tag, allowed);
  expect(batch.cleanText).toBe('读取项目。');
  expect(batch.toolCalls.map(c => c.arguments)).toEqual([{ path: 'app.js' }, { path: 'app.js' }]);
  for (const text of [data, '```json\n' + data + '\n```', '```xml\n' + tag + '\n```',
    '```tool_call\n' + data + '\n```', '例子 ' + tag, tag + '\n这是说明。',
    tag + '<tool_call>{', tag + tag.replace('read_file', 'other_tool'),
    tag.replace('}}', '},}'), '<tool_call>{"name":"read_file","arguments":null}</tool_call>']) {
    expect(extractTextToolCalls(text, allowed)).toEqual({cleanText:text,toolCalls:[]});
  }
});

it('keeps diagnostic wording separate from retry and budget decisions', () => {
  for (const message of ['无关文字','预算、权限、上下文、模型通通超时','HTTP 408 model not allowed','']) {
    expect(failure(new Error(message))).toMatchObject({cause:'unknown',retryable:false});
    expect(failure(new RunFailure('budget',message))).toMatchObject({cause:'budget',retryable:false});
    expect(failure(new RunFailure('model',message,true))).toMatchObject({cause:'model',retryable:true});
  }
});

it('uses structured provider status, code and param, never the translated message', () => {
  const message='HTTP 408 model not allowed max_tokens';
  expect(providerIssue(400,JSON.stringify({error:{message}}))).toMatchObject({
    failureCause:'unknown', accessDenied:false, lowerTokens:false, withoutTools:false, outcomeUnknown:false, retryable:false,
  });
  const issue = (code:string, param?:string) => providerIssue(400,JSON.stringify({error:{message:'x',code,param}}));
  expect(issue('model_not_found')).toMatchObject({failureCause:'model',accessDenied:true});
  expect(issue('context_length_exceeded')).toMatchObject({failureCause:'context',lowerTokens:true});
  expect(issue('invalid_parameter','tools')).toMatchObject({withoutTools:true});
  expect(issue('invalid_parameter','max_tokens')).toMatchObject({lowerTokens:true});
  expect(providerIssue(504,'upstream')).toMatchObject({outcomeUnknown:true,retryable:false});
  expect(providerIssue(429,'busy')).toMatchObject({outcomeUnknown:false,retryable:true});
});

it('defers an exhausted account pool without interpreting arbitrary error text',()=>{
  const issue=providerIssue(503,JSON.stringify({error:{code:503,type:'no_available_account'}}));
  expect(issue).toMatchObject({retryable:false,deferred:true,outcomeUnknown:false,failureCause:'environment'});
  expect(providerIssue(503,'no_available_account')).toMatchObject({retryable:true});
  expect(providerIssue(503,'{"error":{"message":"no_available_account"}}')).toMatchObject({retryable:true});
  expect(providerIssue(504,'{"error":{"type":"no_available_account"}}')).toMatchObject({outcomeUnknown:true,retryable:false});
});

it('pauses on a refused payment without retrying the same provider or interpreting error prose',()=>{
  for(const body of ['', 'unsupported tools','{"error":{"param":"max_tokens"}}']){
    expect(providerIssue(402,body)).toMatchObject({
      deferred:true, retryable:false, outcomeUnknown:false, failureCause:'environment',
      accessDenied:false, lowerTokens:false, withoutTools:false,
    });
  }
  expect(providerIssue(400,'{"error":{"message":"402 余额不足"}}').deferred).toBeFalsy();
});
