import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export function checkDependencies(directory) {
  const meta=fs.readFileSync(path.join(directory,'dependencies.json'),'utf8');
  const body=fs.readFileSync(path.join(directory,'THIRD-PARTY-NOTICES.txt'),'utf8');
  const {packages,digest}=JSON.parse(meta);
  assert.equal(createHash('sha256').update(body).digest('hex'),digest);
  assert.doesNotMatch(meta+body,/\/Users\/[^/]+\/|KEYCHAIN:\/\/|ENV:\/\//);
  const names=packages.map(p=>p.name);
  for(const dependency of ['react','react-dom','lucide-react','fflate','@lobehub/icons-static-svg','three','electron','tailwindcss']){
    assert.ok(names.includes(dependency),'missing '+dependency);
  }
  assert.ok(!names.some(n=>n==='opencode-ai'||n.startsWith('@earendil-works/')||n==='vitest'));
  assert.ok(body.includes('2023 LobeHub'));
  for(const p of packages) {
    assert.ok(p.license&&p.version&&p.components.length);
    assert.ok(body.includes(p.name+'@'+p.version+' ('+p.license+')'));
  }
  return {packages:packages.length,digest};
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1]))
  console.log(JSON.stringify(checkDependencies(process.argv[2])));
