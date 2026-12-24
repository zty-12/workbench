// sw.js - v126 工作日志默认显示条数加到 14 条（移动 8 条）
// sw.js - v117 三处显式跨度（自动/仅今天/长期每天）+ 首页收件箱开工提醒
// v112 批次 2+3 上线：完成日口径统一、快照字段补齐、云端补回映射、
// 幂等键、转入失败回滚、自动带出节点非单日。
// 双层保险：SW 层（本文件）+ 页面首屏哨兵，都做完整性校验与 Range 自愈。
const CACHE_NAME = 'workbench-v126';
const urlsToCache = ['manifest.json'];  // 不再缓存首页，避免缓存到截断副本
const END_MARK = '<!--' + 'WB-END-OF-FILE' + '-->';
const CHUNK = 65536;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

function isComplete(t){ return t.indexOf(END_MARK) !== -1; }

function fetchSeg(base,s,e,retries){
  const expect=e-s+1;
  return new Promise((resolve,reject)=>{
    let a=0;
    (function attempt(){
      fetch(base,{headers:{Range:'bytes='+s+'-'+e},cache:'no-store'})
      .then(r=>{ if(r.status!==206 && !r.ok) throw new Error('status '+r.status); return r.arrayBuffer(); })
      .then(buf=>{ const u=new Uint8Array(buf); if(u.byteLength===expect) return resolve(u); throw new Error('short '+u.byteLength); })
      .catch(err=>{ if(a<retries){ a++; setTimeout(attempt,120*a); } else reject(err); });
    })();
  });
}

async function contentLength(base){
  for(let a=0;a<4;a++){
    try{
      const h=await fetch(base,{method:'HEAD',cache:'no-store'});
      const cl=parseInt(h.headers.get('content-length')||'0',10);
      if(cl>10000) return cl;
    }catch(e){}
    await new Promise(r=>setTimeout(r,120*(a+1)));
  }
  return 0;
}

async function fetchFullHtml(url){
  const base=url.origin+url.pathname;
  const total=await contentLength(base);
  if(!total) throw new Error('no content-length');
  const ranges=[]; for(let s=0;s<total;s+=CHUNK) ranges.push([s,Math.min(s+CHUNK-1,total-1)]);
  const out=new Array(ranges.length);
  for(let i=0;i<ranges.length;i+=4){
    const grp=ranges.slice(i,i+4);
    const bufs=await Promise.all(grp.map(g=>fetchSeg(base,g[0],g[1],4)));
    for(let j=0;j<grp.length;j++) out[i+j]=bufs[j];
  }
  let len=0; out.forEach(b=>len+=b.byteLength);
  const all=new Uint8Array(len); let off=0;
  out.forEach(b=>{ all.set(b,off); off+=b.byteLength; });
  const txt=new TextDecoder('utf-8').decode(all);
  if(!isComplete(txt)) throw new Error('assembled incomplete');
  return txt;
}

function fallbackPage(){
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>加载失败</title>'+
    '<div style="font:16px/1.7 sans-serif;max-width:560px;margin:80px auto;color:#1a3a5c">'+
    '<h2>页面加载不完整</h2><p>网络传输被中断，请点击下方按钮重试。</p>'+
    '<button onclick="location.reload()" style="padding:10px 20px;font-size:16px;cursor:pointer">重新加载</button></div>',
    {status:200, headers:{'Content-Type':'text/html; charset=utf-8'}}
  );
}

self.addEventListener('fetch', event => {
  const req=event.request;
  if(req.method!=='GET') return;
  const url=new URL(req.url);
  const isSameOrigin=url.origin===self.location.origin;

  if(isSameOrigin && url.pathname.endsWith('version.json')){
    event.respondWith(fetch(req,{cache:'no-store'})); return;
  }
  if(!isSameOrigin){
    event.respondWith(fetch(req,{cache:'no-store'})); return;
  }

  const isNav=req.mode==='navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('index.html');
  if(isNav){
    event.respondWith((async()=>{
      // 先正常取一次：完整则零额外开销
      try{
        const res=await fetch(req,{cache:'no-store'});
        if(res.ok){ const t=await res.clone().text(); if(isComplete(t)) return res; }
      }catch(e){}
      // 被截断 → Range 分段拼接
      try{
        const full=await fetchFullHtml(url);
        return new Response(full,{status:200,headers:{'Content-Type':'text/html; charset=utf-8'}});
      }catch(err){
        console.error('[sw-v109] Range assemble failed:',err);
        try{
          const cache=await caches.open(CACHE_NAME);
          const c=await cache.match(url)||await cache.match('./');
          if(c){ const t=await c.clone().text(); if(isComplete(t)) return c; }
        }catch(e2){}
        return fallbackPage();
      }
    })());
    return;
  }

  // 其它同源静态资源：网络优先，失败回缓存
  event.respondWith(fetch(req,{cache:'no-store'}).catch(()=>caches.match(req)));
});
