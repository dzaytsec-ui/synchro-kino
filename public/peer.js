// One ordered WebRTC data channel per viewer. Only signalling crosses the room socket.
function createFileStream(send, notify, reload) {
  const links = new Map();
  let active, pending, serial = 0;
  const worker = navigator.serviceWorker;
  const fail = () => notify('Прямое соединение не установлено. Попробуйте другую сеть или отключите VPN.');
  // Count useful file bytes, excluding signalling and packet headers.
  function metrics() {
    if (!active) return null;
    const now = performance.now();
    const elapsed = now - active.sampleAt;
    if (elapsed >= 750) {
      active.speed = Math.round(active.bytes * 8 / elapsed) / 1000;
      active.bytes = 0;
      active.sampleAt = now;
    }
    const link = links.get(active.host);
    let status = 'connecting';
    if (active.file) status = 'hosting';
    else if (active.failed) status = 'failed';
    else if (link?.pc.connectionState === 'disconnected') status = 'disconnected';
    else if (link?.channel?.readyState === 'open') status = 'connected';
    const pending = Boolean(link?.requests.size);
    const idle = link?.lastData == null ? 0 : now-link.lastData;
    if (status === 'connected' && pending && idle >= 5000) status = 'stalled';
    return {status, speed:active.speed, idle:!pending && idle >= 5000};
  }
  function close(id) {
    const link = links.get(id);
    if (!link) return;
    links.delete(id);
    clearTimeout(link.timer);
    clearInterval(link.watch);
    link.pc.close();
    for (const request of link.requests.values()) request.finish(null);
  }
  function reset() {
    for (const id of links.keys()) close(id);
    clearTimeout(active?.retry);
    active?.player?.stop();
    if (active?.file?.read) active.file.release();
    else if (active?.file) URL.revokeObjectURL(active.src);
    active = null;
  }
  function prepare(file) {
    if (!window.RTCPeerConnection || !worker || !window.isSecureContext) {
      notify('Для трансляции откройте сайт через HTTPS в Chrome или Edge.');
      return;
    }
    const mime = {mp4:'video/mp4',m4v:'video/mp4',webm:'video/webm',mov:'video/quicktime',mkv:'video/x-matroska'}[file.name.split('.').pop().toLowerCase()];
    if (!file.size || typeof mime !== 'string') return notify('Выберите непустой видеофайл.');
    pending = file;
    return {size:file.size,mime,live:file.live,audio:file.audio,subs:file.subs};
  }
  function sync(room,me) {
    if (active?.key === room?.videoUrl) return;
    reset();
    if (!room?.peer) return;
    const hosting = me === room.peer.host;
    const file = hosting ? pending : null;
    if (hosting && !file) return fail();
    pending = null;
    active = {...room.peer,key:room.videoUrl,file,bytes:0,speed:0,sampleAt:performance.now(),
      audioIndex:0,base:"/peer-media/"+crypto.randomUUID(),src:file && !file.read ? URL.createObjectURL(file) : '/peer-media/'+crypto.randomUUID()};
  }
  async function source(video,progress,subtitle) {
    const session = active;
    if (!session) throw Error();
    if (!session.file || session.file.read) {
      if (!worker || !window.RTCPeerConnection) throw Error();
      if(!session.live){
      await worker.register('/peer-worker.js');
      await worker.ready;
      if (!worker.controller) await new Promise((resolve,reject)=>{
        const timeout=setTimeout(reject,8000);
        worker.addEventListener('controllerchange',()=>{clearTimeout(timeout);resolve();},{once:true});
      });
      }
      if (session !== active) throw Error();
      if (!session.file && !links.has(session.host)) {
        const link = connect(session.host);
        attach(link,link.pc.createDataChannel('file'));
        await link.pc.setLocalDescription(await link.pc.createOffer());
        link.describe();
      }
    }
    if(session!==active)throw Error();
    if(session.live){
      session.player?.stop();
      session.player=createSegmentPlayer(video,session,query=>request(session,query),progress,subtitle,notify);
      return session.player.url;
    }
    return session.src;
  }
  function connect(id) {
    const session = active;
    const pc = new RTCPeerConnection({iceServers:[
      {urls:'stun:stun.l.google.com:19302'}, {urls:'stun:stun.cloudflare.com:3478'}
    ]});
    const link = {pc,id,session,outgoing:[],requests:new Map(),ice:[],send:signal=>{
      if (links.get(id)===link) send({type:'signal',to:id,videoUrl:session.key,signal});
    }};
    links.set(id,link);
    link.timer = setTimeout(()=>lost(link),14000);
    // Do not deliver a candidate before its matching offer/answer.
    link.describe = () => {
      link.send({description:pc.localDescription});
      for (const candidate of link.outgoing) link.send({candidate});
      link.outgoing = null;
    };
    pc.onicecandidate = ({candidate}) => {
      if (!candidate) return;
      if (link.outgoing) link.outgoing.push(candidate);
      else link.send({candidate});
    };
    pc.onconnectionstatechange = ()=>{if(pc.connectionState==='failed') lost(link);};
    pc.ondatachannel = e => attach(link,e.channel);
    return link;
  }
  function lost(link) {
    if (links.get(link.id)!==link) return;
    const session = link.session;
    close(link.id);
    if (session.file) return;
    if (!session.retried) {
      session.retried = true;
      session.retry = setTimeout(retry,800);
    } else {
      session.failed = true;
      fail();
    }
  }
  function retry() {
    if (!active || active.file) return;
    clearTimeout(active.retry);
    close(active.host);
    active.failed = false;
    active.src = '/peer-media/'+crypto.randomUUID();
    reload();
  }
  async function receive({from,videoUrl,signal}) {
    if (!active || active.key!==videoUrl || !signal) return;
    let link = links.get(from);
    if (!active.file && signal.retry && from === active.host) {
      active.retried = false;
      return retry();
    }
    if (active.file && signal.description?.type==='offer') {
      close(from);
      link = connect(from);
    }
    if (!link) return;
    const {pc} = link;
    try {
      if (signal.candidate) {
        if (!pc.remoteDescription) link.ice.push(signal.candidate);
        else await pc.addIceCandidate(signal.candidate);
      } else if (signal.description?.type===(active.file?'offer':'answer')) {
        await pc.setRemoteDescription(signal.description);
        for (const c of link.ice.splice(0)) await pc.addIceCandidate(c);
        if (active?.file) {
          await pc.setLocalDescription(await pc.createAnswer());
          link.describe();
        }
      }
    } catch { if (!signal.candidate) lost(link); }
  }
  function attach(link,channel) {
    if (link.channel) return channel.close();
    link.channel = channel;
    channel.binaryType='arraybuffer';
    channel.bufferedAmountLowThreshold=262144;
    channel.onclose=()=>lost(link);
    channel.onerror=()=>lost(link);
    channel.onopen=()=>{
      link.lastData = performance.now();
      if (!link.session.file) {
        // Only a pending request can time out. Browsers can sit idle with a full buffer.
        link.watch = setInterval(()=>{
          if (link.requests.size && performance.now()-link.lastData >= 15000) lost(link);
        },1000);
      }
      clearTimeout(link.timer);
      for (const req of link.requests.values()) channel.send(req.json);
    };
    const file=link.session.file;
    let queued=0;
    channel.onmessage=({data})=>{
      if (file) {
        if (typeof data!=='string' || data.length>150 || ++queued>32) return lost(link);
        // Request IDs allow independent reads. Reserve send capacity for audio and control packets.
        (async()=>{
          const {id,offset,length,part=0,a=0,num=0,ms=0,meta=0}=JSON.parse(data);
          if(!Number.isSafeInteger(num)||num< -1||!Number.isSafeInteger(ms)||ms<0||![0,1].includes(meta))throw Error();
          if(!Number.isSafeInteger(part)||part<0||part>(file.subs?.length||0)||
             !Number.isSafeInteger(a)||a<0||a>=Math.max(1,(file.audio?.length||0)+(file.live?1:0)))throw Error();
          if (![id,offset,length].every(Number.isSafeInteger) || offset<0 || length<1 ||
              length>524288 || !file.live && offset+length>(part?file.subs[part-1].size:file.size)) throw Error();
          const block=new Uint8Array(await (file.read?file.read(part,offset,length,a,num,ms,meta):file.slice(offset,offset+length).arrayBuffer()));
          for(let pos=0;pos<block.length;pos+=16380) {
            while (channel.bufferedAmount>(file.live&&(part||a||meta)?1572864:1048576) && links.get(link.id)===link) {
              await new Promise(resolve=>{
                const timer = setTimeout(wake,250);
                function wake() {
                  clearTimeout(timer);
                  channel.removeEventListener('bufferedamountlow',wake);
                  channel.removeEventListener('close',wake);
                  resolve();
                }
                channel.addEventListener('bufferedamountlow',wake);
                channel.addEventListener('close',wake);
                if (channel.bufferedAmount<=262144) wake();
              });
            }
            if (links.get(link.id)!==link) return;
            const chunk=block.subarray(pos,pos+16380);
            const packet=new Uint8Array(chunk.length+4);
            new DataView(packet.buffer).setUint32(0,id);
            packet.set(chunk,4);
            channel.send(packet);
            link.session.bytes += chunk.length;
          }
          queued--;
        })().catch(()=>lost(link));
      } else {
        if (!(data instanceof ArrayBuffer) || data.byteLength<5) return lost(link);
        const req=link.requests.get(new DataView(data).getUint32(0));
        if (!req) return;
        const chunk=new Uint8Array(data,4);
        if (req.pos+chunk.length>req.bytes.length) return lost(link);
        link.lastData = performance.now();
        link.session.retried = false;
        link.session.bytes += chunk.length;
        req.bytes.set(chunk,req.pos);
        req.pos+=chunk.length;
        if(req.pos===req.bytes.length) req.finish(req.bytes.buffer);
      }
    };
  }
  async function request(session,query){
    if(session!==active)throw Error('Closed');
    const {part,a,num,ms,meta,offset,length}=query;
    if(session.file)return session.file.read(part,offset,length,a,num,ms,meta);
    const link=links.get(session.host);
    if(!link||link.requests.size>=32)throw Error('No link');
    return new Promise((resolve,reject)=>{
      const id=++serial,json=JSON.stringify({...query,id});
      const timer=setTimeout(()=>finish(null),40000);
      function finish(buffer){
        clearTimeout(timer);
        link.requests.delete(id);
        if(buffer)resolve(buffer);else reject(Error('Disconnected'));
      }
      if(!link.requests.size)link.lastData=performance.now();
      link.requests.set(id,{json,pos:0,bytes:new Uint8Array(length),finish});
      if(link.channel.readyState==='open')link.channel.send(json);
    });
  }
  worker?.addEventListener('message',({data,ports})=>{
    if (data?.type!=='read-peer' || !ports[0]) return;
    const port=ports[0];
    const link=links.get(active?.host);
    if (!active || (!link&&!active.file?.read)) return port.postMessage(null);
    const part=active.subs?.findIndex((_,i)=>data.path===active.base+'/'+i)+1 || 0;
    if (!part && active.src!==data.path) return port.postMessage(null);
    const a=active.audioIndex;
    const {offset,length}=data;
    if (!length) return port.postMessage(part?{size:active.subs[part-1].size,mime:'text/vtt'}:{size:active.size,mime:active.mime});
    if(active.file?.read){
      active.file.read(part,offset,length,a).then(b=>port.postMessage(b,[b])).catch(()=>port.postMessage(null));
      return;
    }
    if (link.requests.size>=32 || length>524288) return port.postMessage(null);
    const id=++serial;
    const json=JSON.stringify({id,offset,length,part,a});
    const timer=setTimeout(()=>finish(null),40000);
    function finish(buffer) {
      clearTimeout(timer);
      link.requests.delete(id);
      port.postMessage(buffer,buffer?[buffer]:[]);
      port.close();
    }
    if (!link.requests.size) link.lastData = performance.now();
    link.requests.set(id,{json,pos:0,bytes:new Uint8Array(length),finish});
    if(link.channel.readyState==='open') link.channel.send(json);
  });
  return {prepare,sync,source,
    bufferLimited:()=>Boolean(active?.player?.bufferLimited()),
    hasSource:()=>Boolean(active),
    subtitle:i=>active?.live?null:active?active.base+'/'+i:null,
    audioIndex:()=>active?.audioIndex||0,
    selectAudio(i){
      if(!active?.audio?.[i] || i===active.audioIndex)return;
      active.audioIndex=i;
      if(active.live&&active.player){active.player.switchAudio();return;}
      active.src='/peer-media/'+crypto.randomUUID();
      reload();
    },receive,metrics,retry,reset:()=>{reset();pending=null;},
    members(users){for(const id of links.keys()) if(!users.some(u=>u.id===id)) close(id);}};
}
