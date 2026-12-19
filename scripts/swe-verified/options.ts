import type { EvalMode } from './trials';

const commands = ['pre-register', 'shard-a', 'freeze-holdout', 'holdout-b', 'report', 'cleanup'];

// Parse the whole command before loading credentials, creating a series or touching Docker.
export function verifiedOptions([cmd = 'report', ...args]: string[]) {
  if (!commands.includes(cmd)) throw new Error('可用命令 ' + commands.join(' | '));
  const run = cmd === 'shard-a' || cmd === 'holdout-b';
  const seen = new Set<string>();
  let limit: number | undefined;
  let onlyMode: EvalMode | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const eq = token.indexOf('=');
    const key = eq < 0 ? token : token.slice(0, eq);
    if (!run || seen.has(key)) throw new Error('不允许或重复的参数 ' + key);
    seen.add(key);
    if (key === '--limit' || (key === '--mode' && cmd === 'shard-a')) {
      const value = eq < 0 ? args[++i] : token.slice(eq + 1);
      if (key === '--limit') {
        if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
          throw new Error('--limit 必须是正整数任务数');
        limit = Number(value);
      } else {
        if (value !== 'solo-m4' && value !== 'frankenstein') throw new Error('--mode 必须为 solo-m4 或 frankenstein');
        onlyMode = value;
      }
    } else if (token !== '--allow-paid' && !(token === '--no-repeat' && cmd === 'holdout-b')) {
      throw new Error('不支持的参数 ' + key + '。此历史协议不设单题费用或时长上限，限额实验请使用 pnpm eval');
    }
  }
  if (run && !seen.has('--allow-paid'))
    throw new Error('实际模型调用可能计费。仅在已获授权的实验中提供 --allow-paid');
  return { cmd, limit, onlyMode, noRepeat: seen.has('--no-repeat') };
}

export function verifiedTrials(id: string, repeats: ReadonlySet<string>, includeRepeatability: boolean) {
  return includeRepeatability && repeats.has(id) ? [1, 2, 3] : [1];
}
