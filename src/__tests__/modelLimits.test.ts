// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { assistantTurn, fitOutput, maximumOutput, modelContext, projectedInput } from '../../server/modelLimits';
import { estimateRequest } from '../../server/context';
import { publicMessages } from '../../server/protocol';
import { parsePreferences } from '../../server/budget';

const flash = { providerId: 'deepseek', modelId: 'deepseek-flash' };
const proxy = { providerId: 'workbuddy-gateway', maxContextTokens: 1_000_000, effectiveContextTokens: 300_000 };

describe('Pi 1.10 output sizing', () => {
  it('leaves total tokens unbounded by default and accepts a larger explicit budget', () => {
    expect(parsePreferences({}).tokenLimit).toBeUndefined();
    expect(parsePreferences({tokenLimit: 350_000_000}).tokenLimit).toBe(350_000_000);
    for (const tokenLimit of [0,-1,1.5,Number.MAX_SAFE_INTEGER + 1,Infinity,'350000000'])
      expect(() => parsePreferences({tokenLimit})).toThrow();
  });

  it('uses a request override in place of the profile default, within the provider and context limits', () => {
    expect(fitOutput(flash,1000,400_000)).toBe(400_000);
    expect(fitOutput({...flash,maxOutputTokens:140_000},1000,400_000)).toBe(140_000);
    expect(fitOutput(flash,600_000,400_000)).toBe(310_000);
  });
  it.each([
    [flash, 384_000],
    [{ ...proxy, modelId: 'minimax-m4' }, 262_144],
    [{ ...proxy, modelId: 'glm-5.4' }, 131_072],
    [{ providerId: 'openrouter', modelId: 'minimax/minimax-m4' }, 524_288],
    [{ ...proxy, modelId: 'unknown-local-model' }, 16_384],
    [{ ...proxy, modelId: 'glm-5.4', maxOutputTokens: 80_000 }, 80_000],
  ] as const)('maps %j to its output ceiling', (model, ceiling) => {
    expect(maximumOutput(model)).toBe(ceiling);
    expect(fitOutput(model, 1000)).toBe(ceiling);
  });

  it('uses the full direct window for a legacy placeholder and honors smaller configured contexts', () => {
    expect(modelContext({ ...flash, maxContextTokens: 128000, effectiveContextTokens: 1000000 })).toBe(1_000_000);
    expect(modelContext({ ...flash, maxContextTokens: 128000, effectiveContextTokens: 64000 })).toBe(64_000);
    expect(modelContext({ ...flash, maxContextTokens: 128000, effectiveContextTokens: 128000 })).toBe(128_000);
    expect(fitOutput({ ...flash, effectiveContextTokens: 64_000 }, 4_000)).toBe(55_904);
  });

  it.each([
    [0, 384_000], [600_000, 310_000], [840_000, 34_000],
    [850_000, 32_768], [963_136, 32_768], [975_000, 20_904], [999_999, 1],
  ])('sizes a response after %i input tokens', (input, expected) => {
    expect(fitOutput(flash, input)).toBe(expected);
    expect(fitOutput(flash, input, 2000)).toBe(Math.min(expected, 2000));
  });

  it('accounts for image blocks, tool definitions, assistant actions and tool results', () => {
    const tools = [{name:'read_file', description:'Read', parameters:{type:'object' as const,properties:{}}}];
    const call = {id:'1',name:'read_file',arguments:{path:'demo.txt'}};
    const count = projectedInput([
      {role:'system',content:'rules'},
      {role:'user',content:'read',imageDataUrls:['data:image/png;base64,AAAA']},
      {role:'assistant',reasoning:'brief',content:'',toolCalls:[call]},
      {role:'tool',toolCallId:'1',name:'read_file',content:'example'},
    ], tools);
    expect(count).toBe(Math.ceil(JSON.stringify(tools).length/3.5) + 2 + Math.ceil(4804/3.5) +
      Math.ceil((5 + 9 + JSON.stringify(call.arguments).length)/3.5) + 2);
  });

  it('counts only trailing messages on top of the latest measured usage, including previously billed tools', () => {
    const tools = [{name:'read_file',description:'Read',parameters:{type:'object' as const,properties:{}}}];
    const answer = { text:'ok',reasoning:'',toolCalls:[],inputTokens:890_000,outputTokens:80_000 };
    const history = [
      {role:'system' as const, content:'earlier instructions'},
      assistantTurn({...answer,inputTokens:400_000}),
      {role:'user' as const,content:'more'},
      assistantTurn(answer),
      {role:'tool' as const,toolCallId:'1',name:'read_file',content:'12345678'},
    ];
    expect(projectedInput(history,tools)).toBe(970_003);
    expect(fitOutput(flash,projectedInput(history,tools))).toBe(25_901);
    expect(JSON.stringify(publicMessages(history))).not.toContain('contextTokens');
  });

  it('ignores incomplete or estimated usage in a prefix', () => {
    const reply = {text:'test',reasoning:'',toolCalls:[],inputTokens:800_000,outputTokens:100};
    for (const change of [{estimatedOutput:true},{inputTokens:undefined},{incompleteStream:true},{error:'failed'},{outputTokens:-1}]) {
      expect(projectedInput([assistantTurn({...reply,...change})])).toBe(2);
    }
  });
});

it('reserves image input for visual review independently of compressed byte size',()=>{
  const image=(n:number)=>'data:image/png;base64,'+'A'.repeat(n);
  const estimate=(...urls:string[])=>estimateRequest([{role:'user',content:'核对网页',imageDataUrls:urls}]);
  expect(estimate(image(8))-estimate()).toBe(Math.ceil(4800/3.5));
  expect(estimate(image(8),image(240000))).toBe(estimate()+2*Math.ceil(4800/3.5));
  expect(estimateRequest([assistantTurn({text:'done',reasoning:'',toolCalls:[],inputTokens:20000,outputTokens:3000}),
    {role:'user',content:'x',imageDataUrls:[image(12)]}])).toBeGreaterThanOrEqual(23000+Math.ceil(4801/3.5));
});
