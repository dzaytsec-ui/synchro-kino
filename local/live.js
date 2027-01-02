'use strict';
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const path=require('node:path');
const {randomUUID}=require('node:crypto');

// FFmpeg replaces stream.mpd repeatedly. Even a brief reader can block
// that rename on Windows and permanently stop the muxer. Only open final
// segment names, never the manifest or temporary files.
function chunkPath(job,track,num){
  return path.join(job.dir,'chunk-stream'+track+'-'+String(num).padStart(5,'0')+'.m4s');
}

function segmentStart(filename){
  const fd=fs.openSync(filename,'r');
  try{
    // DASH writes the sidx box just after styp. Its clock and presentation
    // timestamp belong to this particular stream (video and audio differ).
    const header=Buffer.alloc(1024);
    const length=fs.readSync(fd,header,0,header.length,0);
    for(let pos=0;pos+8<=length;){
      const size=header.readUInt32BE(pos);
      if(size<8)break;
      if(header.toString('ascii',pos+4,pos+8)==='sidx'){
        const version=header[pos+8];
        if(version>1 || Math.min(length-pos,size)<(version===1?28:24))break;
        const scale=header.readUInt32BE(pos+16);
        if(!scale)break;
        const pts=version===1 ? Number(header.readBigUInt64BE(pos+20)) : header.readUInt32BE(pos+20);
        return pts/scale;
      }
      pos+=size;
    }
    throw Error('Missing DASH segment index');
  }finally{
    fs.closeSync(fd);
  }
}

function trackTimeline(job,track,until){
  job.tracks ??= [];
  const starts=job.tracks[track] ??= [];
  while(!starts.length || starts[starts.length-1]<=until){
    const filename=chunkPath(job,track,starts.length+1);
    if(!fs.existsSync(filename))break;
    starts.push(segmentStart(filename));
  }
  return starts;
}

function timelines(job){
  return Array.from({length:job.audioCount+1},(_,track)=>trackTimeline(job,track,Infinity));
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
  if(num<0){
    const starts=trackTimeline(job,a,ms/1000);
    num=1;
    while(num<starts.length && starts[num]<=ms/1000)num++;
  }
  return {file:chunkPath(job,a,num),num};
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
      const error=bitmap?job.bitmapError:job.error;
      data.write(JSON.stringify({size,num:item.num,done:job.done,error:!size && error}));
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
const presets=new Map([
  ['4k',{width:3840,height:2160,rate:35}],
  ['1440',{width:2560,height:1440,rate:20}],
  ['1080',{width:1920,height:1080,rate:10}]
]);

function videoArgs(video,preset){
  const scale=Math.min(1,preset.width/video.width,preset.height/video.height);
  const width=2*Math.floor(video.width*scale/2);
  const height=2*Math.floor(video.height*scale/2);
  const args=['-vf','scale_cuda='+width+':'+height+':format=p010le',
    '-c:v','hevc_nvenc','-profile:v','main10','-preset','p4','-rc','vbr',
    '-b:v',preset.rate+'M','-maxrate',preset.rate+'M','-bufsize',preset.rate+'M',
    '-forced-idr','1','-force_key_frames','expr:gte(t,n_forced*2)'];
  for(const key of ['color_primaries','color_trc','colorspace']){
    const value=video[{color_trc:'color_transfer',colorspace:'color_space'}[key]||key];
    if(value && value!=='unknown')args.push('-'+key,value);
  }
  return args;
}

async function start({quality='original',input,dir,bin,source,video,audio,text,bitmap,format,sub,label,jobs,signal}){
  const preset=presets.get(quality);
  if(!preset && quality!=='original')throw Error('Invalid quality');
  const args=['-nostdin','-y','-v','error'];
  if(preset)args.push('-hwaccel','cuda','-hwaccel_output_format','cuda');
  args.push(...source,'-map','0:'+video.index,...(preset?videoArgs(video,preset):['-c:v','copy']));
  if(preset || video.codec_name==='hevc')args.push('-tag:v','hvc1');
  for(const t of audio)args.push('-map','0:'+t.index);
  args.push('-c:a','aac','-ac','2','-b:a','224k','-f','dash','-seg_duration','2',
    '-use_template','1','-use_timeline','1',dir+'/stream.mpd');
  text.forEach((t,i)=>args.push('-map','0:'+t.index,'-c:s','webvtt','-flush_packets','1',dir+'/'+i+'.vtt'));
  const child=spawn(bin+'ffmpeg.exe',args,{windowsHide:true,stdio:'ignore'});
  const selected=[...text,...bitmap];
  const job={dir,child,live:true,last:Date.now(),audioCount:audio.length,textCount:text.length,subCount:selected.length};
  child.on('error',()=>{job.error=true;});
  child.on('close',code=>{job.error=code!==0;job.done=true;});
  try{
    const deadline=Date.now()+45000;
    while(!fs.existsSync(chunkPath(job,0,1))){
      if(job.error||job.done||signal?.aborted||Date.now()>deadline)throw Error('No segments');
      await new Promise(resolve=>setTimeout(resolve,80));
    }
    const token=randomUUID();
    renderBitmaps(job,bin,source,bitmap,Number(format.duration));
    jobs.set(token,job);
    return {token,quality,name:path.basename(input),size:fs.statSync(input).size,
      live:{duration:Number(format.duration),codec:preset?'hvc1.2.4.L153.B0':video.codec_name==='hevc'?
        (video.profile==='Main 10'?'hvc1.2.4.L153.B0':'hvc1.1.6.L153.B0'):'avc1.640028'},
      audio:audio.map(label),subs:selected.map((t,i)=>({bitmap:i>=text.length,label:label(t),size:1})),
      skipped:sub.filter(t=>!selected.includes(t)).map(label),transfer:video.color_transfer};
  }catch(e){child.kill();throw e;}
}
module.exports={start,block,timelines};
