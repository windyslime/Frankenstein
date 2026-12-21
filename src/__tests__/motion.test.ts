// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {it,expect} from 'vitest';
import {readFlows,pageSurvey,flowReport,type Survey} from '../../server/userFlows';
import {inspectWorkspaceWebpage} from '../../server/headlessInspect';

const press={act:'click',target:'#run'};
const period={act:'motion',target:'#board',ms:960,minChanges:4};
const flows=(...steps:unknown[])=>readFlows(JSON.stringify({flows:[{goal:'检查实际显示区域的时间变化',steps}]}));
it('only accepts bounded observation intervals after real action and static selectors',()=>{
  expect(flows(press,period)).toHaveLength(1);
  for(const edit of [{ms:10},{ms:2700},{ms:1.5},{minChanges:0},{minChanges:1},{minChanges:999},
    {target:'*'},{target:'#a, #b'},{rect:[0,0,2,2]},{file:'/tmp/screen'}]){
    expect(flows(press,{...period,...edit})).toHaveLength(0);
  }
  expect(flows(period)).toHaveLength(0);
  expect(flows({act:'wait',ms:300},period)).toHaveLength(0);
  expect(flows(press,period,period)).toHaveLength(0);
  expect(flows(press,{act:'wait',ms:2400},{act:'wait',ms:2300},{...period,ms:1400})).toHaveLength(0);
});
it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1').each([true,false])(
  'observes a real Chromium clip and ignores an unrelated repaint (target moving=%s)',async moving=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-motion-'));
    try{
      fs.writeFileSync(path.join(root,'index.html'),`<!doctype html><style>
        button{padding:14px}#board,aside{width:240px;height:160px;background:#104575}</style>
        <button id="run">Play</button><div id="board"></div><aside></aside><output id="result">ready</output>
        <script>
        document.querySelector('button').onclick=()=>{
          document.querySelector('output').innerText='live';
          let n=0;
          setInterval(()=>{
            document.querySelector('aside').style.background=n%2?'red':'blue';
            if(${moving})document.querySelector('#board').style.background=n%2?'#ff4800':'#174977';
            n++;
          },65);
        };
        </script>`);
      const [flow]=flows(press,period,{act:'assert',field:'text',target:'#result',equals:'live'});
      expect(flow).toBeDefined();
      const probe=await inspectWorkspaceWebpage({workspacePath:root,waitMs:150,isolatedWorld:true,driveInput:true,
        evalScript:pageSurvey(flow.steps),screenshotAbsPath:path.join(root,'shot.png'),
        signal:new AbortController().signal});
      expect(probe.evalError).toBeFalsy();
      const survey=probe.evalResult as Survey;
      expect(survey.trace[1],JSON.stringify(survey.trace)).toHaveProperty('motion');
      const clip=survey.trace[1].motion!;
      expect(clip.source).toBe('chromium-compositor');
      expect(clip.durationMs).toBeGreaterThanOrEqual(950);
      expect(clip.frames).toBeGreaterThan(3);
      expect(clip.samples.length).toBeGreaterThan(1);
      expect(clip.samples.length).toBeLessThanOrEqual(8);
      expect(clip.samples[0].digest).toMatch(/^[a-f0-9]{64}$/);
      expect(survey.complete,JSON.stringify(survey.trace)).toBe(moving);
      if(moving){
        expect(clip.changes).toBeGreaterThanOrEqual(4);
        expect(clip.updatesPerSecond).toBeGreaterThan(0);
        expect(clip.p95GapMs).toBeGreaterThan(0);
        expect(JSON.parse(flowReport(probe)).evalResult.trace[1].motion).toEqual(clip);
      }else{
        expect(clip.changes).toBe(0);
        expect(clip.updatesPerSecond).toBe(0);
        expect(survey.trace[1].notice).toMatch(/insufficient/);
      }
    }finally{fs.rmSync(root,{recursive:true,force:true})}
  },30000);
