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
