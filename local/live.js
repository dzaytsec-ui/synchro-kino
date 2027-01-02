'use strict';
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const path=require('node:path');
const {randomUUID}=require('node:crypto');

// Each completed DASH segment is immutable. FFmpeg publishes the timeline
// by atomic rename, so no client reads the segment currently being muxed.
function timelines(job){
  const filename=job.dir+'/stream.mpd';
  try{
    const stamp=fs.statSync(filename).mtimeMs;
    if(job.stamp===stamp)return job.tracks;
    const xml=fs.readFileSync(filename,'utf8');
    const tracks=[];
    for(const [,id,scale,body] of xml.matchAll(/<Representation id="(\d+)"[^>]*>\s*(?:<AudioChannelConfiguration[^>]*>\s*)?<SegmentTemplate timescale="(\d+)"[^>]*>\s*<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/g)){
      const segments=[];
      let time=0;
      for(const [,start,d,repeat] of body.matchAll(/<S (?:t="(\d+)" )?d="(\d+)"(?: r="(\d+)")?\s*\/>/g)){
        if(start!=null)time=Number(start);
        for(let i=0;i<=Number(repeat||0);i++){
          segments.push(time/scale);
          time+=Number(d);
        }
      }
      tracks[id]=segments;
    }
    if(tracks[0]?.length){job.stamp=stamp;job.tracks=tracks;}
  }catch{/* First fragment pending, or manifest being replaced on Windows. */}
  return job.tracks||[];
}
function resource(job,part,a,num,ms){
  if(part){
    const index=part-1;
    if(index>=job.subCount)throw Error('Subtitle');
    if(index<job.textCount)return {file:job.dir+'/'+index+'.vtt',num:0};
    const prefix='sub'+(index-job.textCount)+'-';
    if(num<0){
      num=-1;
      for(const item of fs.readdirSync(job.dir)){
        if(item.startsWith(prefix)&&item.endsWith('.png')){
          const pts=Number(item.slice(prefix.length,-4));
          if(pts<=ms&&pts>num)num=pts;
        }
      }
    }
    return {file:job.dir+'/'+prefix+num+'.png',num};
  }
  if(a>job.audioCount)throw Error('Track');
  if(num===0)return {file:job.dir+'/init-stream'+a+'.m4s',num};
  const starts=timelines(job)[a]||[];
  if(num<0){
    num=1;
    while(num<starts.length && starts[num]<=ms/1000)num++;
  }
  if(num>starts.length)return {num};
  return {file:job.dir+'/chunk-stream'+a+'-'+String(num).padStart(5,'0')+'.m4s',num};
}
async function block(job,url,res){
  const [part,a,num,ms,pos,n,meta]=['part','a','num','ms','pos','n','meta'].map(k=>Number(url.searchParams.get(k)));
  if(![part,a,ms,pos,n,meta].every(x=>Number.isSafeInteger(x)&&x>=0)||!Number.isSafeInteger(num)||num< -1||n>524288||n<1||(!meta&&num<0)){
    res.writeHead(400);return res.end();
  }
  let handle;
  try{
    const item=resource(job,part,a,num,ms);
    const data=Buffer.alloc(n);
    if(meta){
      if(n!==256)throw Error('Header');
      let size=0;
      if(item.file)try{size=fs.statSync(item.file).size;}catch{}
      data.fill(32);
      const bitmap=part>job.textCount;
      data.write(JSON.stringify({size,num:item.num,done:job.done,error:bitmap?job.bitmapError:job.error}));
    }else{
      handle=await fs.promises.open(item.file);
      if((await handle.read(data,0,n,pos)).bytesRead!==n)throw Error('Short read');
    }
    res.end(data);
  }catch{res.writeHead(404);res.end();}finally{await handle?.close();}
}
// Subtitle rendering must never hold up the video and audio muxer.
function renderBitmaps(job,bin,source,bitmap,duration){
  if(!bitmap.length)return;
  const args=['-nostdin','-y','-v','error',...source];
  bitmap.forEach((track,i)=>{
    // FFmpeg creates heartbeat frames 1 microsecond before each unrelated
    // packet. Matroska cues on a millisecond clock land on exact milliseconds.
    const filter=track.time_base==='1/1000'
      ? "settb=1/1000000,select='eq(mod(pts,1000),0)*lte(t,"+duration+")'"
      : "select='lte(t,"+duration+")*if(isnan(prev_selected_t),1,gte(t-prev_selected_t,0.05))'";
    args.push('-filter_complex','[0:'+track.index+']'+filter+",scale='min(iw,1920)':-2,format=rgba[p"+i+']',
      '-map','[p'+i+']','-fps_mode','passthrough','-enc_time_base','1:1000','-frame_pts','1',
      '-compression_level','5','-threads','1','-atomic_writing','1',job.dir+'/sub'+i+'-%d.png');
  });
  const child=spawn(bin+'ffmpeg.exe',args,{windowsHide:true,stdio:'ignore'});
  job.bitmapChild=child;
  child.on('error',()=>{job.bitmapError=true;});
  child.on('close',code=>{job.bitmapError=code!==0;job.bitmapChild=null;});
}
async function start({input,dir,bin,source,video,audio,text,bitmap,format,sub,label,jobs,signal}){
  const args=['-nostdin','-y','-v','error',...source,'-map','0:'+video.index,'-c:v','copy'];
  if(video.codec_name==='hevc')args.push('-tag:v','hvc1');
  for(const t of audio)args.push('-map','0:'+t.index);
  args.push('-c:a','aac','-ac','2','-b:a','224k','-f','dash','-seg_duration','2',
    '-use_template','1','-use_timeline','1',dir+'/stream.mpd');
  text.forEach((t,i)=>args.push('-map','0:'+t.index,'-c:s','webvtt','-flush_packets','1',dir+'/'+i+'.vtt'));
  const child=spawn(bin+'ffmpeg.exe',args,{windowsHide:true,stdio:'ignore'});
  const selected=[...text,...bitmap];
  const job={dir,child,live:true,last:Date.now(),audioCount:audio.length,textCount:text.length,subCount:selected.length};
  child.on('error',()=>{job.error=true;});
  child.on('close',code=>{job.error=code!==0;job.done=true;job.stamp=null;});
  try{
    const deadline=Date.now()+45000;
    while(!timelines(job)[0]?.length){
      if(job.error||job.done||signal?.aborted||Date.now()>deadline)throw Error('No segments');
      await new Promise(resolve=>setTimeout(resolve,80));
    }
    const token=randomUUID();
    renderBitmaps(job,bin,source,bitmap,Number(format.duration));
    jobs.set(token,job);
    return {token,name:path.basename(input),size:fs.statSync(input).size,
      live:{duration:Number(format.duration),codec:video.codec_name==='hevc'?
        (video.profile==='Main 10'?'hvc1.2.4.L153.B0':'hvc1.1.6.L153.B0'):'avc1.640028'},
      audio:audio.map(label),subs:selected.map((t,i)=>({bitmap:i>=text.length,label:label(t),size:1})),
      skipped:sub.filter(t=>!selected.includes(t)).map(label),transfer:video.color_transfer};
  }catch(e){child.kill();throw e;}
}
module.exports={start,block,timelines};
