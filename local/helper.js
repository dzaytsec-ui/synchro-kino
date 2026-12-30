'use strict';
const fs = require('node:fs');
const http = require('node:http');
const {spawn,execFile} = require('node:child_process');
const run = require('node:util').promisify(execFile);
const path = require('node:path');
const bin = 'E:/tools/ffmpeg/ffmpeg-9.1-essentials_build/bin/';
const root = 'E:/Cinecove-cache';
const jobs = new Map();
const origin = 'https://synchro-kino.onrender.com';
const picker = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$d=New-Object Windows.Forms.OpenFileDialog',
  '$d.Title="Cinecove - Share video with room"',
  '$d.Filter="Video|*.mkv;*.mp4;*.mov;*.m4v;*.webm"',
  '$w=New-Object Windows.Forms.Form','$w.TopMost=$true','$w.Text="Cinecove"','$w.Show()',
  'if($d.ShowDialog($w) -eq "OK"){[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($d.FileName)))}'
].join(';');
function dispose(token){
  const job=jobs.get(token);
  if(!job)return;
  jobs.delete(token);
  if(job.child&&!job.done)job.child.kill();
  fs.rm(job.dir,{recursive:true,force:true,maxRetries:4},()=>{});
}
// Keep byte offsets stable when exposing just one sound track to Chromium.
function audioBoxes(file){
  const fd=fs.openSync(file,'r'), result=[];
  function walk(start,end,trak){
    const b=Buffer.alloc(24);
    for(let i=start;i+8<=end;){
      const read=fs.readSync(fd,b,0,24,i);
      if(read<8)throw Error('MP4');
      const type=b.toString('ascii',4,8);
      let len=b.readUInt32BE(), header=8;
      if(len===1){len=Number(b.readBigUInt64BE(8));header=16;}
      if(!len)len=end-i;
      if(len<header || i+len>end)throw Error('MP4');
      if(['moov','trak','mdia'].includes(type))walk(i+header,i+len,type==='trak'?i+4:trak);
      if(type==='hdlr' && trak && b.toString('ascii',16,20)==='soun')result.push(trak);
      i+=len;
    }
  }
  try{walk(0,fs.fstatSync(fd).size);}finally{fs.closeSync(fd);}
  return result;
}
// Indexed PNGs allow a viewer to fetch only the current bitmap after a seek.
function pack(dir,index,target){
  const prefix='sub'+index+'-';
  const frames=fs.readdirSync(dir).filter(x=>x.startsWith(prefix)&&x.endsWith('.png'))
    .map(x=>[Number(x.slice(prefix.length,-4)),dir+'/'+x]).sort((a,b)=>a[0]-b[0]);
  const sizes=frames.map(([ms,f])=>[ms,fs.statSync(f).size]);
  const manifest=Buffer.from(JSON.stringify(sizes));
  const header=Buffer.alloc(4);
  header.writeUInt32BE(manifest.length);
  fs.writeFileSync(target,Buffer.concat([header,manifest]));
  for(const [,f] of frames){fs.appendFileSync(target,fs.readFileSync(f));fs.unlinkSync(f);}
}
async function prepare(input,progress,signal){
  const opts={windowsHide:true,signal,maxBuffer:8388608};
  const source=['-protocol_whitelist','file','-format_whitelist','matroska,webm,mov,mp4,m4a,3gp,3g2,mj2','-i',input];
  const {stdout}=await run(bin+'ffprobe.exe',['-v','error',...source,'-show_streams','-show_format','-of','json'],opts);
  const {streams,format}=JSON.parse(stdout);
  const video=streams.find(t=>t.codec_type==='video'&&!t.disposition.attached_pic);
  if(!video)throw Error('No video');
  const audio=streams.filter(t=>t.codec_type==='audio');
  const sub=streams.filter(t=>t.codec_type==='subtitle');
  const text=sub.filter(t=>['ass','ssa','subrip','webvtt','mov_text','text'].includes(t.codec_name));
  const bitmap=sub.filter(t=>['hdmv_pgs_subtitle','dvd_subtitle','dvb_subtitle'].includes(t.codec_name));
  const selected=[...text,...bitmap];
  const label=t=>[t.tags?.language,t.tags?.title,t.codec_name].filter(Boolean).join(' · ').slice(0,72);
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(root+'/job-');
  const files=[dir+'/video.mp4',...selected.map((_,i)=>dir+'/'+i+'.vtt')];
  try{
    if(['hevc','h264'].includes(video.codec_name)&&Number(format.duration)>0){
      return await require('./live').start({input,dir,bin,source,video,audio,text,bitmap,format,sub,label,jobs,signal});
    }
    const args=['-y','-nostdin','-v','error','-progress','pipe:1',...source,'-map','0:'+video.index,'-c:v','copy'];
    if(video.codec_name==='hevc')args.push('-tag:v','hvc1');
    for(const t of audio)args.push('-map','0:'+t.index);
    args.push('-c:a','aac','-ac','2','-b:a','224k','-disposition:a','default','-movflags','+faststart',files[0]);
    text.forEach((t,i)=>args.push('-map','0:'+t.index,'-c:s','webvtt',files[i+1]));
    bitmap.forEach((t,i)=>args.push('-filter_complex','[0:'+t.index+']format=rgba[p'+i+']',
      '-map','[p'+i+']','-fps_mode','passthrough','-enc_time_base','1:1000','-frame_pts','1',
      '-compression_level','2','-threads','1',dir+'/sub'+i+'-%d.png'));
    await new Promise((resolve,reject)=>{
      const p=spawn(bin+'ffmpeg.exe',args,opts);
      p.stderr.resume();
      p.stdout.on('data',data=>{
        const m=/out_time_us=(\d+)/.exec(data);
        if(m && +format.duration)progress(Math.min(99,Math.floor(+m[1]/10000/format.duration)));
      });
      p.on('error',reject);
      p.on('close',code=>code===0?resolve():reject(Error('FFmpeg '+code)));
    });
    bitmap.forEach((_,i)=>pack(dir,i,files[1+text.length+i]));
    const boxes=audioBoxes(files[0]);
    if(boxes.length!==audio.length)throw Error('Audio count');
    const token=require('node:crypto').randomUUID();
    jobs.set(token,{dir,files,boxes,last:Date.now()});
    return {token,name:path.basename(input),size:fs.statSync(files[0]).size,
      audio:audio.map(label),subs:selected.map((t,i)=>({bitmap:i>=text.length,label:label(t),size:fs.statSync(files[i+1]).size})),
      skipped:sub.filter(t=>!selected.includes(t)).map(label),transfer:video.color_transfer};
  }catch(e){fs.rm(dir,{recursive:true,force:true,maxRetries:4},()=>{});throw e;}
}
let busy=false;
const server=http.createServer(async(req,res)=>{
  if(req.headers.host!=='127.0.0.1:39761'||req.headers.origin!==origin){res.writeHead(403);return res.end();}
  res.setHeader('Access-Control-Allow-Origin',origin);
  res.setHeader('Access-Control-Allow-Private-Network','true');
  res.setHeader('Access-Control-Allow-Headers','X-Cinecove');
  res.setHeader('Access-Control-Allow-Methods','POST, GET, OPTIONS');
  res.setHeader('Cache-Control','no-store');
  if(req.method==='OPTIONS')return res.end();
  const url=new URL(req.url,'http://localhost');
  const job=jobs.get(url.searchParams.get('token'));
  if(job)job.last=Date.now();
  if(req.method==='POST' && req.headers['x-cinecove']==='1'){
    if(url.pathname==='/release'){dispose(url.searchParams.get('token'));return res.end();}
    if(url.pathname==='/choose'&&!busy){
      busy=true;
      const ctrl=new AbortController();
      res.on('close',()=>ctrl.abort());
      const send=data=>res.write(JSON.stringify(data)+'\n');
      send({picker:true});
      try{
        const {stdout}=await run('powershell.exe',['-NoProfile','-STA','-Command',picker],{windowsHide:true,signal:ctrl.signal});
        if(stdout)send({processing:true});
        if(stdout)send(await prepare(Buffer.from(stdout,'base64').toString(),percent=>send({percent}),ctrl.signal));
      }catch{send({error:true});}finally{busy=false;res.end();}
      return;
    }
  }
  if(job && url.pathname==='/block'){
    if(job.live)return require('./live').block(job,url,res);
    const [part,pos,n,a]=['part','pos','n','a'].map(k=>Number(url.searchParams.get(k)));
    if([part,pos,n,a].every(x=>Number.isSafeInteger(x)&&x>=0)&&job.files[part]&&n>0&&n<=524288){
      let f;
      try{
        f=await fs.promises.open(job.files[part]);
        const b=Buffer.alloc(n);
        if((await f.read(b,0,n,pos)).bytesRead!==n)throw Error();
        if(!part)job.boxes.forEach((offset,i)=>{
          if(i!==a)for(let k=0;k<4;k++)if(offset+k>=pos&&offset+k<pos+n)b[offset+k-pos]='free'.charCodeAt(k);
        });
        return res.end(b);
      }catch{res.writeHead(500);return res.end();}finally{await f?.close();}
    }
  }
  res.writeHead(404);res.end();
});
if(require.main===module){
  server.on('error',e=>{if(e.code==='EADDRINUSE')process.exit(0);throw e;});
  server.listen(39761,'127.0.0.1');
  setInterval(()=>{for(const [token,j] of jobs)if(Date.now()-j.last>3600000)dispose(token);},60000);
}
module.exports={prepare,server,jobs,dispose};
