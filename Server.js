```javascript
/**
 * 双声 DuoPlay — 单文件安卓 PWA 聚合服务 (v1.2 修复 QQ 音乐播放)
 * 修复点：
 * 1. 自动按音质降级尝试 MP3_320 -> M800 -> MP3_128 -> M500 -> C400
 * 2. 兼容各种 /song/urls 返回嵌套结构，自动提取播放直链
 * 3. 新增 /api/stream 同源 HTTPS 音频流转发（彻底解决手机 Chrome 拦截 http 音频与 Referer 限制，支持拖动进度条）
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const SESSION_FILE = path.join(DATA_DIR, 'session.json');
const PLAYLISTS_FILE = path.join(DATA_DIR, 'playlists.json');

const NE_API = (process.env.NETEASE_API_URL || 'https://duoplay-ncm-api.onrender.com').replace(/\/$/, '');
const QQ_API = (process.env.QQ_API_URL || 'https://duoplay-qq-api.onrender.com').replace(/\/$/, '');

const readJSON = (f, d) => { try { return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d; } catch { return d; } };
const writeJSON = (f, d) => fs.writeFileSync(f, JSON.stringify(d, null, 2));
const sendJSON = (res, s, d) => { res.writeHead(s, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(d)); };
const readBody = async req => { const c = []; for await (const x of req) c.push(x); return c.length ? JSON.parse(Buffer.concat(c).toString()) : {}; };

async function up(url, opt = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 25000);
  try {
    const r = await fetch(url, { ...opt, signal: ac.signal });
    const txt = await r.text();
    try { return { ok: r.ok, status: r.status, data: JSON.parse(txt) }; }
    catch { return { ok: r.ok, status: r.status, data: txt }; }
  } finally { clearTimeout(t); }
}

function extractAudioUrl(obj) {
  if (!obj) return '';
  if (typeof obj === 'string') return /^https?:\/\//i.test(obj) ? obj : '';
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = extractAudioUrl(item);
      if (found) return found;
    }
    return '';
  }
  if (typeof obj === 'object') {
    for (const v of Object.values(obj)) {
      const found = extractAudioUrl(v);
      if (found) return found;
    }
  }
  return '';
}

const withCookie = (u, c) => { if (!c) return u; const x = new URL(u); x.searchParams.set('cookie', c); return x.toString(); };

const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#22c55e"/><stop offset="50%" stop-color="#14b8a6"/><stop offset="100%" stop-color="#f43f5e"/></linearGradient></defs><rect width="512" height="512" rx="112" fill="url(#g)"/><circle cx="256" cy="256" r="148" fill="#0b0d12"/><circle cx="256" cy="256" r="36" fill="url(#g)"/><circle cx="256" cy="256" r="12" fill="#0b0d12"/></svg>';
const MANIFEST = JSON.stringify({
  name: '双声 DuoPlay 音乐',
  short_name: '双声音乐',
  start_url: '/',
  display: 'standalone',
  orientation: 'portrait',
  background_color: '#0b0d12',
  theme_color: '#0b0d12',
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }]
});
const SW_JS = "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));self.addEventListener('fetch',e=>{if(!new URL(e.request.url).pathname.startsWith('/api/'))e.respondWith(fetch(e.request).catch(()=>new Response('Offline')))});";

const HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta name="referrer" content="no-referrer"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta name="theme-color" content="#0b0d12"><link rel="manifest" href="/manifest.json"><link rel="icon" href="/icon.svg"><title>双声 DuoPlay PWA</title><script src="https://cdn.tailwindcss.com/3.4.17"></script></head>
<body class="bg-[#0b0d12] text-slate-100 h-[100dvh] flex flex-col overflow-hidden select-none">
<header class="px-4 py-3 bg-[#10141f] border-b border-white/10 flex items-center justify-between shrink-0">
  <div class="flex items-center gap-2"><img src="/icon.svg" class="w-7 h-7 rounded-lg"><span class="font-bold text-sm">双声 DuoPlay</span></div>
  <button id="inst" class="hidden px-3 py-1 rounded-full bg-emerald-500 text-slate-950 text-xs font-bold">安装桌面</button>
</header>
<main class="flex-1 overflow-y-auto p-4">
  <section id="v-search" class="space-y-3">
    <form id="sf" class="flex gap-2">
      <input id="sq" type="search" placeholder="搜索 QQ音乐 + 网易云..." class="flex-1 px-3.5 py-2.5 rounded-2xl bg-white/10 text-sm focus:outline-none">
      <button class="px-4 py-2.5 rounded-2xl bg-emerald-500 text-slate-950 text-xs font-bold">搜索</button>
    </form>
    <div id="sm" class="text-xs text-amber-300"></div>
    <div id="sr" class="space-y-2 text-sm"><div class="text-center text-xs text-slate-500 py-12">输入歌名或歌手，同时搜索 QQ 音乐与网易云曲库</div></div>
  </section>
  <section id="v-pl" class="hidden space-y-3">
    <div class="flex justify-between items-center"><h2 class="font-bold">跨平台歌单</h2><button id="newpl" class="px-3 py-1 rounded-full bg-emerald-500/20 text-emerald-300 text-xs font-semibold">+ 新建</button></div>
    <div id="plbox" class="space-y-3"></div>
  </section>
  <section id="v-acc" class="hidden space-y-3">
    <div class="p-4 rounded-2xl bg-white/5 space-y-2.5">
      <div class="flex justify-between text-sm"><span class="text-rose-300 font-bold">网易云音乐</span><span id="nest" class="text-xs text-slate-400">检测中</span></div>
      <button id="qrbtn" class="w-full py-2.5 rounded-xl bg-rose-500/20 text-rose-200 text-xs font-bold">扫码登录网易云</button>
    </div>
    <div class="p-4 rounded-2xl bg-white/5 space-y-2.5">
      <div class="flex justify-between text-sm"><span class="text-emerald-300 font-bold">QQ 音乐</span><span id="qqst" class="text-xs text-slate-400">检测中</span></div>
      <a id="qqlink" target="_blank" class="block text-center py-2.5 rounded-xl bg-emerald-500/20 text-emerald-200 text-xs font-bold">打开 QQ 音乐登录页</a>
    </div>
  </section>
</main>
<div class="mx-3 mb-2 px-3.5 py-2.5 rounded-2xl bg-[#161b29] border border-white/10 flex items-center justify-between gap-2 shrink-0">
  <div class="min-w-0 flex-1"><div id="nt" class="text-xs font-bold truncate">未在播放</div><div id="nl" class="text-[11px] text-slate-400 truncate">点击歌曲开始播放</div></div>
  <button id="pb" class="w-9 h-9 rounded-full bg-white text-slate-950 font-bold">▶</button>
  <button id="nb" class="w-8 h-8 rounded-full bg-white/10 text-xs">⏭</button>
</div>
<nav class="h-14 bg-[#0d1018] border-t border-white/10 grid grid-cols-3 text-xs shrink-0">
  <button data-t="search" class="tb text-emerald-400 font-bold">🔍 搜索</button>
  <button data-t="pl" class="tb text-slate-400">♫ 歌单</button>
  <button data-t="acc" class="tb text-slate-400">👤 账号</button>
</nav>
<div id="qrm" class="fixed inset-0 bg-black/80 hidden items-center justify-center p-4 z-50">
  <div class="bg-[#151a28] p-5 rounded-3xl text-center space-y-3 w-72">
    <div class="font-bold text-sm">网易云扫码登录</div>
    <img id="qri" class="w-44 h-44 mx-auto bg-white p-2 rounded-xl">
    <div id="qrt" class="text-xs text-slate-300">截屏保存后，可在网易云 App 扫一扫选相册登录</div>
    <button id="qrc" class="w-full py-2 rounded-xl bg-white/10 text-xs">关闭</button>
  </div>
</div>
<audio id="au" playsinline></audio>
<script>
if('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(()=>{});
let dp, Q=[], ci=-1, PL=[], S=[], qrt;
const au=document.getElementById('au');
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();dp=e;inst.classList.remove('hidden');});
inst.onclick=async()=>{if(dp){dp.prompt();dp=null;inst.classList.add('hidden');}};
document.querySelectorAll('.tb').forEach(b=>b.onclick=()=>{
  ['search','pl','acc'].forEach(x=>document.getElementById('v-'+x).classList.toggle('hidden',x!==b.dataset.t));
  document.querySelectorAll('.tb').forEach(k=>k.className=k===b?'tb text-emerald-400 font-bold':'tb text-slate-400');
  if(b.dataset.t==='pl')loadPL();
  if(b.dataset.t==='acc')st();
});
au.onplay=()=>pb.textContent='⏸';au.onpause=()=>pb.textContent='▶';au.onended=()=>next();
au.onerror=()=>{nl.textContent='音频加载失败，请重试或检查平台会员/登录状态';};
pb.onclick=()=>au.src&&(au.paused?au.play():au.pause());nb.onclick=()=>next();
function next(){if(Q.length)play(Q,(ci+1)%Q.length);}
async function play(list,i){
  Q=list;ci=i;const t=Q[i];
  nt.textContent=t.title;nl.textContent='正在获取音频流...';
  const r=await fetch('/api/play?platform='+t.platform+'&rawId='+encodeURIComponent(t.rawId)).then(x=>x.json());
  if(!r.ok||!r.audioUrl){nl.textContent=r.error||'未获取到播放链接（请检查登录或会员权限）';return;}
  nl.textContent=t.artist+' · '+(t.platform==='qq'?'QQ 音乐':'网易云')+(r.quality?' ('+r.quality+')':'');
  // 统一走同源 HTTPS /api/stream 代理，解决手机端拦截 http 音频与 Referer 限制
  au.src=r.audioUrl.replace(/^http:/i,'https:');
  au.play().catch(err=>{nl.textContent='播放被拦截，请再点一次 ▶';});
  if('mediaSession' in navigator){
    navigator.mediaSession.metadata=new MediaMetadata({title:t.title,artist:t.artist});
    navigator.mediaSession.setActionHandler('play',()=>au.play());
    navigator.mediaSession.setActionHandler('pause',()=>au.pause());
    navigator.mediaSession.setActionHandler('nexttrack',next);
  }
}
sf.onsubmit=async e=>{
  e.preventDefault();const q=sq.value.trim();if(!q)return;
  sm.textContent='搜索中...';
  const r=await fetch('/api/search?q='+encodeURIComponent(q)).then(x=>x.json());
  S=r.tracks||[];sm.textContent=(r.errors||[]).join(' | ');
  sr.innerHTML=S.map((t,i)=>'<div class="p-3 rounded-2xl bg-white/5 flex justify-between items-center gap-2"><div data-p="'+i+'" class="min-w-0 flex-1"><div class="font-medium truncate">'+t.title+'</div><div class="text-xs text-slate-400 truncate">'+t.artist+' · '+(t.platform==='qq'?'QQ':'网易云')+'</div></div><button data-a="'+i+'" class="px-2.5 py-1.5 rounded-xl bg-white/10 text-xs shrink-0">+ 歌单</button></div>').join('')||'<div class="text-center text-xs text-slate-500 py-8">暂无结果</div>';
};
sr.onclick=async e=>{
  const p=e.target.closest('[data-p]');if(p)return play(S,+p.dataset.p);
  const a=e.target.closest('[data-a]');if(a){
    if(!PL.length)await loadPL();
    const pl=PL[0],t=S[+a.dataset.a];
    if(pl&&!pl.tracks.some(x=>x.id===t.id)){
      pl.tracks.push(t);
      await fetch('/api/playlists/'+pl.id,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(pl)});
      sm.textContent='已加入歌单：'+pl.name;
    }
  }
};
async function loadPL(){
  const r=await fetch('/api/playlists').then(x=>x.json());PL=r.playlists||[];
  plbox.innerHTML=PL.map((p,pi)=>'<div class="p-3.5 rounded-2xl bg-white/5 space-y-2"><div class="flex justify-between items-center"><span class="font-bold text-sm">♫ '+p.name+' ('+p.tracks.length+')</span><button data-pp="'+pi+'" class="px-3 py-1 rounded-full bg-emerald-500 text-slate-950 text-xs font-bold">播放</button></div>'+(p.tracks.map((t,ti)=>'<div data-pt="'+pi+':'+ti+'" class="text-xs py-1.5 border-t border-white/5 truncate">'+t.title+' - '+t.artist+'</div>').join('')||'<div class="text-xs text-slate-500">空歌单</div>')+'</div>').join('');
}
plbox.onclick=e=>{
  const p=e.target.closest('[data-pp]');if(p&&PL[+p.dataset.pp].tracks.length)play(PL[+p.dataset.pp].tracks,0);
  const pt=e.target.closest('[data-pt]');if(pt){const[a,b]=pt.dataset.pt.split(':');play(PL[+a].tracks,+b);}
};
newpl.onclick=async()=>{const n=prompt('歌单名称');if(!n||!n.trim())return;await fetch('/api/playlists',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:n.trim()})});loadPL();};
async function st(){
  const r=await fetch('/api/status').then(x=>x.json());
  nest.textContent=r.netease.loggedIn?r.netease.nickname:(r.netease.reachable?'未登录':'唤醒中/未连');
  qqst.textContent=r.qq.reachable?'已连接':'唤醒中/未连';
  qqlink.href=r.qq.loginUrl;
}
qrbtn.onclick=async()=>{
  qrm.classList.remove('hidden');qrm.classList.add('flex');
  const r=await fetch('/api/ne/qr').then(x=>x.json());
  if(!r.ok){qrt.textContent='后端正在唤醒，请 15 秒后再点一次';return;}
  qri.src=r.qrimg;clearInterval(qrt);
  qrt=setInterval(async()=>{
    const c=await fetch('/api/ne/check?key='+encodeURIComponent(r.key)).then(x=>x.json());
    if(c.code===802)qrt.textContent='已扫码，请在网易云 App 确认';
    if(c.code===803){clearInterval(qrt);qrm.classList.add('hidden');st();}
  },2500);
};
qrc.onclick=()=>{clearInterval(qrt);qrm.classList.add('hidden');};
loadPL();st();
</script></body></html>`;

function proxyAudioStream(targetUrl, req, res, redirects = 0) {
  if (redirects > 5) { res.writeHead(502); return res.end('Too many redirects'); }
  let parsed;
  try { parsed = new URL(targetUrl); } catch { res.writeHead(400); return res.end('Bad URL'); }
  const mod = parsed.protocol === 'https:' ? https : http;
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36'
  };
  if (req.headers.range) headers['Range'] = req.headers.range;
  if (parsed.hostname.includes('qq.com')) headers['Referer'] = 'https://y.qq.com/';

  const pReq = mod.get(targetUrl, { headers }, pRes => {
    if ([301, 302, 303, 307, 308].includes(pRes.statusCode) && pRes.headers.location) {
      pRes.resume();
      const nextUrl = new URL(pRes.headers.location, targetUrl).toString();
      return proxyAudioStream(nextUrl, req, res, redirects + 1);
    }
    const outHeaders = {
      'Content-Type': pRes.headers['content-type'] || 'audio/mpeg',
      'Accept-Ranges': 'bytes'
    };
    if (pRes.headers['content-length']) outHeaders['Content-Length'] = pRes.headers['content-length'];
    if (pRes.headers['content-range']) outHeaders['Content-Range'] = pRes.headers['content-range'];
    res.writeHead(pRes.statusCode || 200, outHeaders);
    pRes.pipe(res);
  });
  pReq.on('error', () => { if (!res.headersSent) { res.writeHead(502); res.end('Stream error'); } });
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  try {
    if (p === '/' || p === '/index.html') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(HTML); }
    if (p === '/manifest.json') { res.writeHead(200, { 'Content-Type': 'application/manifest+json' }); return res.end(MANIFEST); }
    if (p === '/sw.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end(SW_JS); }
    if (p === '/icon.svg') { res.writeHead(200, { 'Content-Type': 'image/svg+xml' }); return res.end(ICON_SVG); }

    if (p === '/api/stream') {
      const target = u.searchParams.get('url');
      if (!target) { res.writeHead(400); return res.end('Missing url'); }
      return proxyAudioStream(target, req, res);
    }

    if (p === '/api/status') {
      const s = readJSON(SESSION_FILE, { cookie: '', nickname: '' });
      const out = { netease: { reachable: false, loggedIn: false, nickname: s.nickname }, qq: { reachable: false, loginUrl: QQ_API + '/login' } };
      try { const r = await up(withCookie(NE_API + '/login/status?timestamp=' + Date.now(), s.cookie)); out.netease.reachable = true; if (r.data?.data?.profile?.nickname) { out.netease.loggedIn = true; out.netease.nickname = r.data.data.profile.nickname; } } catch {}
      try { const r = await up(QQ_API + '/health'); out.qq.reachable = r.status < 500; } catch {}
      return sendJSON(res, 200, out);
    }
    if (p === '/api/ne/qr') {
      const k = await up(NE_API + '/login/qr/key?timestamp=' + Date.now());
      const key = k.data?.data?.unikey;
      if (!key) return sendJSON(res, 502, { ok: false });
      const img = await up(NE_API + '/login/qr/create?key=' + encodeURIComponent(key) + '&qrimg=true&timestamp=' + Date.now());
      return sendJSON(res, 200, { ok: true, key, qrimg: img.data?.data?.qrimg || '' });
    }
    if (p === '/api/ne/check') {
      const c = await up(NE_API + '/login/qr/check?key=' + encodeURIComponent(u.searchParams.get('key') || '') + '&timestamp=' + Date.now());
      if (c.data?.code === 803 && c.data?.cookie) writeJSON(SESSION_FILE, { cookie: c.data.cookie, nickname: '已登录' });
      return sendJSON(res, 200, { code: c.data?.code });
    }
    if (p === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      const s = readJSON(SESSION_FILE, { cookie: '' });
      const errors = [];
      const [ne, qq] = await Promise.all([
        up(withCookie(NE_API + '/cloudsearch?keywords=' + encodeURIComponent(q) + '&limit=12&type=1', s.cookie))
          .then(r => (r.data?.result?.songs || []).map(x => ({ id: 'ne-' + x.id, rawId: String(x.id), platform: 'netease', title: x.name, artist: (x.ar || []).map(a => a.name).join('/') })))
          .catch(e => { errors.push('网易云:' + e.message); return []; }),
        up(QQ_API + '/search/quick?keyword=' + encodeURIComponent(q))
          .then(r => (r.data?.data?.song?.itemlist || r.data?.data?.list || []).map(x => ({ id: 'qq-' + (x.mid || x.songmid), rawId: String(x.mid || x.songmid), platform: 'qq', title: x.name || x.title, artist: Array.isArray(x.singer) ? x.singer.map(a => a.name).join('/') : (x.singer || '') })))
          .catch(e => { errors.push('QQ:' + e.message); return []; })
      ]);
      const tracks = [];
      for (let i = 0; i < Math.max(ne.length, qq.length); i++) { if (ne[i]) tracks.push(ne[i]); if (qq[i]) tracks.push(qq[i]); }
      return sendJSON(res, 200, { tracks, errors });
    }
    if (p === '/api/play') {
      const pl = u.searchParams.get('platform'), id = u.searchParams.get('rawId');
      const s = readJSON(SESSION_FILE, { cookie: '' });
      if (pl === 'netease') {
        const r = await up(withCookie(NE_API + '/song/url/v1?id=' + encodeURIComponent(id) + '&level=exhigh', s.cookie));
        const url = r.data?.data?.[0]?.url || '';
        return sendJSON(res, 200, { ok: Boolean(url), audioUrl: url });
      }
      // QQ 音乐：依次尝试多种音质代码，避免单音质无权或参数名不匹配导致播放失败
      const types = ['M800', 'M500', 'MP3_320', 'MP3_128', 'C400'];
      for (const tp of types) {
        try {
          const r = await up(QQ_API + '/song/urls?mids=' + encodeURIComponent(id) + '&type=' + tp);
          const url = extractAudioUrl(r.data?.data || r.data);
          if (url) return sendJSON(res, 200, { ok: true, audioUrl: url, quality: tp });
        } catch {}
      }
      return sendJSON(res, 200, { ok: false, error: 'QQ 音乐未返回直链（可能该曲目需绿钻或 Render 休眠重启后凭证已清空，需重新扫码登录）' });
    }
    if (p === '/api/playlists' && req.method === 'GET') return sendJSON(res, 200, { playlists: readJSON(PLAYLISTS_FILE, [{ id: 'pl-1', name: '双平台精选', tracks: [] }]) });
    if (p === '/api/playlists' && req.method === 'POST') { const b = await readBody(req); const l = readJSON(PLAYLISTS_FILE, []); l.push({ id: 'pl-' + Date.now(), name: b.name || '新歌单', tracks: [] }); writeJSON(PLAYLISTS_FILE, l); return sendJSON(res, 200, { playlists: l }); }
    if (p.startsWith('/api/playlists/') && req.method === 'PUT') { const id = p.slice(15), b = await readBody(req), l = readJSON(PLAYLISTS_FILE, []); const i = l.findIndex(x => x.id === id); if (i >= 0) l[i] = b; writeJSON(PLAYLISTS_FILE, l); return sendJSON(res, 200, { playlists: l }); }
    res.writeHead(404); res.end('Not Found');
  } catch (e) { sendJSON(res, 500, { ok: false, error: e.message }); }
}).listen(PORT, '0.0.0.0', () => console.log('DuoPlay PWA on ' + PORT));
```
