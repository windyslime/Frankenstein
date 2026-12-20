// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { streamModelCompletion, syncModelsFromProviderEndpoint } from '../../server/adapters';
import { SecretVault } from '../../server/keychain';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { tmpdir } from 'node:os';

it('accepts Pi-style model metadata and retains explicit smaller context settings on sync', async () => {
  const provider = INITIAL_PROVIDERS.find(p => p.id === 'deepseek')!;
  const vault = new SecretVault(tmpdir());
  vi.spyOn(vault,'getSecret').mockReturnValue('fixture');
  const data = [
    {id:'custom',contextWindow:900000,maxTokens:400000},
    {id:'server',context_length:'800000',maxOutputTokens:'320000'},
    {id:'deepseek-flash',max_output_tokens:0,max_completion_tokens:'invalid'},
  ];
  vi.stubGlobal('fetch',vi.fn().mockImplementation(async()=>Response.json({data})));
  try {
    const {models} = await syncModelsFromProviderEndpoint(provider,[],vault);
    expect(models[0]).toMatchObject({maxContextTokens:900000,effectiveContextTokens:900000,maxOutputTokens:400000});
    expect(models[1]).toMatchObject({maxContextTokens:800000,effectiveContextTokens:800000,maxOutputTokens:320000});
    expect(models[2].maxOutputTokens).toBeUndefined();
    models[0].effectiveContextTokens=76000;
    const next = await syncModelsFromProviderEndpoint(provider,models,vault);
    expect(next.models[0].effectiveContextTokens).toBe(76000);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('reduces an explicitly rejected output request proportionally and learns a reported ceiling', async () => {
  const provider = INITIAL_PROVIDERS.find(p => p.id === 'deepseek')!;
  const vault = new SecretVault(tmpdir());
  vi.spyOn(vault, 'getSecret').mockReturnValue('fixture');
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({data:[{id:'deepseek-flash', max_output_tokens:120000}]}))
    .mockResolvedValueOnce(Response.json({error:{param:'max_tokens',code:'invalid_parameter'}}, {status:400}))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const {models} = await syncModelsFromProviderEndpoint(provider, [], vault);
    await streamModelCompletion({provider, model:models[0], vault, signal:new AbortController().signal,
      systemPrompt:'test',userPrompt:'hello',onDelta:vi.fn()});
    expect(fetchMock.mock.calls.slice(1).map(([,init])=>JSON.parse(init.body).max_tokens)).toEqual([120000,60000]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('syncs the official DeepSeek catalog and streams Flash with its own key', async () => {
  const provider = INITIAL_PROVIDERS.find(p => p.id === 'deepseek')!;
  const vault = new SecretVault(tmpdir());
  const lookup = vi.spyOn(vault, 'getSecret').mockReturnValue('fixture');
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const { models } = await syncModelsFromProviderEndpoint(provider, [], vault);
    expect(models).toMatchObject([true, false].map(vision => ({
      maxContextTokens: 1000000, capabilities: { reasoning: true, vision, toolCalls: true },
    })));
    const result = await streamModelCompletion({
      provider, model: models[0], vault, signal: new AbortController().signal,
      systemPrompt: 'test', userPrompt: 'hello', onDelta: vi.fn(),
    });
    expect(result.text).toBe('ok');
    expect(models[0].effectiveContextTokens).toBe(1_000_000);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).max_tokens).toBe(384_000);
    expect(lookup).toHaveBeenCalledWith('KEYCHAIN://DEEPSEEK_API_KEY');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://api.deepseek.com/v1/models', 'https://api.deepseek.com/v1/chat/completions',
    ]);
    expect(fetchMock.mock.calls[1][1].headers.authorization).toBe('Bearer fixture');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('restricts the short first pass to direct Flash and leaves the default, rework and other providers alone',async()=>{
  const provider = INITIAL_PROVIDERS.find(p=>p.id==='deepseek')!;
  const vault = new SecretVault(tmpdir());
  vi.spyOn(vault,'getSecret').mockReturnValue('fixture');
  const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({data:[{id:'deepseek-flash'},{id:'deepseek-v4-pro'}]}))
    .mockImplementation(async()=>new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
  vi.stubGlobal('fetch',fetchMock);
  try {
    const {models}=await syncModelsFromProviderEndpoint(provider,[],vault);
    const base={provider,model:models[0],vault,signal:new AbortController().signal,
      systemPrompt:'test',userPrompt:'hello',onDelta:vi.fn()};
    await streamModelCompletion(base);
    await streamModelCompletion({...base,flashReasoning:'disabled'});
    await streamModelCompletion({...base,flashReasoning:'disabled',model:models[1]});
    await streamModelCompletion({...base,flashReasoning:'disabled',provider:{...provider,baseUrl:'https://example.invalid/v1'}});
    await streamModelCompletion({...base,flashReasoning:'low'});
    const bodies=fetchMock.mock.calls.slice(1).map(([,init])=>JSON.parse(init.body));
    expect(bodies.map(b=>b.thinking)).toEqual([undefined,{type:'disabled'},undefined,undefined,undefined]);
    expect(bodies.map(b=>b.reasoning_effort)).toEqual([undefined,undefined,undefined,undefined,'low']);
  }finally{
    vi.unstubAllGlobals();
  }
});

it('recovers screenshot and reasoning support from a stale direct catalog without relabeling proxies',async()=>{
  const fs=await import('node:fs');
  const {FrankensteinDatabase}=await import('../../server/db');
  const {INITIAL_MODELS}=await import('./models');
  const provider=INITIAL_PROVIDERS.find(p=>p.id==='deepseek')!;
  const dir=fs.mkdtempSync(tmpdir()+'/frank-flash-catalog-');
  const db=new FrankensteinDatabase(dir,dir);
  const model={...INITIAL_MODELS[0],id:'deepseek:deepseek-flash',providerId:'deepseek',modelId:'deepseek-flash',
    capabilities:{...INITIAL_MODELS[0].capabilities,reasoning:false,vision:false}};
  try{
    db.saveProviders([provider]);
    db.saveModels([model,{...model,id:'deepseek:some-model',modelId:'some-model'}]);
    expect(db.getModels()[0].capabilities).toMatchObject({vision:true,reasoning:true});
    expect(db.getModels()[1].capabilities.vision).toBe(false);
    db.saveProviders([{...provider,baseUrl:'https://proxy.invalid/v1'}]);
    expect(db.getModels()[0].capabilities).toMatchObject({vision:false,reasoning:false});
  }finally{db.close();fs.rmSync(dir,{recursive:true,force:true});}
});
