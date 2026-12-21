// @vitest-environment node
import {expect,it} from 'vitest';
import {runLoopControl} from '../../scripts/evaluation/nativeControls';

it.runIf(process.env.FRANKENSTEIN_TEST_NATIVE_CLI==='1').each(['pi-cli','opencode'] as const)(
  'collects real %s file and command feedback inside a disposable profile',async arm=>{
    const r=await runLoopControl(arm);
    expect(r.status).toBe(0);
    expect(r.model).toBe('offline-fixture');
    expect(r.actions).toEqual(['read','check-fail','edit','check-pass','finish']);
    expect(r.delivered).toBe(true);
    expect(r.scope).toBe('offline-control');
    expect(r.calls).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(r)).not.toMatch(/Bearer|Users\/|CHAT_API|node_modules/);
  },60000,
);

it.runIf(process.platform==='darwin').each(['native',...(process.env.FRANKENSTEIN_TEST_PI_SDK?['pi-sdk']:[])] as const)(
  'uses the same public task and feedback in a real %s single-session host',async arm=>{
    const {runHostControl,controlDigest}=await import('../../scripts/evaluation/hostControls');
    const r=await runHostControl(arm==='native'?'native':'pi-sdk');
    expect(r).toMatchObject({...controlDigest,model:'offline-fixture',scope:'offline-control',
      calls:5,status:0,delivered:true,actions:['read','check-fail','edit','check-pass','finish']});
    expect(r.audit).toMatchObject({sessions:1,inputs:1,checks:true,package:true});
    expect(JSON.stringify(r)).not.toMatch(/Bearer|Users\/|CHAT_API|node_modules/);
  },20000,
);
