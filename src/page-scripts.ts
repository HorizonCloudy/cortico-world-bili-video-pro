/**
 * Page-side expressions shared by the two browser engines.
 *
 * They are plain strings on purpose: the TS loader wraps compiled functions in
 * helpers (`__name`) that do not exist in the page, so functions are never sent
 * across. Arguments are inlined as JSON by the caller, e.g.
 * `(${PLAY})(1.5)`.
 *
 * The Chrome engine (browser.ts) and the ego engine (ego.ts) both evaluate
 * these in the Bilibili page.
 */

/** Samples the video frame: cell-sized JPEG, 64x36 luma and the detected crop. */
export const SAMPLE_FRAME = `(cellLong, cellShort, q) => {
  const v = document.querySelector('video');
  if (!v || v.readyState < 2 || !v.videoWidth) return null;
  const W = v.videoWidth, H = v.videoHeight;
  // probe for black bars
  const PW = 96, PH = 54, BLACK = 24;
  const p = window.__bvProbe || (window.__bvProbe = document.createElement('canvas'));
  if (p.width !== PW) { p.width = PW; p.height = PH; }
  const px = p.getContext('2d', { willReadFrequently: true });
  px.drawImage(v, 0, 0, PW, PH);
  const d = px.getImageData(0, 0, PW, PH).data;
  const colMax = new Array(PW).fill(0), rowMax = new Array(PH).fill(0);
  for (let y = 0; y < PH; y++) for (let x = 0; x < PW; x++) {
    const i = (y * PW + x) * 4;
    const l = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    if (l > colMax[x]) colMax[x] = l;
    if (l > rowMax[y]) rowMax[y] = l;
  }
  let x0 = 0, x1 = PW - 1, y0 = 0, y1 = PH - 1;
  while (x0 < x1 && colMax[x0] < BLACK) x0++;
  while (x1 > x0 && colMax[x1] < BLACK) x1--;
  while (y0 < y1 && rowMax[y0] < BLACK) y0++;
  while (y1 > y0 && rowMax[y1] < BLACK) y1--;
  let det = { x: x0 / PW, y: y0 / PH, w: (x1 - x0 + 1) / PW, h: (y1 - y0 + 1) / PH };
  if (det.w < 0.2 || det.h < 0.2) det = { x: 0, y: 0, w: 1, h: 1 };
  const hist = window.__bvCropHist || (window.__bvCropHist = []);
  hist.push(det);
  if (hist.length > 4) hist.shift();
  let cx0 = 1, cy0 = 1, cx1 = 0, cy1 = 0;
  for (const r of hist) { cx0 = Math.min(cx0, r.x); cy0 = Math.min(cy0, r.y); cx1 = Math.max(cx1, r.x + r.w); cy1 = Math.max(cy1, r.y + r.h); }
  const crop = { x: Math.round(cx0 * W), y: Math.round(cy0 * H), w: Math.max(16, Math.round((cx1 - cx0) * W)), h: Math.max(16, Math.round((cy1 - cy0) * H)) };
  window.__bvCrop = crop;
  // cell orientation follows the picture
  const portrait = crop.h > crop.w;
  const w = portrait ? cellShort : cellLong, h = portrait ? cellLong : cellShort;
  const c = window.__bvCell || (window.__bvCell = document.createElement('canvas'));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const ctx = c.getContext('2d');
  const s = Math.min(w / crop.w, h / crop.h);
  const dw = Math.round(crop.w * s), dh = Math.round(crop.h * s);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(v, crop.x, crop.y, crop.w, crop.h, Math.floor((w - dw) / 2), Math.floor((h - dh) / 2), dw, dh);
  const jpeg = (c.toDataURL('image/jpeg', q).split(',')[1]) || '';
  const g = window.__bvGray || (window.__bvGray = document.createElement('canvas'));
  if (g.width !== 64) { g.width = 64; g.height = 36; }
  const gx = g.getContext('2d', { willReadFrequently: true });
  gx.drawImage(v, crop.x, crop.y, crop.w, crop.h, 0, 0, 64, 36);
  const gd = gx.getImageData(0, 0, 64, 36).data;
  const gray = [];
  for (let i = 0; i < gd.length; i += 4) gray.push((gd[i] * 299 + gd[i + 1] * 587 + gd[i + 2] * 114) / 1000);
  return { t: v.currentTime, jpeg, gray, w, h, crop };
}`;

/** The current frame at up to maxW×maxH inside the detected crop. */
export const LOOK_FRAME = `(mw, mh, q, r) => {
  const v = document.querySelector('video');
  if (!v || v.readyState < 2 || !v.videoWidth) return null;
  const crop = window.__bvCrop || { x: 0, y: 0, w: v.videoWidth, h: v.videoHeight };
  const sx = crop.x + (r ? r.x * crop.w : 0), sy = crop.y + (r ? r.y * crop.h : 0);
  const sw = r ? r.width * crop.w : crop.w, sh = r ? r.height * crop.h : crop.h;
  const scale = Math.min(1, mw / sw, mh / sh) * (r ? Math.max(1, Math.min(mw / sw, mh / sh)) : 1);
  const w = Math.max(16, Math.round(sw * scale)), h = Math.max(16, Math.round(sh * scale));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').drawImage(v, sx, sy, sw, sh, 0, 0, w, h);
  return { jpeg: (c.toDataURL('image/jpeg', q).split(',')[1]) || '', width: w, height: h, t: v.currentTime };
}`;

/** Lays cell JPEGs into a row-major grid, one info label per cell, and returns the grid JPEG. */
export const MONTAGE = `(([jpegs, nc, nr, w, h, q, labels]) => (async () => {
  const c = document.createElement('canvas');
  c.width = nc * w; c.height = nr * h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, c.width, c.height);
  let failed = 0;
  const drawOne = (src, i) => new Promise((res) => {
    const im = new Image();
    im.onload = () => { ctx.drawImage(im, (i % nc) * w, Math.floor(i / nc) * h, w, h); res(true); };
    im.onerror = () => res(false);
    im.src = 'data:image/jpeg;base64,' + src;
  });
  await Promise.all(jpegs.map(async (src, i) => {
    const ok = await drawOne(src, i);
    if (!ok) {
      const ok2 = await drawOne(src, i);
      if (!ok2) failed += 1;
    }
  }));
  // info layer: cell index and video time, top-left so baked-in subtitles stay readable
  if (Array.isArray(labels)) {
    const fs = Math.max(9, Math.min(16, Math.round(h * 0.16)));
    const pad = Math.max(3, Math.round(fs * 0.35));
    ctx.font = '600 ' + fs + 'px system-ui, -apple-system, "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    labels.forEach((text, i) => {
      if (!text) return;
      const x = (i % nc) * w + pad;
      const y = Math.floor(i / nc) * h + pad;
      const tw = ctx.measureText(String(text)).width;
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(x, y, tw + pad * 2, fs + pad * 2);
      ctx.fillStyle = '#fff';
      ctx.fillText(String(text), x + pad, y + pad + fs / 2);
    });
  }
  const data = c.toDataURL('image/jpeg', q).split(',')[1] || '';
  return { data, failed };
})())`;

/** Reads loaded comments through the component's shadow roots. */
export const READ_COMMENTS = `(max) => {
  const deep = (root, sel, acc) => {
    acc = acc || [];
    for (const el of Array.from(root.querySelectorAll('*'))) {
      if (el.matches(sel)) acc.push(el);
      if (el.shadowRoot) deep(el.shadowRoot, sel, acc);
    }
    return acc;
  };
  // text sits in nested shadow roots (user info, rich text, action buttons); read through all of them
  const deepText = (node) => {
    let s = '';
    const walk = (n) => {
      if (n.nodeType === 3) { s += n.nodeValue; return; }
      if (n.nodeType === 1 && (n.tagName === 'STYLE' || n.tagName === 'SCRIPT')) return;
      if (n.shadowRoot) walk(n.shadowRoot);
      for (const ch of Array.from(n.childNodes)) walk(ch);
    };
    walk(node);
    return s.replace(/\\s+/g, ' ').trim();
  };
  const pick = (el, sel) => {
    const hits = deep(el.shadowRoot || el, sel);
    return hits.length ? deepText(hits[0]) : '';
  };
  const out = [];
  for (const r of deep(document, 'bili-comment-renderer')) {
    const user = pick(r, '#user-name, .user-name, bili-comment-user-info');
    const text = pick(r, 'bili-rich-text, #content, .content');
    const likes = pick(r, '#like, .like');
    if (text) out.push({ user, likes, text: text.slice(0, 300) });
    if (out.length >= max) break;
  }
  if (out.length) return out;
  for (const el of Array.from(document.querySelectorAll('.reply-item'))) {
    const user = (el.querySelector('.user-name') || {}).textContent || '';
    const text = (el.querySelector('.reply-content') || {}).textContent || '';
    const likes = (el.querySelector('.reply-like') || {}).textContent || '';
    if (text.trim()) out.push({ user: user.trim(), likes: likes.trim(), text: text.trim().slice(0, 300) });
    if (out.length >= max) break;
  }
  return out;
}`;

/** Player state for the 1 s poll. */
export const PLAYBACK = `() => {
  const v = document.querySelector('video');
  if (!v) return null;
  const w = window;
  if (w.__bvEndedHook !== v) {
    w.__bvEndedHook = v;
    v.addEventListener('ended', () => { w.__bvEnded = true; }, { once: true });
  }
  const endedSeen = Boolean(w.__bvEnded);
  const container = document.querySelector('.bpx-player-container');
  let bufferedEnd = 0;
  for (let i = 0; i < v.buffered.length; i++) {
    if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime - 0.5) bufferedEnd = v.buffered.end(i);
  }
  const quality = (document.querySelector('.bpx-player-ctrl-quality-result') || {}).innerText?.trim?.() ?? '';
  return { t: v.currentTime, duration: v.duration || 0, paused: v.paused, ended: v.ended, endedSeen, readyState: v.readyState, bufferedEnd, width: v.videoWidth, height: v.videoHeight, webFullscreen: container?.getAttribute('data-screen') === 'web', quality };
}`;

/** Video metadata from the page's own initial state. */
export const VIDEO_INFO = `() => {
  const st = window.__INITIAL_STATE__;
  const v = st?.videoData;
  if (!v || typeof v.bvid !== 'string') return null;
  const p = Number(st?.p ?? 1) || 1;
  const pages = Array.isArray(v.pages) ? v.pages : [];
  const current = pages.find((x) => Number(x.page) === p) ?? pages[0];
  const owner = v.owner;
  const stat = v.stat;
  const chapters = Array.isArray(st?.viewPoints) ? st.viewPoints : [];
  return {
    bvid: v.bvid, aid: Number(v.aid ?? 0), cid: Number(current?.cid ?? v.cid ?? 0),
    title: String(v.title ?? ''), owner: String(owner?.name ?? ''),
    duration: Number(current?.duration ?? v.duration ?? 0), p,
    parts: pages.map((x) => ({ p: Number(x.page), title: String(x.part ?? ''), duration: Number(x.duration ?? 0) })),
    desc: String(v.desc ?? ''), views: Number(stat?.view ?? 0),
    chapters: chapters.map((c) => ({ from: Number(c.from ?? 0), to: Number(c.to ?? 0), title: String(c.content ?? '') })),
  };
}`;

/** The player's quality menu, in menu order. */
export const QUALITY_OPTIONS = `() => Array.from(document.querySelectorAll('.bpx-player-ctrl-quality-menu-item')).map((el) => ({ label: el.innerText.replace(/\\s+/g, ' ').trim(), active: el.classList.contains('bpx-state-active') }))`;

/** Clicks the quality item whose label contains the wanted text. */
export const SET_QUALITY = `(w) => {
  const items = Array.from(document.querySelectorAll('.bpx-player-ctrl-quality-menu-item'));
  const hit = items.find((el) => el.innerText.replace(/\\s+/g, '').includes(w.replace(/\\s+/g, '')));
  if (!hit) return false;
  hit.click();
  return true;
}`;

export const TOGGLE_WEB_FULLSCREEN = `() => { (document.querySelector('.bpx-player-ctrl-web') || {}).click?.(); }`;

/** Starts playback at an optional position; the play() promise is not awaited. */
export const PLAY = `(from) => {
  const v = document.querySelector('video');
  if (!v) throw new Error('页面上没有播放器');
  if (typeof from === 'number') v.currentTime = from;
  void v.play().catch(() => {});
}`;

export const PAUSE = `() => { document.querySelector('video')?.pause(); }`;

export const CLEAR_ENDED_SEEN = `() => { delete window.__bvEnded; }`;

export const SEEK = `(s) => { const v = document.querySelector('video'); if (v) v.currentTime = s; }`;

/** Turns B站 autoplay off/on: settings panel first, localStorage as fallback. */
export const SET_AUTO_NEXT = `(wantOff) => {
  const player = document.querySelector('.bpx-player-container') ?? document.body;
  const gear = player.querySelector('.bpx-player-ctrl-setting') ?? player.querySelector('[class*="ctrl-setting"]');
  if (gear) {
    gear.click();
    const uiAttempt = new Promise((resolve) => {
      let tries = 0;
      const timer = setInterval(() => {
        tries += 1;
        const items = Array.from(document.querySelectorAll('.bpx-player-setting-item, [class*="setting-item"], [class*="setting"] li'));
        const item = items.find((el) => /连播|autoplay/i.test(el.textContent ?? ''));
        if (item) {
          clearInterval(timer);
          const label = (item.querySelector('[class*="item-name"]') ?? item).textContent ?? '';
          const on = /开启/.test(item.textContent ?? '') || (item.querySelector('input[type="checkbox"]:checked') !== null);
          const changed = (wantOff && on) || (!wantOff && !on);
          if (changed) {
            const target = item.querySelector('input[type="checkbox"]') ?? item.querySelector('[class*="item-right"]') ?? item;
            target.click();
          }
          gear.click();
          resolve({ ok: true, message: '设置面板：「' + label.trim().slice(0, 12) + '」原本' + (on ? '开着' : '关着') + '，现在' + (wantOff ? '已关' : '已开') + '。' });
        } else if (tries >= 8) {
          clearInterval(timer);
          resolve({ ok: false, message: '设置面板里没找到带「连播」的开关' });
        }
      }, 250);
    });
    return uiAttempt.then((r) => {
      if (r.ok) return r;
      try {
        const raw = localStorage.getItem('bilibili_player_settings') ?? '{}';
        const cfg = JSON.parse(raw);
        const video = cfg.video ?? {};
        const was = video.autoplay;
        video.autoplay = wantOff;
        cfg.video = video;
        localStorage.setItem('bilibili_player_settings', JSON.stringify(cfg));
        return { ok: true, message: '设置面板没找到开关，改写了本地播放设置（连播原本' + (was === undefined ? '未知' : was ? '开着' : '关着') + '→现在' + (wantOff ? '关' : '开') + '）。刷新页面或下一个视频开始后生效。' };
      } catch (err) {
        return { ok: false, message: '面板没找到开关、本地设置也改不动：' + String(err).slice(0, 60) };
      }
    });
  }
  try {
    const raw = localStorage.getItem('bilibili_player_settings') ?? '{}';
    const cfg = JSON.parse(raw);
    const video = cfg.video ?? {};
    const was = video.autoplay;
    video.autoplay = wantOff;
    cfg.video = video;
    localStorage.setItem('bilibili_player_settings', JSON.stringify(cfg));
    return { ok: true, message: '改写了本地播放设置（连播原本' + (was === undefined ? '未知' : was ? '开着' : '关着') + '→现在' + (wantOff ? '关' : '开') + '）。刷新页面或下一个视频开始后生效。' };
  } catch (err) {
    return { ok: false, message: '没找到设置入口、本地设置也改不动：' + String(err).slice(0, 60) };
  }
}`;

/** Fetches a subtitle JSON, trying without credentials first (CORS). */
export const FETCH_SUBTITLE = `async (u) => {
  for (const credentials of ['omit', 'include']) {
    try {
      const r = await fetch(u, { credentials });
      if (r.ok) return await r.json();
    } catch {}
  }
  return null;
}`;

export const SCROLL_SCREENS = `(k) => {
  window.scrollBy({ top: k * window.innerHeight * 0.8, behavior: 'smooth' });
  return { y: Math.round(window.scrollY), height: Math.round(document.documentElement.scrollHeight) };
}`;

/** Video cards on the page, one entry per video, in page order. */
export const LIST_VIDEOS = `(within, exclude, max) => {
  const scope = (within && document.querySelector(within)) || document.body;
  const seen = new Set();
  const out = [];
  for (const a of Array.from(scope.querySelectorAll('a[href*="/video/BV"]'))) {
    const m = a.href.match(/\\/video\\/(BV[0-9A-Za-z]{10})/);
    if (!m || seen.has(m[1]) || m[1] === exclude) continue;
    const card = a.closest('[class*="card"], li, .video-page-card-small, .bili-video-card') ?? a;
    const text = (card.innerText || a.title || a.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!text) continue;
    seen.add(m[1]);
    out.push({ n: out.length + 1, bvid: m[1], url: 'https://www.bilibili.com/video/' + m[1], text: text.slice(0, 160) });
    if (out.length >= max) break;
  }
  return out;
}`;

export const REVEAL_VIDEO = `(id) => {
  const a = document.querySelector('a[href*="/video/' + id + '"]');
  if (!a) return false;
  (a.closest('[class*="card"], li') ?? a).scrollIntoView({ behavior: 'smooth', block: 'center' });
  return true;
}`;

export const SCROLL_TO_COMMENTS = `() => { (document.querySelector('#comment, bili-comments, #commentapp') || {}).scrollIntoView?.({ behavior: 'smooth', block: 'start' }); }`;

export const NUDGE_COMMENTS = `() => { (document.querySelector('#comment, bili-comments, #commentapp') || {}).scrollIntoView?.({ block: 'start' }); window.scrollBy(0, 80); }`;

/** Who the page thinks is signed in, from the page's own nav call. */
export const IDENTITY = `async () => {
  const r = await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' });
  const j = await r.json();
  return { isLogin: j?.data?.isLogin === true, uname: j?.data?.uname };
}`;
