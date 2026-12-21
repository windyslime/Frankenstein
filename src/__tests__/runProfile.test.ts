// @vitest-environment node
import {expect,it} from 'vitest';
import {capabilities,readProfile,applyProfile,routeProfile} from '../../server/runProfile';
import {collaborationTools} from '../../server/teamTools';
import type {TeamSeat} from '../../server/teamTools';

it('fixes eight independent host controls and never relaxes authority or the first-run profile',()=>{
  expect(capabilities).toHaveLength(8);
  expect(readProfile(undefined)).toBeUndefined();
  for(const capability of capabilities)expect(readProfile('product,'+capability)).toEqual({arm:'product',disabled:[capability]});
  expect(readProfile('first')).toEqual({arm:'first',disabled:['memory']});
  expect(applyProfile(readProfile('first'),undefined)?.settings.recall).toBe('off');
  expect(applyProfile(readProfile('product'),undefined)).toBeUndefined();
  for(const value of ['first,review','product,,memory','independent,competition','other','product,budget','product,memory,memory'])
    expect(()=>readProfile(value)).toThrow();
  expect(routeProfile(readProfile('one'),{mode:'cooperate',reason:'plan'}).mode).toBe('standard');
  expect(routeProfile(readProfile('independent'),{mode:'cooperate',reason:'plan'}).mode).toBe('compete');
  expect(routeProfile(readProfile('product,competition'),{mode:'compete',reason:'metric'}).mode).toBe('standard');
});
it('retains mandatory decisions but does not offer a disabled coordination channel',()=>{
  const seat={board:{snapshot:()=>({tasks:[{id:'a'},{id:'b'}]})},lease:{id:'a'},
    disabled:['messages','claims','facts']} as unknown as TeamSeat;
  const tools=collaborationTools(seat);
  expect(tools.map(t=>t.name)).toEqual(['team_status','team_message','team_ack']);
  const msg=tools.find(t=>t.name==='team_message')!;
  expect(JSON.stringify(msg.parameters)).not.toContain('"b"');
});
