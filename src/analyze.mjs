/**
 * Rule-based analysis: keyword filtering, distributions, lexicon sentiment.
 *
 * This is the "rules first" half the user asked for. It runs on the whole
 * synced corpus, costs nothing, and gives the model stage a compact brief
 * instead of raw thousands of characters.
 */

const STOP = new Set([
  '的', '了', '是', '我', '你', '他', '她', '它', '们', '这', '那', '一个', '什么', '怎么', '为什么',
  '可以', '没有', '就是', '真的', '还是', '但是', '因为', '所以', '如果', '已经', '自己', '感觉',
  '这个', '那个', '一下', '有点', '比较', '非常', '一直', '其实', '然后', '而且', '或者', '不会',
  '不是', '还有', '这些', '那些', '时候', '现在', '今天', '昨天', '明天', '大家', '分享', '推荐',
  '三个', '两个', '一个', '个月', '一次', '两次', '左右', '之前', '之后', '最近', '一直', '真的',
  '可以', '没有', '什么', '怎么', '因为', '所以', '如果', '已经', '觉得', '感觉', '比较', '还是',
]);

const POSITIVE = ['好用', '推荐', '回购', '爱了', '惊喜', '不错', '值得', '有效', '舒服', '喜欢', '绝了', '真香', '划算', '省心'];
const NEGATIVE = ['踩雷', '翻车', '劝退', '失望', '难用', '鸡肋', '智商税', '后悔', '不推荐', '拉胯', '一般', '浪费', '过敏', '刺痛'];

export function normalizeKey(s) {
  return String(s || '').trim().toLowerCase();
}

/**
 * @param {object[]} notes
 * @param {{keywords?: string[], mode?: 'any'|'all', days?: number, includeComments?: boolean}} opts
 */
export function filterNotes(notes, opts = {}) {
  const keywords = (opts.keywords || []).map(normalizeKey).filter(Boolean);
  const mode = opts.mode === 'all' ? 'all' : 'any';
  const now = opts.now ? new Date(opts.now) : new Date();
  const maxAge = opts.days ? Number(opts.days) * 86400000 : null;

  return notes.filter(n => {
    if (maxAge) {
      const t = new Date(n.publishedAt || n.capturedAt || 0).getTime();
      if (!Number.isFinite(t) || now - t > maxAge) return false;
    }
    if (!keywords.length) return true;
    const hay = [
      n.title, n.desc, n.author, ...(n.tags || []),
      ...(opts.includeComments ? (n.comments || []).map(c => c.content) : []),
    ].filter(Boolean).join('\n').toLowerCase();
    return mode === 'all' ? keywords.every(k => hay.includes(k)) : keywords.some(k => hay.includes(k));
  });
}

export function hitsOf(note, keywords) {
  const out = [];
  const fields = [
    ['标题', note.title], ['正文', note.desc], ['作者', note.author],
    ['标签', (note.tags || []).join(' ')], ['评论', (note.comments || []).map(c => c.content).join(' ')],
  ];
  for (const k of keywords) {
    const key = normalizeKey(k);
    if (!key) continue;
    for (const [field, text] of fields) {
      if (text && String(text).toLowerCase().includes(key)) { out.push({ keyword: k, field }); break; }
    }
  }
  return out;
}

/** Very small sentiment count; deliberately not a model. */
export function sentimentOf(text) {
  const s = String(text || '');
  let pos = 0, neg = 0;
  for (const w of POSITIVE) if (s.includes(w)) pos++;
  for (const w of NEGATIVE) if (s.includes(w)) neg++;
  if (pos === 0 && neg === 0) return 'neutral';
  if (pos > neg) return 'positive';
  if (neg > pos) return 'negative';
  return 'mixed';
}

/** Extract prices like ¥299 / 299元 / 1.2k, returning a range bucket. */
export function priceOf(text) {
  const s = String(text || '');
  const m = s.match(/[¥￥]\s?(\d{1,5}(?:\.\d{1,2})?)|(\d{1,5}(?:\.\d{1,2})?)\s?(?:元|块|rmb|RMB)|预算\s*[¥￥]?\s*(\d{2,5})|(\d{2,5})\s*(?:左右|以内|以下)/);
  if (!m) return null;
  const v = Number(m[1] || m[2] || m[3] || m[4]);
  if (!Number.isFinite(v) || v <= 0) return null;
  if (v < 100) return { value: v, band: '0-100' };
  if (v < 300) return { value: v, band: '100-300' };
  if (v < 500) return { value: v, band: '300-500' };
  if (v < 1000) return { value: v, band: '500-1000' };
  return { value: v, band: '1000+' };
}

function topEntries(map, n = 12) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
}

/** Characters that make a bigram a fragment rather than a phrase. */
const BAD_EDGE = new Set('了的吗呢吧啊有在和与就也很都会能我你他她它这那一是不没把被给对从到'.split(''));

/**
 * Chinese n-grams from titles/descriptions.
 *
 * Raw bigrams are noisy on short Chinese text: `银行人` yields `行人`, tags yield
 * `话题`, and `#...#` markers pollute everything. So markers are stripped first,
 * and a bigram that is contained in a clearly more frequent trigram is dropped
 * as a fragment of that phrase.
 */
function topBigrams(texts, n = 12) {
  const bi = new Map(), tri = new Map();
  const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);

  for (const text of texts) {
    const clean = String(text || '')
      .replace(/\[话题\]/g, ' ')
      .replace(/#[^#\s]{1,30}#/g, ' ')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, ' ');
    for (const chunk of clean.split(/\s+/)) {
      if (!/[\u4e00-\u9fa5]/.test(chunk)) continue;
      for (let i = 0; i < chunk.length - 1; i++) {
        const bg = chunk.slice(i, i + 2);
        if (STOP.has(bg)) continue;
        if (BAD_EDGE.has(bg[0]) || BAD_EDGE.has(bg[1])) continue;
        if (!/^[\u4e00-\u9fa5]{2}$/.test(bg)) continue;
        bump(bi, bg);
        const tg = chunk.slice(i, i + 3);
        if (/^[\u4e00-\u9fa5]{3}$/.test(tg)) bump(tri, tg);
      }
    }
  }

  // `行人`(x) inside `银行人`(y) with y >= x*0.7 is a split, not a phrase.
  for (const [name, count] of [...bi]) {
    let inside = 0;
    for (const [t, c] of tri) if (t.includes(name)) inside = Math.max(inside, c);
    if (inside >= count * 0.7) bi.delete(name);
  }

  return topEntries(bi, n).filter(x => x.count > 1);
}

export function ruleReport(notes, keywords = []) {
  const tags = new Map(), authors = new Map(), brands = new Map(), bands = new Map();
  let likes = 0, collects = 0, comments = 0, withDesc = 0;
  const sentiments = { positive: 0, neutral: 0, negative: 0, mixed: 0 };
  const keywordHits = new Map();

  for (const n of notes) {
    likes += Number(n.likes) || 0;
    collects += Number(n.collected) || 0;
    comments += Number(n.commentsCount ?? (n.comments || []).length) || 0;
    if (n.desc) withDesc++;
    for (const t of n.tags || []) tags.set(t, (tags.get(t) || 0) + 1);
    if (n.author) authors.set(n.author, (authors.get(n.author) || 0) + 1);
    if (n.brand) brands.set(n.brand, (brands.get(n.brand) || 0) + 1);
    const p = priceOf(`${n.title || ''} ${n.desc || ''}`);
    if (p) bands.set(p.band, (bands.get(p.band) || 0) + 1);
    const s = sentimentOf(`${n.title || ''} ${n.desc || ''}`);
    sentiments[s]++;
    for (const hit of hitsOf(n, keywords)) keywordHits.set(hit.keyword, (keywordHits.get(hit.keyword) || 0) + 1);
  }

  const total = notes.length || 1;
  return {
    total: notes.length,
    likes, collects, comments,
    avgLikes: Math.round(likes / total),
    avgComments: Math.round(comments / total),
    withDesc,
    sentiments,
    topTags: topEntries(tags),
    topAuthors: topEntries(authors, 8),
    topBrands: topEntries(brands, 8),
    priceBands: topEntries(bands, 6),
    keywordHits: topEntries(keywordHits, 20),
    phrases: topBigrams(notes.map(n => `${n.title || ''} ${n.desc || ''}`), 12),
  };
}

/** Compact, deterministic brief for the model stage. */
export function buildBrief(notes, report, { perNote = 12, descChars = 220 } = {}) {
  const lines = [];
  lines.push(`筛选结果：${report.total} 条笔记，总点赞 ${report.likes}，总评论 ${report.comments}，平均点赞 ${report.avgLikes}。`);
  lines.push('');
  lines.push('分布：');
  lines.push(`- 标签 Top：${report.topTags.map(t => `${t.name}(${t.count})`).join('、') || '无'}`);
  lines.push(`- 作者 Top：${report.topAuthors.map(t => `${t.name}(${t.count})`).join('、') || '无'}`);
  lines.push(`- 价格带：${report.priceBands.map(t => `${t.name}(${t.count})`).join('、') || '未识别'}`);
  lines.push(`- 情绪词统计：正向 ${report.sentiments.positive} / 中立 ${report.sentiments.neutral} / 负面 ${report.sentiments.negative}`);
  if (report.keywordHits.length) lines.push(`- 关键词命中：${report.keywordHits.map(k => `${k.name}(${k.count})`).join('、')}`);
  if (report.phrases.length) lines.push(`- 高频词组：${report.phrases.map(p => p.name).join('、')}`);
  lines.push('');
  lines.push(`笔记样本（最多 ${perNote} 条）：`);
  for (const n of notes.slice(0, perNote)) {
    const desc = String(n.desc || '').replace(/\s+/g, ' ').slice(0, descChars);
    lines.push(`--- ${n.title || '(无标题)'} | @${n.author || ''} | 赞${n.likes} 藏${n.collected} 评${n.commentsCount ?? 0}`);
    if (n.tags?.length) lines.push(`标签：${n.tags.join(' ')}`);
    if (desc) lines.push(desc);
    const cs = (n.comments || []).slice(0, 4).map(c => `· ${String(c.content || '').slice(0, 80)}`).join('\n');
    if (cs) lines.push(`评论：\n${cs}`);
  }
  return lines.join('\n');
}
