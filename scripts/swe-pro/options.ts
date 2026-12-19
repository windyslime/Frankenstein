function requirePaid(allowed: string | undefined) {
  if (allowed !== '1')
    throw new Error('实际模型调用可能计费，请仅在已授权的实验中设置 FRANKENSTEIN_ALLOW_PAID=1');
}

const seriesName = /^[a-z0-9][a-z0-9_-]*$/;

export function proOptions(args: string[], allowed: string | undefined) {
  const [action, name = 'pilot', task, repetition = '1'] = args;
  const maxArgs = action === 'check' ? 1 : ['series', 'report'].includes(action) ? 2 : 4;
  if (!['check', 'controls', 'run', 'regrade', 'report', 'series'].includes(action)
    || !seriesName.test(name) || !/^[1-5]$/.test(repetition) || args.length > maxArgs
    || (task !== undefined && (!task || task.startsWith('-')))) {
    throw new Error('check | controls [name] [instance_id] | series <name> | report <name> | run <series> [instance_id] [1-5] | regrade <series> [instance_id] [1-5]');
  }
  if (action === 'run' || action === 'series') requirePaid(allowed);
  return { action, name, task, repetition };
}

export function dispatchOptions(args: string[], allowed: string | undefined, tasks = '1') {
  const [name, parallel = '2'] = args;
  if (!name || !seriesName.test(name) || args.length > 2) throw new Error('请输入系列名和可选的并发数');
  if (!/^[1-5]$/.test(parallel) || !/^[1-5]$/.test(tasks)) throw new Error('并发数必须为 1 到 5');
  requirePaid(allowed);
  return { name, parallel: Number(parallel), taskParallel: Number(tasks) };
}
