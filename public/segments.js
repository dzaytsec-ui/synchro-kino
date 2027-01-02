// Feed independent fragmented MP4 tracks into one media timeline.
// Only the selected audio and subtitle travel over the peer channel.
function createSegmentPlayer(video,session,read,progress,subtitle,notify){
  const media=new MediaSource(),url=URL.createObjectURL(media);
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  let stopped=false,generation=0,subUrl,lastSubtitle,warning=false;
  const image=document.createElement('img');
  image.alt='';
  image.hidden=true;
  image.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;z-index:1';
  video.after(image);
  function stop(){
    if(stopped)return;
    stopped=true;
    URL.revokeObjectURL(url);
    if(subUrl)URL.revokeObjectURL(subUrl);
    image.remove();
  }
  media.addEventListener('sourceclose',stop,{once:true});
  async function header(a,num,part=0){
    const data=await read({part,a,num,ms:Math.floor(video.currentTime*1000),meta:1,offset:0,length:256});
    const info=JSON.parse(new TextDecoder().decode(data));
    if(info.error||!Number.isSafeInteger(info.size)||info.size<0||info.size>268435456)throw Error('Segment');
    return info;
  }
  async function download(a,{num,size},part=0,valid=()=>true){
    const bytes=new Uint8Array(size);
    const block=524288;
    let pos=0;
    async function pump(){
      while(pos<size&&!stopped&&valid()){
        const offset=pos,length=Math.min(block,size-offset);
        pos+=length;
        const chunk=await read({part,a,num,ms:0,meta:0,offset,length});
        if(chunk.byteLength!==length)throw Error('Incomplete fragment');
        bytes.set(new Uint8Array(chunk),offset);
      }
    }
    await Promise.all(Array.from({length:4},pump));
    return bytes;
  }
  function change(buffer,run){
    return new Promise((resolve,reject)=>{
      function finish(e){
        for(const name of ['updateend','error','abort'])buffer.removeEventListener(name,finish);
        if(e.type==='updateend')resolve();
        else reject(e.type ? Error('Decode') : e);
      }
      for(const name of ['updateend','error','abort'])buffer.addEventListener(name,finish);
      try{run();}catch(e){finish(e);}
    });
  }
  function ahead(buffer,time){
    for(let i=0;i<buffer.buffered.length;i++){
      if(buffer.buffered.start(i)<=time+.18&&buffer.buffered.end(i)>time)
        return buffer.buffered.end(i)-time;
    }
    return 0;
  }
  const finished=new Set();
  let limited=false;
  async function append(buffer,bytes,valid,isAudio){
    // Keep this fragment in memory during backpressure. Re-fetching it can
    // waste tens of MB per retry on a high-bitrate remux.
    while(valid()){
      try{
        await change(buffer,()=>buffer.appendBuffer(bytes));
        if(!isAudio && limited && ahead(buffer,video.currentTime)>=15)limited=false;
        return;
      }catch(error){
        if(error.name!=='QuotaExceededError')throw error;
      }
      const time=video.currentTime;
      if(time>4 && buffer.buffered.length && buffer.buffered.start(0)<time-4){
        await change(buffer,()=>buffer.remove(0,time-3));
        continue;
      }
      if(!isAudio && !limited){
        limited=true;
        progress();
      }
      await wait(350);
    }
  }
  async function feed(buffer,isAudio){
    let version=-1,next=0,seek=false,ended=false;
    const onSeek=()=>{if(!stopped&&!ahead(buffer,video.currentTime))seek=true;};
    video.addEventListener('seeking',onSeek);
    try{
      while(!stopped){
        if(isAudio&&version!==generation){
          version=generation;
          finished.delete(buffer);
          if(buffer.buffered.length)await change(buffer,()=>buffer.remove(0,Infinity));
          next=0;ended=false;
        }
        const a=isAudio?session.audioIndex+1:0;
        if(next!==0&&seek){finished.delete(buffer);seek=false;next=-1;ended=false;}
        const valid=()=>!stopped && (next===0 || !seek) && (!isAudio||version===generation);
        const now=video.currentTime;
        if(ended||ahead(buffer,now)>32){await wait(250);continue;}
        if(now>20&&buffer.buffered.length&&buffer.buffered.start(0)<now-18){
          await change(buffer,()=>buffer.remove(0,now-10));
          continue;
        }
        const info=await header(a,next);
        if(!valid())continue;
        if(!info.size){
          if(info.done&&next>0){
            ended=true;
            finished.add(buffer);
            if(media.readyState==='open'&&finished.size===media.sourceBuffers.length&&
               Array.from(media.sourceBuffers).every(b=>!b.updating))media.endOfStream();
          }
          else await wait(180);
          continue;
        }
        const bytes=await download(a,info,0,valid);
        if(!valid())continue;
        await append(buffer,bytes,valid,isAudio);
        if(!valid())continue;
        next=next===0?-1:info.num+1;
        progress();
      }
    }finally{video.removeEventListener('seeking',onSeek);}
  }
  async function subtitles(){
    let previous='',previousElement;
    while(!stopped){
      const {id,element}=subtitle();
      if(lastSubtitle!==id||previousElement!==element){
        image.hidden=true;
        previous='';lastSubtitle=id;previousElement=element;
      }
      const match=/^(local|bitmap):(\d+)$/.exec(id||'');
      if(!match){await wait(180);continue;}
      const bitmap=match[1]==='bitmap',part=Number(match[2])+1;
      const info=await header(0,-1,part);
      const key=info.num+':'+info.size;
      if(info.size&&previous!==key&&(bitmap||element)){
        const bytes=await download(0,info,part);
        if(stopped||subtitle().id!==id)continue;
        if(subUrl)URL.revokeObjectURL(subUrl);
        subUrl=URL.createObjectURL(new Blob([bytes],{type:bitmap?'image/png':'text/vtt'}));
        if(bitmap){image.src=subUrl;image.hidden=false;}
        else{element.src=subUrl;element.track.mode='showing';}
        previous=key;
      }else if(bitmap&&!info.size){image.hidden=true;previous='';}
      await wait(bitmap?220:850);
    }
  }
  function fail(e){
    if(stopped||warning)return;
    warning=true;
    console.error('Cinecove stream',e);
    notify('Не удалось прочитать фрагмент. Проверьте поддержку кодека, соединение и место на диске ведущего.');
  }
  media.addEventListener('sourceopen',()=>{
    try{
      media.duration=session.live.duration;
      const v=media.addSourceBuffer('video/mp4; codecs="'+session.live.codec+'"');
      const a=session.audio.length?media.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"'):null;
      feed(v,false).catch(fail);
      if(a)feed(a,true).catch(fail);
      subtitles().catch(()=>{if(!stopped)notify('Не удалось получить субтитры');});
    }catch(e){fail(e);}
  },{once:true});
  return {url,stop,bufferLimited:()=>limited,switchAudio(){generation++;}};
}
