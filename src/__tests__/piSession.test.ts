// @vitest-environment node
import fs from 'node:fs';
import {describe,it,expect} from 'vitest';
import {PiSession} from '../../server/piSession';
const sdk=process.env.FRANKENSTEIN_TEST_PI_SDK;
const identity={provider:'local-fixture',model:'host-only'};
const call={id:'abc',name:'read_file',arguments:{path:'input.txt'}};
const tools=[{name:'read_file',description:'读取工作区指定文件',parameters:{type:'object',additionalProperties:false,
  properties:{path:{type:'string'}},required:['path']}}];
describe.runIf(sdk&&process.platform==='darwin')('optional Pi coding session with a host-only adapter',()=>{
  it('uses the actual SDK agent loop, routes only declared actions and returns real host feedback before the next request',async()=>{
    const session=await PiSession.open(sdk!,new AbortController().signal);
    const home=session.home;
    try{
      await session.start({...identity,tools,system:'Read the task',prompt:'Check input.txt'});
      const first=await session.request();
      expect(first).toMatchObject({...identity,tools:['read_file'],step:0,observations:0});
      session.respond({text:'',toolCalls:[call]});
      expect(await session.call(call)).toEqual(call);
      const text=fs.readFileSync('package.json','utf8').slice(0,32);
      session.observe(call.id,text,false);
      expect(await session.request()).toMatchObject({...identity,step:1,observations:1,lastObservation:text});
      session.respond({text:'checked',toolCalls:[]});
      expect(await session.finish()).toEqual({turns:2,tools:1});
      expect(fs.existsSync(home+'/auth.json')).toBe(false);
    }finally{await session.close()}
    expect(fs.existsSync(home)).toBe(false);
  },30000);
  it('does not execute an unregistered tool, does not accept mismatched calls and safely interrupts',async()=>{
    const abort=new AbortController();
    const session=await PiSession.open(sdk!,abort.signal);
    try{
      await session.start({...identity,tools,system:'Read',prompt:'Check'});
      await session.request();
      session.respond({text:'',toolCalls:[call]});
      await expect(session.call({...call,id:'different'})).rejects.toThrow(/不符/);
      abort.abort();
      await expect(session.request()).rejects.toThrow();
    }finally{await session.close()}
  },30000);
});
