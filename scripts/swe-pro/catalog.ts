import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const revision = '66f92766bba642462d4bbe5479e83f91f9211862';
export const root = resolve('.swe-pro');
export const dataset = resolve(root, 'scale/v2');
export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function readCatalog(manifest: Buffer) {
  if (sha256(manifest) !== '9d84f8507c89241d42d8b3ef911600a1ec75dbbb32687ce9b45b93318502c0bd') {
    throw new Error('Scale V2 SHA256SUMS 版本不匹配');
  }
  const files = new Map(manifest.toString().trim().split('\n').map(line => {
    const [hash, name] = line.split('  ');
    return [name, hash] as const;
  }));
  const ids = [...files.keys()].filter(s => s.endsWith('/instruction.md')).map(s => s.split('/')[1]);
  if (new Set(ids).size !== 642) throw new Error('V2 题目不完整');
  function verify(id: string) {
    if (!ids.includes(id)) throw new Error('无效的 Pro V2 任务 ID');
    for (const [name, hash] of files) {
      if (name.startsWith('tasks/' + id + '/') && !name.includes('/solution/') &&
          sha256(readFileSync(resolve(dataset, name))) !== hash) throw new Error('校验失败 ' + name);
    }
    const dir = resolve(dataset, 'tasks', id);
    const image = 'ghcr.io/scaleapi/swe-bench_pro-v2:' + id;
    if (!readFileSync(resolve(dir, 'task.toml'), 'utf8').includes('docker_image = "' + image + '"')) {
      throw new Error('任务镜像与清单不符');
    }
    return { id, dir, image };
  }
  return { ids, verify };
}

export function catalog() {
  return readCatalog(readFileSync(resolve(dataset, 'SHA256SUMS')));
}

export function pilotId(ids: string[]) {
  const key = (id: string) => sha256('pilot-1:' + id);
  return ids.filter(id => /^instance_(ansible|qutebrowser|internetarchive)__/.test(id))
    .sort((a, b) => key(a).localeCompare(key(b)))[0];
}
