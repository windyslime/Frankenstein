// @vitest-environment node
import { it, expect, vi } from 'vitest';
import { findingsForm, collectFindings } from '../../server/developmentFindings';

const files = ['main.js', 'assets/style.css'];
const issue = { files: ['main.js'], level: 'important', evidence: 'x', action: 'y', test: 'z' };
const row = (issues: unknown[]) => JSON.stringify({ issues });
const tool = findingsForm(files);
const call = (issues: unknown[]) => ({ id: 'form', name: 'submit_findings', arguments: { issues } });

it('distinguishes a valid empty report from an answer that failed to parse', async () => {
  const repair = vi.fn(async () => row([issue]));
  expect(await collectFindings(row([]), files, repair)).toEqual({ complete: true, issues: [] });
  expect(repair).not.toHaveBeenCalled();
  const parsed = await collectFindings('passed', files, repair);
  expect(parsed).toEqual({ complete: true, issues: [issue] });
  expect(repair).toHaveBeenCalledOnce();
});
it('offers only an inert scoped form and ignores free text when a tool was used', async () => {
  const result = tool.read([call([issue])], 'anything', process.cwd());
  expect(await collectFindings(result, files)).toEqual({ complete: true, issues: [issue] });
  for (const calls of [
    [call([]), call([])],
    [{ ...call([issue]), name: 'write_file' }],
    [call([{ ...issue, files: ['../other'] }])],
    [call([{ ...issue, files: [] }])],
    [call([{ ...issue, test: '' }])],
  ]) {
    const invalid = tool.read(calls, row([]), process.cwd());
    expect(await collectFindings(invalid, files)).toEqual({ complete: false, issues: [] });
  }
});
it('retains verified rows on one format correction and never drops late high priority findings', async () => {
  const late = { ...issue, level: 'blocking', action: 'late defect' };
  const many = Array.from({ length: 10 }, (_, i) => ({ ...issue, test: 'test ' + i }));
  const initial = tool.read([call([...many, late, { ...issue, files: ['foreign'] }])], '', process.cwd());
  const repair = vi.fn(async () => row([issue, late]));
  const result = await collectFindings(initial, files, repair);
  expect(result.complete).toBe(true);
  expect(result.issues).toEqual([...many, late, issue]);
  expect(repair).toHaveBeenCalledOnce();
  expect(await collectFindings(initial, files, async () => '{bad')).toEqual({
    complete: false,
    issues: [...many, late],
  });
});
it('does not silently turn an unfinished report into an all clear', async () => {
  const initial = row([{ ...issue, level: 'blocking', test: '' }]);
  expect(await collectFindings(initial, files, async () => row([]))).toEqual({ complete: false, issues: [] });
  expect(await collectFindings('{"issues":[],"passed":true}', files)).toMatchObject({ complete: false });
  const error = Error('cancelled');
  await expect(
    collectFindings(initial, files, async () => {
      throw error;
    }),
  ).rejects.toBe(error);
});
