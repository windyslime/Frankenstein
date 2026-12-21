import { stripVTControlCharacters } from 'node:util';

// Some runners exit successfully when discovery found nothing. An unknown
// reporter is sufficient for an explicit command, never for publishing code.
export function ranTests(log: string): boolean | undefined {
  log = stripVTControlCharacters(log);
  const node = log.match(/^(?:#|ℹ)?\s*pass\s+(\d+)\s*$/m);
  if (node) return Number(node[1]) > 0;
  const python = log.match(/^Ran (\d+) tests? in /m);
  if (python) return Number(python[1]) > Number(log.match(/skipped=(\d+)/)?.[1] ?? 0);
  const vitest = log.match(/^\s*Tests\s+(.+?)\s+\(\d+\)\s*$/m);
  if (vitest) return Number(vitest[1].match(/\b(\d+) passed\b/)?.[1] ?? 0) > 0;
  const pytest = log.match(
    /^(?:=+\s*)?(\d+ (?:passed|skipped|xfailed|xpassed|deselected|warnings?)(?:, \d+ \w+)*?) in [\d.]+s(?:\s*=+)?\s*$/m,
  );
  if (pytest) return Number(pytest[1].match(/\b(\d+) passed\b/)?.[1] ?? 0) > 0;
  if (/^(?:No tests? (?:found|ran|collected)\b|(?:#|ℹ)\s+tests\s+0\s*$)/im.test(log)) return false;
  return undefined;
}

export function emptySuite(command:string,log:string) {
  return /(?:^|\s)(?:--test|test|pytest|vitest|unittest)\b/.test(command)&&ranTests(log)===false;
}
export const noTests='未运行任何测试或全部被跳过。先核对测试发现和依赖，待其他模块合入后在完整副本复验。';
