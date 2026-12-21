// @vitest-environment node
import { it, expect } from 'vitest';
import { modulePlan } from '../../server/modulePlan';
import { allowedCall } from '../../server/protocol';
import { compileGraph } from '../../server/dag';
import { bindNodeChecks } from '../../server/planning';
import type { AcceptanceCheck } from '../../src/types/domain';

const sources = ['combine.js', 'math.js', 'math.test.js', 'tokens.js'];
const planned = [
  { file: 'math.js', dependencies: [], contract: 'round(n) -> integer' },
  { file: 'tokens.js', dependencies: [], contract: 'tokenize(s) -> array' },
  { file: 'combine.js', dependencies: ['math.js', 'tokens.js'], contract: 'combine(s) -> integer[]' },
];
const submit = (modules: typeof planned) => ({ executionBrief: 'Preserve CommonJS.', modules });

it('binds a closed set of modules to tests, checks and ordered dependencies without a per-model budget proposal', () => {
  const plan = modulePlan(sources)!;
  expect(plan.tool.name).toBe('submit_module_plan');
  const proposal = submit(planned);
  expect(allowedCall({ id: 'id', name: plan.tool.name, arguments: proposal }, [plan.tool], process.cwd())).toBe(
    true,
  );
  const { nodes } = plan.bind(proposal, 30, 180000);
  const criteria = [
    ...sources.map((target, i) => ({ id: 'C' + i, text: target, checks: [{ kind: 'diff', target }] })),
    { id: 'All', text: 'tests', checks: [{ kind: 'command', command: 'node --test', exitCode: 0 }] },
  ] as AcceptanceCheck[];
  bindNodeChecks(nodes, criteria);
  const graph = compileGraph(
    nodes,
    process.cwd(),
    30,
    criteria.map((c) => c.id),
  );
  const node = (file: string) => graph.find((n) => n.files.includes(file))!;
  expect(node('math.js').files).toEqual(['math.js', 'math.test.js']);
  expect(node('math.js').acceptance).toEqual(['C1', 'C2', 'All']);
  expect(node('math.js').owner).not.toBe(node('tokens.js').owner);
  expect(node('combine.js').dependencies).toEqual([node('math.js').id, node('tokens.js').id]);
  expect(graph.reduce((sum, n) => sum + n.budgetCny, 0)).toBeLessThan(24);
  expect(graph.every((n) => n.timeoutMs <= 180000)).toBe(true);
  expect(plan.bind(submit(planned.slice().reverse()), 30, 180000).nodes.map((n) => n.files)).toEqual(
    nodes.map((n) => n.files),
  );
});

it('cannot expand or abbreviate a module plan, select ambiguous tests, invent dependency paths or introduce a cycle', () => {
  const plan = modulePlan(sources)!;
  expect(modulePlan(['app.js'])).toBeUndefined();
  expect(modulePlan(['a.js', 'b.js', 'missing.test.js'])).toBeUndefined();
  for (const changed of [
    planned.slice(0, -1),
    [planned[0], planned[0], planned[2]],
    [{ ...planned[0], file: 'other.js' }, ...planned.slice(1)],
    [{ ...planned[0], dependencies: ['other.js'] }, ...planned.slice(1)],
    [{ ...planned[0], dependencies: ['combine.js'] }, ...planned.slice(1)],
    [{ ...planned[0], dependencies: ['math.js'] }, ...planned.slice(1)],
    [{ ...planned[0], contract: '   ' }, ...planned.slice(1)],
  ])
    expect(() => plan.bind(submit(changed), 30, 180000)).toThrow();
  const forbidden = { ...submit(planned), commands: ['node --test'] };
  expect(allowedCall({ id: 'id', name: plan.tool.name, arguments: forbidden }, [plan.tool], process.cwd())).toBe(
    false,
  );
});
