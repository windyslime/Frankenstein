import { expect, it } from 'vitest';
import { useAppStore } from '../store/useAppStore';
import { cleanModels } from '../data/legacyData';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ProvidersPage } from '../features/providers/ProvidersPage';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { estimateRig, estimateUsage, formatCost, costCoverage } from '../services/pricing';
import { INITIAL_MODELS } from './models';
import { BenchmarksPage } from '../features/benchmarks/BenchmarksPage';
import { INITIAL_TASKS } from './initialTasks';
import { SlotInspectorBar } from '../features/rig-studio/SlotInspectorBar';

it('leaves manual prices blank and retires the old manual and sync placeholders', () => {
  const model = useAppStore.getState().addModel({
    providerId: 'example', name: '自定义', modelId: 'custom',
    maxContextTokens: 128000, effectiveContextTokens: 64000, reasoning: true, toolCalls: true, localCli: false,
  });
  const blank = { inputPricePer1M: null, cachedInputPricePer1M: null, outputPricePer1M: null };
  expect(model).toMatchObject(blank);
  const manual = { ...model, inputPricePer1M: 10, cachedInputPricePer1M: 2, outputPricePer1M: 30 };
  const synced = { ...model, id: 'example:custom', inputPricePer1M: 0, cachedInputPricePer1M: 0, outputPricePer1M: 0 };
  expect(cleanModels([manual, synced])).toMatchObject([blank, blank]);
});

it('distinguishes a blank quote from confirmed zero rates when adding and editing a model', () => {
  const provider = INITIAL_PROVIDERS[0];
  useAppStore.setState({ providers: [provider], models: [], backendConnected: false });
  render(<ProvidersPage />);
  fireEvent.click(screen.getByText('添加模型'));
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('显示名称'), { target: { value: '模型 A' } });
  fireEvent.change(dialog.getByLabelText('Model ID'), { target: { value: 'model-a' } });
  fireEvent.click(dialog.getByText('添加模型'));
  expect(screen.getByText('价格未知')).toBeVisible();
  expect(screen.queryByText(/单次保活 ¥0/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '编辑模型 A单价' }));
  for (const label of ['输入', '缓存输入', '输出']) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: '0' } });
  }
  fireEvent.click(screen.getByText('保存单价'));
  expect(screen.getByText('免费')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '编辑模型 A单价' }));
  fireEvent.change(screen.getByLabelText('输出'), { target: { value: '0.25' } });
  fireEvent.click(screen.getByText('保存单价'));
  expect(screen.getByText(/付费.*0\.25/)).toBeVisible();
  expect(useAppStore.getState().models[0].outputPricePer1M).toBe(0.25);
});

it('shows the known subtotal and names excluded models once while counting each assigned role', () => {
  const paid = { ...INITIAL_MODELS[0], inputPricePer1M: 10, outputPricePer1M: 20 };
  const unknown = { ...paid, name: '未报价', inputPricePer1M: null, outputPricePer1M: null };
  const free = { ...paid, inputPricePer1M: 0, cachedInputPricePer1M: 0, outputPricePer1M: 0 };
  expect(formatCost(estimateRig([unknown]))).toBe('费用未知');
  expect(formatCost(estimateRig([free]))).toBe('免费');
  const mixed = estimateRig([paid, paid, unknown, unknown, free]);
  expect(formatCost(mixed)).toBe('已知 ¥0.022');
  expect(mixed.excluded).toHaveLength(1);
  expect(costCoverage(mixed)).toMatch(/上限未知.*未报价/);

  const partial = estimateUsage({ ...paid, cachedInputPricePer1M: null },
    { inputTokens: 100, cachedInputTokens: 40, outputTokens: 1 });
  expect(partial.costCny).toBeCloseTo(0.00062, 9);
  expect(costCoverage(partial)).toContain('缓存输入');
  expect(formatCost(partial)).not.toBe('免费');
});

it('replays saved estimates without repricing old calls or presenting missing quotes as zero', () => {
  const event = { ...INITIAL_TASKS[0].ledger[0], type: 'usage' as const, tokens: 10, model: '未报价' };
  const task = {
    ...INITIAL_TASKS[0], spentCny: 0.0107, ledger: [
      { ...event, type: 'state' as const, model: '旧模型', costCny: 0.01 },
      { ...event, seq: 2, model: '付费', costCny: 0.0007, free: false, excluded: [] },
      { ...event, seq: 3, costCny: null, free: false, excluded: ['未报价'] },
    ],
  };
  useAppStore.setState({ tasks: [task], models: [], benchmarks: [] });
  render(<BenchmarksPage />);
  expect(screen.getAllByText(/已知 ¥0\.0007/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/上限未知.*旧模型.*未报价/).length).toBeGreaterThan(0);
  expect(screen.getByText(/10 tok.*费用未知/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '上一步' }));
  expect(screen.getByText(/10 tok.*¥0\.0007/)).toBeVisible();
});

it('opens the rig estimate to inspect its assumptions and missing rates', () => {
  const model = { ...INITIAL_MODELS[0], name: '模型 Z', inputPricePer1M: null };
  render(<SlotInspectorBar estimatedCost={estimateRig([model])} />);
  fireEvent.click(screen.getByText(/1 个模型缺价/));
  expect(screen.getByText(/800 输入.*150 输出/)).toBeVisible();
  expect(screen.getByText(/上限未知.*模型 Z/)).toBeVisible();
});

it('flags missing usage and cache creation separately, without guessing token splits', () => {
  const model = { ...INITIAL_MODELS[1], inputPricePer1M: 5, cachedInputPricePer1M: 1, outputPricePer1M: 10 };
  const missing = estimateUsage(model, { outputTokens: 1 });
  expect(costCoverage(missing)).toContain('输入用量');
  expect(formatCost(missing)).toBe('已知 ¥0.00001');
  const cached = estimateUsage(model, { inputTokens: 100, cachedInputTokens: 40, cacheCreationTokens: 10, outputTokens: 1 });
  expect(costCoverage(cached)).toContain('缓存写入单价');
  expect(formatCost(cached)).toBe('已知 ¥0.0003');
});
