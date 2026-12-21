// @vitest-environment node
import {expect,it} from 'vitest';

const arms=process.env.FRANKENSTEIN_TEST_PI_SDK?['native','pi-sdk'] as const:['native'] as const;
it.runIf(process.platform==='darwin').each(arms)(
  'negotiates, rebuilds and independently exercises the published multi-module version on %s',async arm=>{
    const {runTeamControl}=await import('../../scripts/evaluation/teamControl');
    const result=await runTeamControl(arm);
    const out=result.output;
    expect(out.delivered,JSON.stringify(out)).toBe(true);
    expect(out).toMatchObject({inputs:1,agreements:3,unresolved:0,versions:[2,2,2],
      notes:1,independent:true,package:true,checks:[true,true,true],sawChange:true});
    expect(out.joins).toEqual(expect.arrayContaining([
      expect.objectContaining({members:['scan','label'],outcome:'passed',scenario:expect.stringMatching(/^node --test frank-examples-/)}),
      expect.objectContaining({outcome:'blocked',scenario:'node --test'}),
    ]));
    expect(result.record.confirmedDefects).toBe(0);
    expect(result.peak).toBeGreaterThanOrEqual(2);
    expect(out.published).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(result)).not.toMatch(/Bearer|Users\/|CHAT_API|node_modules/);
  },60000,
);
it.runIf(process.platform==='darwin')('keeps a clean but uncited candidate out of the working tree',async()=>{
  const {runTeamControl}=await import('../../scripts/evaluation/teamControl');
  const {output}=await runTeamControl('native',true);
  expect(output.delivered).toBe(false);
  expect(output.published).toBeUndefined();
  expect(JSON.stringify(output.errors)).toContain('引用');
  expect(output.gaps).toContain('盲审未明确通过');
},60000);
