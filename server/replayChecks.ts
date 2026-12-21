import { validPlaybackRate } from '../src/types/verification';

/** Work with the public playback interface already supported by the
 * verifier. Never derive executable expressions or paths from page data. */
export function publicReplay(request: string) {
  return /\bwindow\.videoExport\.begin\s*\(/.test(request) && /\bwindow\.videoExport\.frame\s*\(/.test(request);
}

export function replayShots(runs: unknown) {
  const samples = [0, 0.5, 0.95].map((ratio) => ({ index: 0, ratio }));
  if (!Array.isArray(runs) || runs.length < 2) return samples;
  // Keep the three established measurements for the primary segment.
  // Sample further segments across the playlist, including the last one.
  const count = Math.min(5, runs.length - 1);
  for (let i = 1; i <= count; i++) samples.push({ index: Math.ceil((i * (runs.length - 1)) / count), ratio: 0.5 });
  return samples;
}

export interface ReplayFocus {entry:string; index:number; ratio:number}

/** A suggestion can only change the timing of additional pictures in an
 * already permitted playback. No new page, action or script is accepted. */
export function readReplayFocus(raw:unknown,entries:string[]):ReplayFocus[]{
  const out:ReplayFocus[]=[];
  if(!Array.isArray(raw))return out;
  for(const item of raw){
    if(!item||typeof item!=='object'||Object.keys(item).length!==3)continue;
    const {entry,index,ratio}=item;
    if(!entries.includes(entry)||!Number.isSafeInteger(index)||index<0||
      !Number.isFinite(ratio)||ratio<0||ratio>=1)continue;
    if(!out.some(v=>v.entry===entry&&v.index===index&&v.ratio===ratio))out.push({entry,index,ratio});
    if(out.length===16)break;
  }
  return out;
}

/** Same ordered playback, more views for the final reviewer. Preserve the
 * mandatory primary anchors and every segment chosen during development.
 * Keep within the host's eight pictures per iterator and bound total media. */
export function reviewShots(runs:unknown,focus:ReplayFocus[]=[],pass=0) {
  const required=replayShots(runs);
  const buckets=new Map<number,Set<number>>();
  let total=0;
  function add(index:number,ratio:number){
    const group=buckets.get(index);
    if(!group||group.has(ratio)||group.size>=8||total>=16||!Number.isFinite(ratio)||ratio<0||ratio>=1)return;
    group.add(ratio);
    total++;
  }
  for(const {index,ratio} of required){
    if(!buckets.has(index))buckets.set(index,new Set());
    add(index,ratio);
  }
  for(const {index,ratio} of focus)add(index,ratio);
  // On rechecks shift the interior grid to see events missed last time.
  const shift=[0,.04,-.04,.07][pass%4]??0;
  for(const r of [.2,.8,.35,.65,.9]){
    for(const index of buckets.keys())add(index,Math.round((r+shift)*100)/100);
  }
  return Array.from(buckets).flatMap(([index,points])=>
    [...points].sort((a,b)=>a-b).map(ratio=>({index,ratio})));
}

export function openingPlaylist(log: string) {
  try {
    return JSON.parse(log).canvasInfo?.videoExportRuns;
  } catch {
    return;
  }
}

// A fresh protocol iterator per segment. Only the browser host owns the
// screenshot paths. The application sees numeric frame indices and its own
// segment name. Run through the tail even after the last selected image.
export function replaySession(ratios: number[], index: number, requireEnd = false, fps = 3) {
  if (!validPlaybackRate(fps)) throw Error('无效的回放帧率');
  if (
    !ratios.length ||
    ratios.length > 8 ||
    ratios.some((r, i) => !Number.isFinite(r) || r < 0 || r >= 1 || (i > 0 && r <= ratios[i - 1])) ||
    !Number.isSafeInteger(index) ||
    index < 0
  )
    throw Error('无效的回放抽样位置');
  return [
    '(async function*(){',
    'const index=' + index + ',ratios=' + JSON.stringify(ratios) + ';',
    'const api=window.videoExport;',
    'if(!api||typeof api.begin!=="function"||typeof api.frame!=="function")throw Error("回放接口缺失");',
    'const names=api.runs;',
    'if(names!==undefined&&(!Array.isArray(names)||!names.length||index>=names.length||',
    '   !names.every(n=>typeof n==="string"&&n.trim())||new Set(names).size!==names.length))throw Error("回放分段清单无效");',
    'const run=names?.[index];',
    'const requestedFps=' + JSON.stringify(fps) + ';',
    'const info=await api.begin(run,{fps:requestedFps});',
    'const frames=info?.frames;',
    'if(!Number.isSafeInteger(frames)||frames<1)throw Error("回放缺少有效帧数");',
    'let point=0;',
    'for(let frame=0;frame<frames;frame++){',
    '  if(await api.frame(frame)===false)throw Error("回放帧失败 "+frame);',
    '  if(frame%20===19)await new Promise(resolve=>setTimeout(resolve,0));',
    '  while(point<ratios.length&&Math.floor(frames*ratios[point])===frame){',
    '    yield {frame,frames,index,run,requestedFps,steps:frame+1};point++;',
    '  }',
    '}',
    'const ended=typeof api.end==="function";',
    requireEnd ? 'if(!ended)throw Error("缺少回放退出接口");' : '',
    'if(ended&&await api.end()===false)throw Error("回放退出失败");',
    'return {frames,steps:frames,ended,requestedFps};',
    '})()',
  ].join('\n');
}

/** Compatibility for a caller that needs a single point in an open run. */
export function replayProbe(ratio: number, index: number) {
  return 'return (await ' + replaySession([ratio], index) + '.next()).value;';
}
