// Serve only this tab's virtual media URL. No video is cached or sent to HTTP.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/peer-media/')) {
    event.respondWith(serve(event,url));
  }
});

async function serve(event,url) {
  const client = event.clientId && await self.clients.get(event.clientId);
  if (!client) return new Response(null,{status:404});
  const range = event.request.headers.get('Range');
  const match = /^bytes=(\d*)-(\d*)$/i.exec(range || '');
  const ask = (offset,length) => new Promise((resolve,reject) => {
    const {port1,port2} = new MessageChannel();
    const done = data => {
      clearTimeout(timer);
      port1.close();
      if (data) resolve(data);
      else reject(Error('Peer unavailable'));
    };
    const timer = setTimeout(()=>done(null),45000);
    port1.onmessage = e => done(e.data);
    client.postMessage({type:'read-peer',path:url.pathname,offset,length},[port2]);
  });
  const {size,mime} = await ask(0,0);
  let start = 0, end = size-1;
  if (match) {
    if (!match[1]) start = Math.max(0,size-Number(match[2]));
    else {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end,Number(match[2]));
    }
  }
  if ((range && !match) || start>end) return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+size}});
  const headers = {'Accept-Ranges':'bytes','Content-Type':mime,'Content-Length':String(end-start+1),'Cache-Control':'no-store'};
  if (range) headers['Content-Range'] = 'bytes '+start+'-'+end+'/'+size;
  const queue = [];
  let stopped = false;
  const stream = new ReadableStream({
    async pull(controller) {
      // Bounded lookahead keeps long-distance connections busy, even after a seek.
      while (!stopped && queue.length<4 && start<=end) {
        const length = Math.min(524288,end-start+1);
        queue.push(ask(start,length).catch(()=>null));
        start += length;
      }
      const data = await queue.shift();
      if (stopped) return;
      if (!data) return controller.error(Error('Peer unavailable'));
      controller.enqueue(new Uint8Array(data));
      if (!queue.length && start>end) controller.close();
    },
    cancel(){stopped=true;}
  });
  return new Response(stream,{status:range?206:200,headers});
}
