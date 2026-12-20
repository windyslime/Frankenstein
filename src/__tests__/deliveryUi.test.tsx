import { render, screen, fireEvent } from '@testing-library/react';
import { it, expect } from 'vitest';
import { DeliveryDetails } from '../features/workbench/DeliveryDetails';

it('exposes separate failure and missing evidence states and the selected candidate logs', () => {
  render(
    <DeliveryDetails
      delivery={{
        mode: 'compete',
        tier: 'sandbox',
        selected: 'A',
        maxWaves: 4,
        candidates: [
          {
            id: 'A',
            wave: 2,
            passed: false,
            score: 30,
            blockers: ['待处理'],
            checks: [
              { id: '1', text: '兼容', status: 'failed', met: false },
              { id: '2', text: '边界', status: 'unverified', met: false },
            ],
            evidence: [{ id: 'E1', label: 'pnpm test', kind: 'command', ok: false, log: 'expected 2' }],
          },
        ],
      }}
    />,
  );
  expect(screen.getByText('失败')).toBeVisible();
  expect(screen.getByText('未验证')).toBeVisible();
  expect(screen.getByText(/已选用/)).toBeVisible();
  fireEvent.click(screen.getByText(/pnpm test/));
  expect(screen.getByText('expected 2')).toBeVisible();
});

it('shows per-target status and evidence without deriving anything from the text', () => {
  render(<DeliveryDetails delivery={{mode:'standard',tier:'sandbox',selected:'A',published:false,maxWaves:2,
    candidates:[{id:'A',wave:1,passed:false,score:0,blockers:[],evidence:[],checks:[
      {id:'C1',met:false,text:'已全部完成',status:'unverified',checks:[
        {id:'K1',kind:'diff',target:'page.html',operation:'modify'},
        {id:'K2',kind:'browser',entry:'report.html?lang=zh#view',width:390,height:844},
      ],checkResults:[
        {id:'K1',status:'passed',evidence:['E1']},{id:'K2',status:'unverified',evidence:[]},
      ]},
    ]}]}}/>);
  expect(screen.getByText(/K1.*修改.*page.html.*通过.*E1/)).toBeVisible();
  expect(screen.getByText(/仅预览，未写入工作区/)).toBeVisible();
  expect(screen.getByText(/K2.*report.html.*390.*844.*未验证/)).toBeVisible();
});
