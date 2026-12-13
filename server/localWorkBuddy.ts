import fs from 'node:fs';
import { parseEnv } from 'node:util';

// Only the development entry points opt in. Never read a task workspace's .env.
export function loadWorkBuddyModelIds(
  file: fs.PathLike = new URL('../.env.workbuddy.local', import.meta.url),
): string[] | undefined {
  if (process.env.NODE_ENV === 'production' || !fs.existsSync(file)) return undefined;
  const { FRANKENSTEIN_WORKBUDDY_MODELS: ids } = parseEnv(fs.readFileSync(file, 'utf8'));
  // An existing but empty list must not silently open the entire catalog.
  return [...new Set((ids ?? '').split(',').map(id => id.trim()).filter(Boolean))];
}
