import type { CheckSpec } from '../types/verification';

// Responses at the simulated model transport, never a production fallback.
export function reading(...rows: [string, ...CheckSpec[]][]) {
  return {
    schemaVersion: 2,
    constraints: { browser: 'permitted', commands: 'permitted', network: 'forbidden' },
    acceptance: rows.map(([text, ...checks]) => ({ text, checks })),
  };
}

export function fileReading(target: string, ...labels: string[]) {
  return reading(...labels.map((label): [string, CheckSpec] => [label, { kind: 'diff', target }]));
}

// Mock transport bills 120 input + 60 output tokens per call (¥0.18).
// Weight output so the larger structured prompt fits the admission estimate
// while preserving the same spend, call limits and recovery thresholds.
export const meteredPrices = { inputPricePer1M: 60, outputPricePer1M: 2880 };
