// Only sample Chromium's composited content inside the current probe. The
// renderer cannot send a path, a window ID, pixel data or its own clock.
const {createHash}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');

function sample(image,box){
  const [left,top,right,bottom]=box;
  const {width,height}=image.getSize();
  if(!width||!height||width*height>16000000)throw Error('Unsupported compositor frame');
  const pixels=image.toBitmap();
  // NativeImage may expose backing pixels instead of logical DIP units.
  const scale=Math.sqrt(pixels.length/(4*width*height));
  const w=Math.round(width*scale),h=Math.round(height*scale);
  if(w*h*4!==pixels.length||w*h>16000000)throw Error('Unsupported frame scale');
  const samples=Buffer.alloc(40*30*3);
  let pos=0;
  for(let y=0;y<30;y++){
    const row=Math.floor(h*(top+(bottom-top)*(y+.5)/30));
    for(let x=0;x<40;x++){
      const column=Math.floor(w*(left+(right-left)*(x+.5)/40));
      const offset=4*(row*w+column);
      for(let k=0;k<3;k++)samples[pos++]=pixels[offset+k];
    }
  }
  return samples;
}
function changed(a,b){
  let count=0;
  for(let i=0;i<a.length;i+=3){
    const distance=Math.abs(a[i]-b[i])+Math.abs(a[i+1]-b[i+1])+Math.abs(a[i+2]-b[i+2]);
    if(distance>=40&&++count>=6)return true;
  }
  return false;
}
async function observeMotion(contents,box,ms){
  if(!Number.isInteger(ms)||ms<500||ms>2500||!Array.isArray(box)||box.length!==4||
    !box.every(x=>Number.isFinite(x)&&x>=0&&x<=1)||box[0]>=box[2]||box[1]>=box[3])
    throw Error('Invalid motion region or time');
  const start=performance.now();
  const samples=[],gaps=[];
  let frames=0,changes=0,prior,last=start,problem;
  contents.beginFrameSubscription(false,image=>{
    if(problem)return;
    try{
      const now=performance.now();
      const next=sample(image,box);
      frames++;
      if(prior&&changed(prior,next)){
        gaps.push(now-last);
        last=now;
        changes++;
      }
      prior=next;
      const atMs=Math.round(now-start);
      if(samples.length<8&&(!samples.length||atMs-samples.at(-1).atMs>=ms/8))
        samples.push({atMs,digest:createHash('sha256').update(next).digest('hex')});
    }catch(error){problem=error}
  });
  try{
    contents.invalidate();
    await delay(ms);
  }finally{
    if(!contents.isDestroyed())contents.endFrameSubscription();
  }
  if(problem)throw problem;
  const end=performance.now();
  const durationMs=Math.max(1,Math.round(end-start));
  gaps.push(end-last);
  gaps.sort((a,b)=>a-b);
  return {source:'chromium-compositor',durationMs,frames,changes,samples,
    updatesPerSecond:Number((changes*1000/durationMs).toFixed(2)),
    p95GapMs:changes?Math.round(gaps[Math.ceil(.95*gaps.length)-1]):null};
}
module.exports={observeMotion};
