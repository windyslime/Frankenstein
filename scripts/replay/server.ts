import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createEngineServer, type CreateServerOptions } from '../../server/index';
import { HistoricalReplay } from './historical';

// Reproduce frozen one-turn experiments only in a fresh, temporary database.
// Production imports never reference this module. Normal /tasks always uses v2.
export function createHistoricalReplayServer(options: CreateServerOptions) {
  if (!options.dataDir || options.serveDist || fs.existsSync(path.join(options.dataDir, 'frankenstein.db')))
    throw new Error('历史复现需要空的临时数据目录');
  fs.mkdirSync(options.dataDir, { recursive: true });
  const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(options.dataDir));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('只能使用临时数据目录');
  return createEngineServer(options, HistoricalReplay);
}
