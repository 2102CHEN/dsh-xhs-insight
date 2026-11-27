/**
 * Xiaohongshu bookmark reader.
 *
 * Why a real browser: Xiaohongshu exposes no public API for a user's own
 * collections. Every `/api/sns/web/...` call needs `x-s` / `x-t` signature
 * headers produced by the site's own obfuscated JS; a bare HTTP request gets
 * 406. So we drive the user's own Chrome, let the page sign its own requests,
 * and read the API responses the page already receives. Nothing is
 * reverse-engineered, and the traffic looks like a normal slow browsing session.
 *
 * The trade-off is honest: automation is against most platforms' terms, so the
 * connector is deliberately slow (sequential, 1.2-2.5s apart) and only ever
 * reads the user's own visible collections.
 */
import fs from 'node:fs';
import path from 'node:path';
import { launchChrome, attachFirstPage } from './cdp.mjs';

const HOME = 'https://www.xiaohongshu.com';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* low level                                                           */
/* ------------------------------------------------------------------ */

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'page evaluation failed';
    throw new Error(msg.split('\n')[0]);
  }
  return r.result?.value;
}

async function navigate(cdp, url, { timeout = 25000 } = {}) {
  let done;
  const loaded = new Promise(res => { done = res; });
  const off = cdp.on('Page.loadEventFired', () => done());
  const timer = setTimeout(() => done(), timeout);
  try {
    await cdp.send('Page.navigate', { url });
    await loaded;
  } finally {
    clearTimeout(timer);
    off();
  }
  await sleep(500);
}

function parseCount(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  if (!s) return 0;
  const m = s.match(/^([\d.]+)\s*([万亿wWkK]?)/);
  if (!m) return 0;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return 0;
  const unit = m[2];
  if (unit === '万' || unit === 'w' || unit === 'W') return Math.round(n * 10000);
  if (unit === '亿') return Math.round(n * 100000000);
  if (unit === 'k' || unit === 'K') return Math.round(n * 1000);
  return Math.round(n);
}

/** Collect the API payloads the page itself fetches. */
function createCapture(cdp) {
  const state = { collects: [], feeds: [], comments: [] };
  const pending = new Map();
  const kindOf = url => {
    if (url.includes('/note/collect/page')) return 'collect';
    if (url.includes('/web/v1/feed')) return 'feed';
    if (url.includes('/comment/page')) return 'comment';
    return null;
  };
  cdp.on('Network.responseReceived', p => {
    const kind = kindOf(p.response?.url || '');
    if (kind) pending.set(p.requestId, { kind, url: p.response.url });
  });
  cdp.on('Network.loadingFinished', async p => {
    const hit = pending.get(p.requestId);
    if (!hit) return;
    pending.delete(p.requestId);
    let body = null;
    for (let attempt = 0; attempt < 2 && body === null; attempt++) {
      try { body = await cdp.send('Network.getResponseBody', { requestId: p.requestId }, 8000); }
      catch { await sleep(120); }
    }
    if (!body) return;
    try {
      const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
      if (!text || text[0] !== '{' && text[0] !== '[') return;
      const json = JSON.parse(text);
      if (hit.kind === 'collect') state.collects.push({ url: hit.url, json });
      if (hit.kind === 'feed') state.feeds.push({ url: hit.url, json });
      if (hit.kind === 'comment') state.comments.push({ url: hit.url, json });
    } catch { /* not JSON, ignore */ }
  });
  return state;
}

/* ------------------------------------------------------------------ */
/* parsers                                                             */
/* ------------------------------------------------------------------ */

function cardOf(entry) {
  return entry?.noteCard || entry?.note_card || entry?.note || entry;
}

function parseCollect(json) {
  const d = json?.data;
  if (!d) return [];
  const list = d.notes || d.noteList || d.items || [];
  return list.map(entry => {
    const card = cardOf(entry);
    if (!card) return null;
    return {
      id: entry.id || card.noteId || card.note_id || entry.noteId,
      xsecToken: entry.xsecToken || entry.xsec_token || '',
      title: card.displayTitle || card.display_title || card.title || '',
      author: card.user?.nickname || card.user?.nick_name || '',
      authorId: card.user?.userId || card.user?.user_id || '',
      cover: card.cover?.urlDefault || card.cover?.url_default || card.cover?.url || '',
      type: card.type || 'normal',
      likes: parseCount(card.interactInfo?.likedCount ?? card.interact_info?.liked_count),
      collected: parseCount(card.interactInfo?.collectedCount ?? card.interact_info?.collected_count),
      comments: parseCount(card.interactInfo?.commentCount ?? card.interact_info?.comment_count),
    };
  }).filter(n => n && n.id);
}

function parseFeed(json) {
  const items = json?.data?.items || [];
  const item = items[0];
  if (!item) return null;
  const card = item.note_card || item.noteCard;
  if (!card) return null;
  const info = card.interact_info || card.interactInfo || {};
  return {
    id: card.note_id || card.noteId || item.id || '',
    title: card.title || card.display_title || card.displayTitle || '',
    desc: card.desc || card.description || '',
    tags: (card.tag_list || card.tagList || []).map(t => t.name || t.tag_name || '').filter(Boolean),
    author: card.user?.nickname || card.user?.nick_name || '',
    authorId: card.user?.user_id || card.user?.userId || '',
    publishedAt: card.time ? new Date(Number(card.time)).toISOString() : null,
    likes: parseCount(info.liked_count ?? info.likedCount),
    collected: parseCount(info.collected_count ?? info.collectedCount),
    comments: parseCount(info.comment_count ?? info.commentCount),
    imageCount: (card.image_list || card.imageList || []).length,
  };
}

/**
 * The detail page ships its note inside `__INITIAL_STATE__.note.noteDetailMap`
 * (server-rendered), so the body and the first comment page are available
 * without waiting for the XHR — and without fighting the service worker, which
 * can satisfy the feed request without leaving a body for CDP to read.
 */
async function readNoteFromState(cdp, noteId) {
  const raw = await evaluate(cdp, `(() => {
    try {
      const st = window.__INITIAL_STATE__;
      const map = st && st.note && st.note.noteDetailMap;
      if (!map) return null;
      const rec = map[${JSON.stringify(noteId)}] || Object.values(map)[0];
      if (!rec) return null;
      const n = rec.note || rec.noteCard || rec;
      const info = n.interactInfo || n.interact_info || {};
      const cs = rec.comments || n.comments || {};
      const list = Array.isArray(cs) ? cs : (cs.list || []);
      return {
        title: n.title || '',
        desc: n.desc || '',
        tags: (n.tagList || n.tag_list || []).map(t => t && (t.name || t.tagName)).filter(Boolean),
        author: (n.user && n.user.nickname) || '',
        time: Number(n.time) || 0,
        likes: info.likedCount ?? info.liked_count ?? '0',
        collected: info.collectedCount ?? info.collected_count ?? '0',
        commentCount: info.commentCount ?? info.comment_count ?? '0',
        commentList: list.slice(0, 40).map(c => ({
          id: (c && c.id) || '',
          content: (c && c.content) || '',
          likes: (c && (c.likeCount ?? c.like_count)) || 0,
          author: (c && c.userInfo && c.userInfo.nickname) || '',
        })),
        hasMoreComments: Boolean(cs && cs.hasMore),
        hasState: true,
      };
    } catch (e) { return null; }
  })()`).catch(() => null);
  if (!raw) return null;
  return {
    title: raw.title,
    desc: raw.desc,
    tags: raw.tags,
    author: raw.author,
    publishedAt: raw.time ? new Date(Number(raw.time)).toISOString() : null,
    likes: parseCount(raw.likes),
    collected: parseCount(raw.collected),
    commentsCount: parseCount(raw.commentCount),
    stateComments: raw.commentList.map(c => ({
      id: c.id, content: c.content, likes: parseCount(c.likes), author: c.author, sub: [],
    })),
    hasMoreComments: raw.hasMoreComments,
  };
}

function parseComments(json) {
  const d = json?.data;
  if (!d) return { list: [], hasMore: false, cursor: '' };
  const arr = d.comments || d.comment_list || [];
  const list = arr.map(c => ({
    id: c.id || c.comment_id || '',
    content: c.content || '',
    likes: parseCount(c.like_count ?? c.likeCount),
    author: c.user_info?.nickname || c.userInfo?.nickname || '',
    sub: (c.sub_comments || c.subComments || []).map(s => ({
      content: s.content || '',
      author: s.user_info?.nickname || s.userInfo?.nickname || '',
      likes: parseCount(s.like_count ?? s.likeCount),
    })),
  }));
  return { list, hasMore: Boolean(d.has_more ?? d.hasMore), cursor: d.cursor || '' };
}

/* ------------------------------------------------------------------ */
/* page helpers                                                        */
/* ------------------------------------------------------------------ */

async function getUserId(cdp) {
  const fromState = await evaluate(cdp, `(() => {
    try {
      const st = window.__INITIAL_STATE__;
      if (!st || !st.user || !st.user.loggedIn || st.user.loggedIn.value !== true) return null;
      const u = st.user.userPageData && st.user.userPageData.value && st.user.userPageData.value.basicInfo;
      if (u && u.userId) return u.userId;
    } catch (e) {}
    return null;
  })()`).catch(() => null);
  if (fromState) return fromState;

  // Fallback: only the "我" entry, never a feed author's link.
  return evaluate(cdp, `(() => {
    const links = [...document.querySelectorAll('a[href*="/user/profile/"]')];
    const me = links.find(a => (a.textContent || '').trim() === '我');
    if (!me) return null;
    const href = me.getAttribute('href') || '';
    return (href.match(/\\/user\\/profile\\/([0-9a-zA-Z]+)/) || [])[1] || null;
  })()`).catch(() => null);
}

async function scrollPage(cdp) {
  return evaluate(cdp, `(() => {
    let moved = false;
    const nodes = [...document.querySelectorAll('div, section, main, ul')];
    for (const el of nodes) {
      if (el.scrollHeight > el.clientHeight + 200 && el.clientHeight > 200) {
        const before = el.scrollTop;
        el.scrollTop = Math.min(el.scrollHeight, el.scrollTop + el.clientHeight * 0.85);
        if (el.scrollTop !== before) moved = true;
      }
    }
    const y = window.scrollY;
    window.scrollBy(0, Math.round(window.innerHeight * 0.85));
    if (window.scrollY !== y) moved = true;
    return moved;
  })()`).catch(() => false);
}

async function dumpDebug(cdp, dir, name) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const html = await evaluate(cdp, 'document.documentElement.outerHTML');
    const url = await evaluate(cdp, 'location.href');
    fs.writeFileSync(path.join(dir, `${name}.html`), `<!-- ${url} -->\n${html}`);
  } catch { /* diagnostics are best-effort */ }
}

/* ------------------------------------------------------------------ */
/* queue selection                                                     */
/* ------------------------------------------------------------------ */

/**
 * Pick which collected items to open.
 *
 * Keyword filtering happens *before* the expensive part: the collection list
 * already carries titles and authors, so a 500-item bookmark can be narrowed to
 * a dozen matches without opening a single note. Bodies and comments are not
 * available at this stage, so keywords only match title/author here.
 *
 * @param {object[]} items - collected list entries.
 * @param {string[]} keywords - case-insensitive substrings; empty means keep all.
 * @param {number} maxNotes - hard cap after filtering.
 * @returns {{ list: object[], matched: number, total: number }}
 */
export function selectQueue(items, keywords = [], maxNotes = 30) {
  const words = keywords.map(k => String(k || '').trim().toLowerCase()).filter(Boolean);
  let matched = items;
  if (words.length) {
    matched = items.filter(n => {
      const hay = [n.title, n.author, ...(n.tags || [])].filter(Boolean).join('\n').toLowerCase();
      return words.some(w => hay.includes(w));
    });
  }
  return { list: matched.slice(0, Math.max(1, maxNotes)), matched: matched.length, total: items.length };
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

export class XhsSession {
  constructor({ profileDir, headless = false, debugDir, chromeLog = null, noSandbox = false }) {
    this.profileDir = profileDir;
    this.headless = headless;
    this.chromeLog = chromeLog;
    this.noSandbox = noSandbox;
    this.portFile = path.join(path.dirname(profileDir), 'chrome-port.txt');
    this.debugDir = debugDir || path.join(profileDir, 'debug');
    this.chrome = null;
    this.cdp = null;
    this.capture = null;
  }

  get alive() { return Boolean(this.cdp && !this.cdp.closed && this.chrome); }

  async open() {
    if (this.alive) return;
    this.chrome = await launchChrome({
      userDataDir: this.profileDir,
      headless: this.headless,
      noSandbox: this.noSandbox,
      logFile: this.chromeLog || path.join(this.profileDir, 'chrome.log'),
      portFile: this.portFile,
    });
    this.cdp = await attachFirstPage(this.chrome.port);
    await this.cdp.send('Page.enable');
    await this.cdp.send('Network.enable');
    await this.cdp.send('Runtime.enable');
    this.capture = createCapture(this.cdp);
  }

  async close() {
    try { this.cdp?.close(); } catch { /* ignore */ }
    this.cdp = null;
    // Only a browser we were told about gets killed; a reused one is left open.
    try { await this.chrome?.close(); } catch { /* ignore */ }
    this.chrome = null;
  }

  async cookies() {
    const r = await this.cdp.send('Storage.getCookies');
    const map = {};
    for (const c of r.cookies || []) map[c.name] = c.value;
    return map;
  }

  /**
   * `web_session` is NOT a login signal: a guest visit sets one too (verified
   * against a fresh profile — cookie present, `loggedIn === false`, login modal
   * still on screen). The page's own state is authoritative.
   */
  async loginState() {
    const value = await evaluate(this.cdp, `(() => {
      try {
        const u = window.__INITIAL_STATE__ && window.__INITIAL_STATE__.user;
        if (u && u.loggedIn && typeof u.loggedIn.value === 'boolean') return u.loggedIn.value;
        // No app state (about:blank, blocked page, or a shell change): the rail's
        // "我" entry only renders for a signed-in account.
        const me = [...document.querySelectorAll('a[href*="/user/profile/"]')]
          .find(a => (a.textContent || '').trim() === '我');
        return Boolean(me);
      } catch (e) { return false; }
    })()`).catch(() => false);
    return value === true;
  }

  async loggedIn() {
    return this.loginState();
  }

  /** A blocked shell shows no usable page; say so instead of waiting forever. */
  async assertNotBlocked() {
    const text = await evaluate(this.cdp, 'document.body ? document.body.innerText.slice(0, 2000) : ""').catch(() => '');
    if (/安全限制|当前网络存在风险|300012/.test(text)) {
      throw new Error('小红书对当前浏览器/网络环境做了安全限制（300012）。请关闭无头模式、换一个网络或稍后再试。');
    }
  }

  async login({ onEvent, timeoutMs = 300000, signal } = {}) {
    const href = await evaluate(this.cdp, 'location.href').catch(() => '');
    if (!/xiaohongshu\.com/.test(href)) await navigate(this.cdp, `${HOME}/explore`);
    await this.assertNotBlocked();
    const deadline = Date.now() + timeoutMs;
    let announced = false;
    let seen = (await this.cookies()).web_session || '';
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('已取消');
      if (await this.loggedIn()) {
        onEvent?.({ type: 'login-ok' });
        return true;
      }
      if (!announced) { onEvent?.({ type: 'login-required' }); announced = true; }
      await sleep(2000);
      const now = (await this.cookies()).web_session || '';
      // A successful QR login rewrites the session cookie; the SPA sometimes
      // keeps the old `loggedIn` until a reload, so refresh once and re-check.
      if (now && now !== seen) {
        seen = now;
        await sleep(500);
        await navigate(this.cdp, `${HOME}/explore`).catch(() => {});
        await sleep(800);
        if (await this.loggedIn()) { onEvent?.({ type: 'login-ok' }); return true; }
      }
    }
    return false;
  }

  async sync({ maxNotes = 30, withComments = true, maxComments = 40, keywords = [], loginTimeoutMs = 240000, signal, onEvent, onNote } = {}) {
    const emit = e => onEvent?.(e);
    await this.open();
    // A fresh browser starts at about:blank; judging the login state there would
    // read "no login UI" and "a guest cookie" and call it signed in.
    const here = await evaluate(this.cdp, 'location.href').catch(() => '');
    if (!/xiaohongshu\.com/.test(here)) {
      await navigate(this.cdp, `${HOME}/explore`);
    }
    await this.assertNotBlocked();
    if (!(await this.loggedIn())) {
      const ok = await this.login({ onEvent, timeoutMs: loginTimeoutMs, signal });
      if (!ok) throw new Error('等待登录超时：请在打开的 Chrome 窗口里完成登录后重试。');
    }

    let userId = await getUserId(this.cdp);
    for (let i = 0; i < 3 && !userId; i++) {
      await sleep(1200);
      userId = await getUserId(this.cdp);
    }
    if (!userId) {
      await dumpDebug(this.cdp, this.debugDir, 'no-user-id');
      throw new Error('已登录但没有找到用户 ID。请确认浏览器里打开的是小红书首页且账号正常。');
    }
    emit({ type: 'user', userId });

    /* ---- collection list ---- */
    await navigate(this.cdp, `${HOME}/user/profile/${userId}?tab=fav&subTab=note`);
    await this.assertNotBlocked();
    // Nudge the lazy list: some layouts only request the first page on scroll.
    let waited = 0;
    while (this.capture.collects.length === 0 && waited < 30000) {
      if (signal?.aborted) throw new Error('已取消');
      await sleep(700);
      waited += 700;
      if (waited % 3500 < 700) await scrollPage(this.cdp).catch(() => {});
    }
    if (this.capture.collects.length === 0) {
      await dumpDebug(this.cdp, this.debugDir, 'no-collect-api');
      throw new Error('没有抓到收藏列表：可能是这个账号还没有收藏、收藏页结构变了，或页面没有加载完成。');
    }

    const byId = new Map();
    for (const payload of this.capture.collects) {
      for (const n of parseCollect(payload.json)) {
        if (!byId.has(n.id)) byId.set(n.id, n);
        else byId.set(n.id, { ...byId.get(n.id), ...n });
      }
    }
    emit({ type: 'list', count: byId.size });

    /* ---- scroll for more ---- */
    // How much of the list is already useful: with keywords we must keep
    // scrolling until enough *matches* exist, not merely enough raw entries.
    const usable = () => keywords.length
      ? selectQueue([...byId.values()], keywords, maxNotes).matched
      : byId.size;

    let idle = 0;
    const maxScrolls = 400;
    for (let i = 0; i < maxScrolls && usable() < maxNotes; i++) {
      if (signal?.aborted) throw new Error('已取消');
      const before = byId.size;
      await scrollPage(this.cdp);
      await sleep(1200);
      for (const payload of this.capture.collects) {
        for (const n of parseCollect(payload.json)) if (!byId.has(n.id)) byId.set(n.id, n);
      }
      if (byId.size === before) idle++; else idle = 0;
      emit({ type: 'scroll', count: byId.size });
      if (idle >= 5) break;
      if (!keywords.length && byId.size >= maxNotes) break;
    }

    const picked = selectQueue([...byId.values()], keywords, maxNotes);
    const queue = picked.list;
    emit({ type: 'filter', matched: picked.matched, total: picked.total, selected: queue.length });
    if (!queue.length) {
      throw new Error(`收藏里没有命中「${keywords.join(' / ')}」的笔记（共 ${picked.total} 条收藏）。`);
    }
    const notes = [];
    emit({ type: 'detail-start', total: queue.length });

    /* ---- note detail + comments ---- */
    for (let i = 0; i < queue.length; i++) {
      if (signal?.aborted) throw new Error('已取消');
      const base = queue[i];
      this.capture.feeds.length = 0;
      this.capture.comments.length = 0;

      const url = `${HOME}/explore/${base.id}${base.xsecToken ? `?xsec_token=${encodeURIComponent(base.xsecToken)}&xsec_source=pc_collect` : ''}`;
      let detail = null;
      try {
        await navigate(this.cdp, url, { timeout: 20000 });
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          const fromState = await readNoteFromState(this.cdp, base.id);
          if (fromState) { detail = fromState; break; }
          for (const payload of this.capture.feeds) {
            const parsed = parseFeed(payload.json);
            if (parsed) { detail = parsed; break; }
          }
          if (detail) break;
          await sleep(500);
        }
        if (!detail) {
          const diag = await evaluate(this.cdp, `(() => JSON.stringify({
            href: location.href,
            title: document.title,
            body: document.body ? document.body.innerText.slice(0, 300) : '',
            hasState: Boolean(window.__INITIAL_STATE__),
            noteKeys: (window.__INITIAL_STATE__ && window.__INITIAL_STATE__.note) ? Object.keys(window.__INITIAL_STATE__.note) : [],
          }))()`).catch(() => '{}');
          emit({ type: 'note-error', id: base.id, message: '详情未取到 ' + diag });
          await dumpDebug(this.cdp, this.debugDir, `detail-${base.id}`);
          try {
            fs.mkdirSync(this.debugDir, { recursive: true });
            fs.writeFileSync(path.join(this.debugDir, `detail-${base.id}.json`), diag);
          } catch { /* diagnostics are best-effort */ }
        }
      } catch (e) {
        emit({ type: 'note-error', id: base.id, message: e.message });
      }

      let comments = (detail && detail.stateComments) ? [...detail.stateComments] : [];
      if (detail && withComments) {
        await sleep(900);
        for (let round = 0; round < 4; round++) {
          for (const payload of this.capture.comments) {
            const { list } = parseComments(payload.json);
            for (const c of list) {
              if (comments.length >= maxComments) break;
              if (!comments.some(x => x.id && x.id === c.id)) comments.push(c);
            }
          }
          if (comments.length >= maxComments) break;
          await scrollPage(this.cdp);
          await sleep(900);
        }
      }

      const merged = {
        ...base,
        ...(detail || {}),
        id: base.id,
        title: detail?.title || base.title,
        author: detail?.author || base.author,
        likes: detail?.likes ?? base.likes,
        collected: detail?.collected ?? base.collected,
        commentsCount: detail?.commentsCount ?? base.comments,
        url: `${HOME}/explore/${base.id}`,
        comments: comments,
        capturedAt: new Date().toISOString(),
      };
      notes.push(merged);
      try { await onNote?.(merged, { index: i + 1, total: queue.length }); } catch { /* persistence is best-effort */ }
      emit({ type: 'note', index: i + 1, total: queue.length, note: { id: merged.id, title: merged.title } });
      await sleep(1200 + Math.floor(Math.random() * 1300));
    }

    return { userId, notes, capturedAt: new Date().toISOString(), source: 'chrome-session' };
  }
}
