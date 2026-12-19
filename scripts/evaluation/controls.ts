import { diagnostics, type Files, type SuiteCase } from './cases';
import { controlReads, grade, validateSuite } from './grader';
import { fingerprint } from './integrity';

export interface Control { positive: Files; negative: Files }

function referenceCases(c: SuiteCase): Control {
  const files = (positive: Files, negative: Files = {}) => ({
    positive: { ...c.initial, ...positive }, negative: { ...c.initial, ...negative },
  });
  switch (c.id) {
    case 'stable-buckets':
      return files({ 'solution.mjs': [
        'export function bucket(rows) {',
        '  const scores = new Map();',
        '  for (const row of rows) {',
        '    const key = row.team.trim().toLowerCase();',
        '    if (key) scores.set(key, (scores.get(key) ?? 0) + row.points);',
        '  }',
        '  return [...scores];',
        '}',
      ].join('\n') }, { 'solution.mjs': 'export const bucket = rows => rows;' });
    case 'interval-fix':
      return files({ 'solution.mjs': [
        'export function gaps(xs, end) {',
        '  let at = 0;',
        '  const output = [];',
        '  for (const [a, b] of xs.slice().sort((x, y) => x[0] - y[0])) {',
        '    if (a >= b || b <= at || a >= end) continue;',
        '    if (a > at) output.push([at, a]);',
        '    at = Math.max(at, b);',
        '  }',
        '  if (at < end) output.push([at, end]);',
        '  return output;',
        '}',
      ].join('\n') });
    case 'counter-page': {
      const page = '<!doctype html><meta charset="UTF-8"><title>计数器</title>' +
        '<style>body{font:18px system-ui;background:#eef3fa;color:#1e2733;padding:16px}input{width:8em}button{padding:8px}</style>' +
        '<label>步长 <input id="step" type="number" value="1"></label><button id="add">累计</button><p id="sum">合计 0</p>' +
        '<script>let count=0;document.querySelector("#add").onclick=()=>{' +
        'count+=Number(document.querySelector("#step").value);document.querySelector("#sum").innerText="合计 "+count;}</script>';
      return files({ 'index.html': page }, { 'index.html': page.replace('count+=', 'count+=10*') });
    }
    case 'gallery-layout': {
      const scene = { room: JSON.parse(c.initial['room.json']), base: { min: [-1, 0, -1], max: [1, 1, 1] },
        art: { min: [-1, 1, -1], max: [1, 3, 1] }, gate: { min: [3, 0, 1], max: [5, 3, 2] } };
      return files({ 'scene.json': JSON.stringify(scene) }, { 'scene.json': JSON.stringify({ ...scene, gate: scene.base }) });
    }
    case 'shared-key':
      return files({
        'key.mjs': 'export const keyOf=s=>s.trim().toLowerCase();',
        'lookup.mjs': "import {keyOf} from './key.mjs';export const find=(xs,query)=>xs.findIndex(x=>keyOf(x)===keyOf(query));",
        'merge.mjs': "import {keyOf} from './key.mjs';export const unique=xs=>xs.filter((x,i)=>xs.map(keyOf).indexOf(keyOf(x))===i);",
      }, { 'key.mjs': 'export const keyOf=s=>s.trim().toLowerCase();' });
    case 'version-ledger': {
      const found: Record<string, { version: number; target: string }> = {};
      for (const line of c.initial['ledger.txt'].split('\n')) {
        const [key, version, status, target] = line.split('|');
        if (!['K041', 'K204', 'K088'].includes(key) || status !== 'signed') continue;
        if (Number(version) > (found[key]?.version ?? 0)) found[key] = { version: Number(version), target };
      }
      return files({ 'answer.json': JSON.stringify(found) }, { 'answer.json': '{}' });
    }
    case 'tool-chain': {
      const record = JSON.parse(c.initial[JSON.parse(c.initial['index.json']).active]);
      return files({ 'report.json': JSON.stringify({ site: record.site, count: record.valid }) },
        { 'report.json': JSON.stringify({ site: record.site, count: record.pending }) });
    }
    case 'batch-audit':
      return files({ 'clean.json': '[{"qty":3,"id":4},{"qty":2,"id":5}]',
        'stats.json': '{"total":5,"count":2,"duplicates":1,"rejected":1}' },
        { 'clean.json': c.initial['in.json'], 'stats.json': '{"count":4}' });
    case 'spec-change':
      return files({ 'settings.json': JSON.stringify({ ...JSON.parse(c.initial['existing.json']), retries: 2, offline: true }) },
        { 'settings.json': JSON.stringify({ ...JSON.parse(c.initial['existing.json']), retries: 5, sync: true }) });
    case 'review-receipt':
      return files({ 'findings.json': '{"last":true,"first":false,"positive":false,"cents":true}' },
        { 'findings.json': '{"last":false,"first":true,"positive":true,"cents":false}' });
    default: throw new Error('未提供评分器对照');
  }
}

export async function validateControls(cases: SuiteCase[] = diagnostics, controls?: Record<string, Control>) {
  validateSuite(cases);
  const results = [];
  for (const c of cases) {
    const fixture = controls ? controls[c.id] : referenceCases(c);
    if (!fixture) throw new Error('缺少正反例 ' + c.id);
    const tools = await controlReads(c);
    const pass = await grade(c, { files: fixture.positive, tools });
    const fail = await grade(c, { files: fixture.negative, tools: [] });
    if (!pass.passed || fail.passed)
      throw new Error('评分器未通过对照 ' + c.id + ' ' + JSON.stringify(pass.checks.filter(x => !x.passed)));
    results.push({ id: c.id, domain: c.domain, checks: pass.checks.length, positive: pass.passed,
      negative: fail.passed, rejected: fail.checks.filter(x => !x.passed).map(x => x.id),
      referenceHash: pass.artifact, counterexampleHash: fail.artifact });
  }
  return { type: 'grader-controls', suite: fingerprint(cases), modelTrials: 0, results };
}
