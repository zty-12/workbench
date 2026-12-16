// sw.js - 离线缓存（导航请求始终走网络取最新，跨域 API 请求一律走网络不缓存，配合 index.html 版本探测自动刷新）
const CACHE_NAME = 'workbench-v105';
const urlsToCache = [
  '.',
  'manifest.json',
  // index.html 不预缓存为离线兜底之外的副本；导航始终走网络 no-store 保证最新
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(urlsToCache))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        // 【v21.62】删除旧缓存（v46 及以前），它们里面可能存着过期的 Supabase API 响应
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const isSameOrigin = url.origin === self.location.origin;

  // 【v21.62 修复】跨域请求（如 Supabase REST API）一律直连网络、绝不缓存。
  // 旧版会把 Supabase 查询结果写进 Cache API，导致普通打开时 SW 直接回放旧数据，
  // 只有 Ctrl+Shift+R 绕过 SW 才能拿到最新数据（“强制刷新后数据才对”的根因）。
  // 【v22.69】version.json 是版本探测文件，必须每次回源取最新，绝不缓存
  if (isSameOrigin && url.pathname.endsWith('version.json')) {
    event.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }
  if (!isSameOrigin) {
    event.respondWith(fetch(req, { cache: 'no-store' }));
    return;
  }

  // 导航请求（打开页面 / index.html / 带 _= 探测参数的请求）：始终向网络取最新，绝不返回旧缓存副本
  // 【v22.49 断流自愈】GitHub Pages（Fastly 节点）会在传输途中随机掐断响应体
  // （同一 URL 取回长度 15KB~965KB 跳变、Content-Length 正常），浏览器会拿到半截 HTML → 白屏。
  // 这里做三层防护：
  //   ① 网络层重试：fetch 直接失败时重试最多 2 次（递增延迟）；
  //   ② 完整性校验：HTML 末尾若没有 <!--WB-END-OF-FILE--> 标记 → 判定被截断，立即重试；
  //      只有确认完整的响应才返回给页面（页面内哨兵是第二道保险，两道互补）；
  //   ③ 重试耗尽才回退旧缓存副本（有总比白屏强，同时 console 报警）。
  const isNav = req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('index.html');
  if (isNav) {
    const END_MARK = '<!--' + 'WB-END-OF-FILE' + '-->';
    const navRetry = (attempt) => {
      return fetch(req, { cache: 'no-store' })
        .then(res => {
          if (!res.ok) return res;   // 4xx/5xx 不是截断，直接交给上层处理
          return res.clone().text().then(txt => {
            if (txt.indexOf(END_MARK) === -1) {
              // 标记没到达 = 响应被截断 → 重试
              if (attempt < 2) {
                console.warn('[sw-v85] 导航响应疑似被截断（缺末尾标记），重试 ' + (attempt + 1) + '/2');
                return new Promise(r => setTimeout(r, 300 * (attempt + 1)))
                  .then(() => navRetry(attempt + 1));
              }
              console.error('[sw-v85] 导航响应重试耗尽仍不完整，返回该响应（页面哨兵会再兜底）');
              return res;
            }
            return res;   // 完整响应
          });
        })
        .catch(err => {
          if (attempt < 2) {
            console.warn('[sw-v85] 导航 fetch 失败，重试 ' + (attempt + 1) + '/2:', err && err.message);
            return new Promise(r => setTimeout(r, 300 * (attempt + 1)))
              .then(() => navRetry(attempt + 1));
          }
          throw err;
        });
    };
    event.respondWith(
      navRetry(0)
        .catch(() => caches.match(req))
        .catch(() => caches.match('.'))
    );
    return;
  }

  // 同域静态资源（vendor/ 等）：缓存优先，未命中再走网络并写入缓存
  event.respondWith(
    caches.match(req)
      .then(response => response || fetch(req, { cache: 'no-store' }).then(res => {
        const copy = res.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(req, copy)).catch(() => {});
        return res;
      }).catch(() => response))
  );
});
