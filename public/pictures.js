function createBitmapOverlay(video,error){
  const image=document.createElement('img');
  image.alt='';
  image.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;z-index:1';
  video.after(image);
  let current=null,frames=[],shown,blob,request;
  function clear(){
    image.hidden=true;
    image.removeAttribute('src');
    if(blob)URL.revokeObjectURL(blob);
    blob=null;
  }
  async function range(url,start,n){
    const res=await fetch(url,{headers:{Range:'bytes='+start+'-'+(start+n-1)}});
    if(res.status!==206)throw Error();
    const data=await res.arrayBuffer();
    if(data.byteLength!==n)throw Error();
    return data;
  }
  async function update(){
    if(!current)return;
    const time=video.currentTime*1000;
    let left=0,right=frames.length;
    while(left<right){
      const mid=(left+right)>>1;
      if(frames[mid].time<=time)left=mid+1;else right=mid;
    }
    const frame=frames[left-1];
    if(frame===shown)return;
    shown=frame;
    clear();
    if(!frame)return;
    try{
      const data=await range(current,frame.pos,frame.n);
      if(shown!==frame)return;
      blob=URL.createObjectURL(new Blob([data],{type:'image/png'}));
      image.src=blob;
      image.hidden=false;
    }catch{if(shown===frame)error();}
  }
  for(const event of ['timeupdate','seeked','loadedmetadata'])video.addEventListener(event,update);
  return {async select(url){
    if(url===current)return;
    current=url;
    const key=request={};
    frames=[];shown=null;clear();
    if(!url)return;
    try{
      const size=new DataView(await range(url,0,4)).getUint32(0);
      if(size<2||size>4194304)throw Error();
      const items=JSON.parse(new TextDecoder().decode(await range(url,4,size)));
      if(key!==request)return;
      let pos=4+size;
      frames=items.map(([time,n])=>{
        if(!Number.isSafeInteger(time)||!Number.isSafeInteger(n)||n<1||n>33554432)throw Error();
        const frame={time,pos,n};pos+=n;return frame;
      });
      update();
    }catch{if(key===request){current=null;error();}}
  }};
}
