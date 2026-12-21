import { createHash } from 'node:crypto';
import { reviewImages } from './evidence';
import type { Evidence } from '../src/types/domain';
import type { Candidate } from './tournament';
import type { Finding } from './projectIntegration';
import { estimatedTokens } from './context';
import { RunFailure } from './failures';
import { successful } from './proof';
import type { Snapshots } from './snapshots';

export interface RepairFrame {
  id: string;
  label: string;
  source: string;
  url: string;
}

/** Give an editor a visual baseline and the states related to the feedback.
 * The independent review still receives the original ordered evidence set. */
export function repairFrames(
  evidence: Evidence[],
  revision: string,
  feedback: string,
  maxBytes = 3 * 1024 * 1024,
): RepairFrame[] {
  const available = evidence.filter(
    (e) => e.kind === 'browser' && e.screenshot && (!e.workspaceRevision || e.workspaceRevision === revision),
  );
  const refs = new Set(feedback.match(/\bE\d+\b/g));
  const ranked = [
    ...available.filter((e) => refs.has(e.id)),
    ...available.filter((e) => !e.ok || e.observation?.flowComplete === false),
    ...available.slice(0, 1),
    ...available.filter((e) => e.replay && e.frameRatio !== undefined && e.frameRatio > 0),
    ...available.slice().reverse(),
  ];
  const picked = new Map<string, RepairFrame[]>();
  const seen = new Set<string>();
  let count=0;
  choose: for (const e of new Set(ranked)) {
    const urls=reviewImages([e],0);
    const selected:RepairFrame[]=[];
    for (const [i,url] of urls.entries()) {
      const bytes = Math.ceil(url.length * 0.75);
      if (bytes > maxBytes) continue;
      const hash = createHash('sha256').update(url).digest('hex');
      if (seen.has(hash)) continue;
      seen.add(hash);
      maxBytes -= bytes;
      const moment=e.moments?.[i];
      selected.push({
        id: e.id,
        label: e.label+(moment?' · 第 '+moment.step+' 步':''),
        source: 'verification/' + revision + '/' + e.id + '/' + hash,
        url,
      });
      picked.set(e.id,selected);
      if (++count === 3) break choose;
    }
  }
  return available.flatMap((e) => picked.get(e.id) ?? []);
}

export interface RepairGroup {
  files: string[];
  issues: Finding[];
  feedback?: string;
}

/** A finding can connect several modules. Compute connected components
 * before balancing: even indirect overlap belongs to one editor. */
export function groupRepairs(issues: Finding[], evidence: Evidence[]): RepairGroup[] {
  const canonical = (file: string) => file.normalize('NFC').toLowerCase();
  const sizes = new Map(evidence.filter((e) => e.kind === 'diff').map((e) => [e.target, e.log.length]));
  const groups: { paths: Set<string>; issues: Finding[]; weight: number }[] = [];
  for (const issue of issues) {
    const paths = new Set(issue.files.map(canonical));
    const joined = groups.filter((g) => [...g.paths].some((k) => paths.has(k)));
    for (const old of joined) {
      old.paths.forEach((k) => paths.add(k));
      groups.splice(groups.indexOf(old), 1);
    }
    groups.push({ paths, issues: [...joined.flatMap((g) => g.issues), issue], weight: 0 });
  }
  if (groups.length < 2) return [];
  for (const g of groups) {
    const files = new Set(g.issues.flatMap((issue) => issue.files));
    g.weight = g.issues.length * 2000 + [...files].reduce((n, f) => n + (sizes.get(f) ?? 0), 0);
  }
  const lanes = [
    { issues: [] as Finding[], weight: 0 },
    { issues: [] as Finding[], weight: 0 },
  ];
  for (const g of groups.sort((a, b) => b.weight - a.weight)) {
    const lane = lanes[0].weight <= lanes[1].weight ? lanes[0] : lanes[1];
    lane.weight += g.weight;
    lane.issues.push(...g.issues);
  }
  return lanes.map((lane) => {
    const ordered = issues.filter((issue) => lane.issues.includes(issue));
    return { files: [...new Set(ordered.flatMap((issue) => issue.files))], issues: ordered };
  });
}

function errorLines(item:Evidence) {
  if(item.blocked||successful(item))return [];
  if(item.kind==='command')return item.log.split('\n');
  if(item.kind!=='browser')return [];
  try {
    const {evalError,pageErrors}=JSON.parse(item.log);
    return [evalError,...(Array.isArray(pageErrors)?pageErrors:[])]
      .filter((e): e is string=>typeof e==='string').flatMap(e=>e.split('\n'));
  } catch {return [];}
}

// Parse diagnostic locations, never natural-language task intent. Nothing
// from these untrusted strings is opened, executed or added to the scope.
function reportedLine(value:string) {
  const text=value.trim().replace(/^(?:#\s+)+/,'');
  const python=/^File "([^"]+)", line ([1-9]\d*)\b/.exec(text);
  if(python)return {file:python[1].replace(/^\.\//,''),line:Number(python[2])};
  const frame=text.startsWith('at ')?text.endsWith(')')?
    text.slice(text.lastIndexOf('(')+1,-1):text.slice(3):text;
  const location=/^(.+?):([1-9]\d*)(?::\d+)?(?::\s|$)/.exec(frame);
  if(!location)return;
  let file=location[1];
  if(file.startsWith('http://')){
    try {
      const url=new URL(file);
      if(url.hostname!=='127.0.0.1'&&url.hostname!=='localhost')return;
      file=decodeURIComponent(url.pathname.slice(1));
    } catch {return;}
  }
  return {file:file.replace(/^\.\//,''),line:Number(location[2])};
}

/** Keep the full diagnostics and manifest. When a local stack identifies
 * changed sources, send those in call order instead of unrelated bodies. */
export function diagnosticLocations(evidence:Evidence[],failed:Evidence[],files:string[]) {
  const targets=new Set(evidence.filter(e=>e.kind==='diff'&&e.target&&files.includes(e.target)).map(e=>e.target));
  return scopedLocations(failed,targets);
}

export function scopedLocations(failed:Evidence[],targets:ReadonlySet<string|undefined>) {
  const locations:{source:string;file:string;line:number}[]=[];
  const seen=new Set<string>();
  for(const item of failed)for(const row of errorLines(item)){
    const at=reportedLine(row);
    if(!at||!targets.has(at.file)||!Number.isSafeInteger(at.line))continue;
    const key=JSON.stringify([item.id,at.file,at.line]);
    if(seen.has(key))continue;
    seen.add(key);
    locations.push({source:item.id,...at});
  }
  return locations;
}

export function repairContext(evidence:Evidence[],failed:Evidence[],files:string[],window:number) {
  const locations=diagnosticLocations(evidence,failed,files);
  const focus=[...new Set(locations.map(at=>at.file))];
  const text=repairFiles(evidence,focus.length?focus:files,window,focus);
  return {locations,text};
}

/** Reviewers see the full evidence. Editors get the actual affected sources
 * unescaped, plus failed checks and an index of the rest of the merged tree. */
export function repairFiles(evidence: Evidence[], affected: string[], window: number, focus: string[] = []) {
  const sources = evidence.filter((e) => e.kind === 'diff' && e.target);
  const manifest = sources.map((e) => [e.target, e.log.length]);
  const diagnostics = evidence.filter(
    (e) => e.kind !== 'diff' && (!e.ok || e.measurement || e.kind === 'command'),
  );
  const parts = [
    '当前合并文件索引（路径与记录长度） ' + JSON.stringify(manifest),
    ...diagnostics.map((e) => e.label + '\n' + e.log),
  ];
  let available = Math.floor(window * 0.32) - estimatedTokens(parts.join('\n'));
  const relevant = sources.filter((e) => affected.includes(e.target!)).sort((a, b) =>
    focus.length ? focus.indexOf(a.target!)-focus.indexOf(b.target!) : a.log.length-b.log.length);
  for (const source of relevant) {
    const body = '已附当前完整原文（不必重新通读） ' + JSON.stringify(source.target) + '\n' + source.log;
    const size = estimatedTokens(body);
    if (!source.truncated && size <= available) {
      parts.push(body);
      available -= size;
    } else parts.push(source.label + ' 内容需用 read_file / search_files 按需核对');
  }
  return parts.join('\n\n');
}

/** Keep the tested tree immutable. Partial successes can be checkpointed
 * individually, but no delta is merged until every sibling has settled. */
export async function combineRepairs(
  pool: Snapshots,
  base: string,
  groups: RepairGroup[],
  edit: (dir: string, group: RepairGroup, index: number) => Promise<Candidate>,
): Promise<Candidate> {
  const results = await Promise.allSettled(
    groups.map(async (group, index) => {
      const candidate = await edit(pool.fork(base), group, index);
      const files = pool.changedPaths(candidate.dir, base);
      if (candidate.document !== undefined || files.some((f) => !group.files.includes(f)))
        throw new RunFailure('permission', '并行修复超出文件范围');
      return { candidate, files, dir: candidate.dir };
    }),
  );
  const drafts = results.map((r) => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  });
  const edits = drafts.map((d) => d.candidate);
  return {
    dir: pool.compose(base, drafts),
    authors: [...new Set(edits.flatMap((e) => e.authors))],
    authorIds: [...new Set(edits.flatMap((e) => e.authorIds ?? []))],
    operations: edits.flatMap((e) => e.operations ?? []),
    toolRecords: edits.flatMap((e) => e.toolRecords ?? []),
    durationMs: Math.max(0, ...edits.map((e) => e.durationMs ?? 0)),
    tokens: edits.reduce((n, e) => n + (e.tokens ?? 0), 0),
    costCny: edits.some((e) => e.costCny == null) ? null : edits.reduce((n, e) => n + e.costCny!, 0),
  };
}
