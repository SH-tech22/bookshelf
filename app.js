'use strict';
/* わたしの本棚 — 端末内(IndexedDB)に保存する個人用の蔵書管理アプリ */

const $ = (s, el = document) => el.querySelector(s);
const ZXING_URL = 'https://unpkg.com/@zxing/library@0.21.3/umd/index.min.js';

const GENRES = [
  '小説', '海外小説', '［韓国］小説',
  '詩集', '海外詩集', '［韓国］詩集',
  'エッセイ', '海外エッセイ', '［韓国］エッセイ',
  'デザイン', '海外デザイン', '［韓国］デザイン',
  '写真集', '画集', 'ファッション', 'ライフスタイル',
  '雑誌', '［韓国］雑誌', '海外雑誌',
  '映画論', '言語論', '翻訳論', 'ジャーナリズム', '人文',
  'マンガ', 'ZINE', '映画パンフレット',
];

/* ================= storage (IndexedDB) ================= */
const DB = (() => {
  let dbp;
  function open() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('bookshelf', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('books', { keyPath: 'id' });
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('books', mode);
      const out = fn(t.objectStore('books'));
      t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  }
  return {
    all: () => tx('readonly', s => s.getAll()),
    put: async b => { const r = await tx('readwrite', s => s.put(b)); scheduleSync(); return r; },
    del: async id => { const r = await tx('readwrite', s => s.delete(id)); scheduleSync(); return r; },
  };
})();

let books = [];
const state = { q: '', genre: '', sort: localGet('sort') || 'new', perRow: ['0', '15', '20'].includes(localGet('perRow')) ? localGet('perRow') : '15' };

function localGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localSet(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } }

/* ================= text utils ================= */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// 検索用の正規化：全角半角・大文字小文字・カタカナ/ひらがな・空白や記号の違いを吸収
function norm(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase()
    .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/[\s・･,，、。.\-‐－―ー〜~:：;；!！?？'"「」『』()（）【】\[\]／/]/g, '');
}
function splitList(s) {
  return String(s ?? '').split(/\s*[,，、;；]\s*/).map(x => x.trim()).filter(Boolean);
}
function uniq(arr) { return [...new Set(arr.filter(Boolean))]; }
function hash(s) { let h = 2166136261; for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

/* ================= ISBN ================= */
function toIsbn13(raw) {
  const s = String(raw ?? '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (s.length === 13 && /^97[89]\d{10}$/.test(s)) {
    const sum = [...s.slice(0, 12)].reduce((a, d, i) => a + +d * (i % 2 ? 3 : 1), 0);
    return (10 - sum % 10) % 10 === +s[12] ? s : null;
  }
  if (s.length === 10 && /^\d{9}[\dX]$/.test(s)) {
    const sum = [...s].reduce((a, d, i) => a + (d === 'X' ? 10 : +d) * (10 - i), 0);
    if (sum % 11) return null;
    const b = '978' + s.slice(0, 9);
    const c = [...b].reduce((a, d, i) => a + +d * (i % 2 ? 3 : 1), 0);
    return b + (10 - c % 10) % 10;
  }
  return null;
}
const isJapanese = i13 => /^9784/.test(i13);
const isKorean = i13 => /^97889|^97911/.test(i13);
function isbn10(i13) {
  if (!/^978\d{10}$/.test(i13 || '')) return '';
  const b = i13.slice(3, 12);
  const sum = [...b].reduce((a, d, i) => a + +d * (10 - i), 0);
  const c = (11 - sum % 11) % 11;
  return b + (c === 10 ? 'X' : c);
}
const hasHangul = s => /[\uac00-\ud7a3]/.test(s);

// APIキー（この端末の中だけに保存。GitHubには載らない）
const keys = {
  get google() { return (localGet('googleKey') || '').trim(); },
  get kakao() { return (localGet('kakaoKey') || '').trim(); },
};
function quotaError(r) { return Object.assign(new Error('quota'), { quota: true, status: r.status }); }

/* ================= genre guessing ================= */
// 分類コード等から「種類」を判定し、国（日本／韓国／海外）と組み合わせてジャンル名にする
const REGIONAL = {
  novel: ['小説', '海外小説', '［韓国］小説'],
  poetry: ['詩集', '海外詩集', '［韓国］詩集'],
  essay: ['エッセイ', '海外エッセイ', '［韓国］エッセイ'],
  design: ['デザイン', '海外デザイン', '［韓国］デザイン'],
  magazine: ['雑誌', '海外雑誌', '［韓国］雑誌'],
};
const FIXED = { photo: '写真集', art: '画集', fashion: 'ファッション', lifestyle: 'ライフスタイル', film: '映画論', manga: 'マンガ',
  language: '言語論', translation: '翻訳論', journalism: 'ジャーナリズム', humanities: '人文' };

// Cコード 4桁（例 0193）→ {kind, foreign}
function kindFromCcode(c) {
  if (!/^\d{4}$/.test(c || '')) return null;
  const form = c[1], cat = c.slice(2);
  if (cat === '79' || form === '9') return { kind: 'manga' };
  const map = {
    '93': { kind: 'novel' }, '97': { kind: 'novel', foreign: true },
    '92': { kind: 'poetry' }, '95': { kind: 'essay' }, '98': { kind: 'essay', foreign: true },
    '71': { kind: 'art' }, '72': { kind: 'photo' }, '74': { kind: 'film' }, '77': { kind: 'lifestyle' }, '70': { kind: 'design' },
  };
  if (map[cat]) return map[cat];
  if (form === '4') return { kind: 'magazine' }; // ムック
  if (cat[0] === '8') return { kind: 'language' };
  if (cat[0] === '1' || /^2[0-3]/.test(cat)) return { kind: 'humanities' };
  return null;
}
// NDC（日本十進分類）→ {kind, foreign, korean}
function kindFromNdc(n) {
  const s = String(n || '').replace(/[^\d.]/g, '');
  if (!s) return null;
  if (/^726\.1/.test(s)) return { kind: 'manga' };
  if (/^748/.test(s)) return { kind: 'photo' };
  if (/^72[0-5]|^723/.test(s)) return { kind: 'art' };
  if (/^727|^757/.test(s)) return { kind: 'design' };
  if (/^593|^589\.2/.test(s)) return { kind: 'fashion' };
  if (/^59/.test(s)) return { kind: 'lifestyle' };
  if (/^778/.test(s)) return { kind: 'film' };
  if (/^801\.7/.test(s)) return { kind: 'translation' };
  if (/^070|^699/.test(s)) return { kind: 'journalism' };
  if (/^8/.test(s)) return { kind: 'language' };
  if (/^1|^2[0-8]/.test(s)) return { kind: 'humanities' };
  const lit = s.match(/^9(\d)(\d)(?:\.(\d))?/);
  if (lit) {
    const korean = lit[1] === '2' && lit[2] === '9' && lit[3] === '1'; // 929.1 朝鮮文学
    const foreign = lit[1] !== '1';
    const form = korean ? (s.match(/^929\.1(\d)/) || [])[1] : lit[2];
    const kind = { '1': 'poetry', '3': 'novel', '4': 'essay', '5': 'essay' }[form];
    if (kind) return { kind, foreign, korean };
  }
  return null;
}
function kindFromEnglish(cats) {
  const c = (cats || []).join(' ').toLowerCase();
  if (!c) return null;
  if (/comic|graphic novel|manga/.test(c)) return { kind: 'manga' };
  if (/poetry/.test(c)) return { kind: 'poetry' };
  if (/fiction|novel/.test(c)) return { kind: 'novel' };
  if (/essay|literary collections|biography/.test(c)) return { kind: 'essay' };
  if (/photograph/.test(c)) return { kind: 'photo' };
  if (/performing arts|film|cinema|motion picture/.test(c)) return { kind: 'film' };
  if (/fashion|costume/.test(c)) return { kind: 'fashion' };
  if (/design|typograph|graphic arts/.test(c)) return { kind: 'design' };
  if (/painting|drawing|\bart\b|art \//.test(c)) return { kind: 'art' };
  if (/cook|house|home|garden|lifestyle|crafts/.test(c)) return { kind: 'lifestyle' };
  if (/periodical|magazine/.test(c)) return { kind: 'magazine' };
  if (/translat/.test(c)) return { kind: 'translation' };
  if (/journalism|mass media/.test(c)) return { kind: 'journalism' };
  if (/language arts|linguistic|foreign language/.test(c)) return { kind: 'language' };
  if (/philosophy|history|religion|psychology|social science|literary criticism/.test(c)) return { kind: 'humanities' };
  return null;
}
// 韓国人作家の名前（カタカナ表記「キム・ヨンス」など）
const KR_SURNAMES = 'キム|イ|パク|チェ|チョン|カン|チョ|ユン|チャン|イム|ハン|オ|ソ|シン|クォン|ファン|アン|ソン|ホン|ユ|コ|ムン|ヤン|ペ|ペク|ホ|ナム|シム|ノ|ハ|ク|クァク|チャ|チュ|ウ|ミン|リュ|ナ|チン|チ|オム|ピョン|ウォン|パン|ヨ|ソク|ソル|マ|ト|ワン|ヒョン|ヨム|ヨン|ユク|イン|キ|ピ|チュン|クム|オク|ミョン|テ|ピン';
const KR_NAME_RE = new RegExp(`^(${KR_SURNAMES})[・･=＝ ]\\S`);
const looksKorean = name => hasHangul(name) || KR_NAME_RE.test(String(name || '').trim());

function classifyGenre(b, i13 = b.isbn) {
  const k = kindFromNdc(b.ndc) || kindFromCcode(b.ccode) || kindFromEnglish(b.cats);
  if (!k) return '';
  if (k.kind === 'language' && /翻訳|通訳|translat|번역/i.test(b.title || '')) return '翻訳論';
  if (FIXED[k.kind]) return FIXED[k.kind];
  let region; // 0 日本, 1 海外, 2 韓国
  if (isKorean(i13 || '') || hasHangul(b.title)) region = 2;
  else if (i13 && !isJapanese(i13)) region = 1;
  else if (k.korean) region = 2;
  else if (k.foreign || (b.translators || []).length) region = looksKorean(b.author) ? 2 : 1;
  else region = 0;
  return REGIONAL[k.kind]?.[region] || '';
}

/* ================= contributors parsing ================= */
const TRANSLATOR_RE = /^(訳|翻訳|共訳|訳・解説|訳・注|訳注|訳者|監訳|編訳|translator|tr\.|옮김|역|번역|옮긴이)$/i;
const AUTHOR_RE = /^(著|作|文|著者|作者|原著|原作|著・訳|글|지음|저|著作)$/;

// [{name, role}] から 著者 / 共著者 / 翻訳者 に振り分け
function assignPeople(list) {
  let author = '';
  const co = [], tr = [];
  for (const { name, role } of list) {
    const n = name.replace(/\s*\[?\d{4}-?(\d{4})?\]?$/, '').trim();
    if (!n) continue;
    if (role && TRANSLATOR_RE.test(role)) { tr.push(n); continue; }
    if (!author && (!role || AUTHOR_RE.test(role))) { author = n; continue; }
    co.push(role && !AUTHOR_RE.test(role) ? `${n}（${role}）` : n);
  }
  if (!author && co.length) author = co.shift();
  return { author, coauthors: uniq(co), translators: uniq(tr) };
}
// 役割が不明なデータ（Googleなど）で、日本の本の「外国人著者＋日本人名」は日本人名を翻訳者とみなす
const isForeignName = n => /^[\u30a0-\u30ffA-Za-z\uac00-\ud7a3・･.\-=＝\s]+$/.test(n || '');
const isJapaneseName = n => /^[\u4e00-\u9fff\u3040-\u309f々ヶ\s　]+$/.test(n || '') || /^[\u4e00-\u9fff々]+[\s　]?[\u3040-\u30ff\u4e00-\u9fff々]+$/.test(n || '');
function guessTranslators(b) {
  if (b.translators?.length || !isForeignName(b.author) || !b.coauthors?.length) return b;
  const tr = b.coauthors.filter(isJapaneseName);
  if (!tr.length) return b;
  return { ...b, translators: tr, coauthors: b.coauthors.filter(n => !tr.includes(n)) };
}

// 「A 著 ; B, C 訳」形式（国立国会図書館）
function parseNdlAuthor(str) {
  const out = []; let buf = [];
  for (let tok of String(str || '').split(/\s*[;,，、]\s*/)) {
    tok = tok.trim(); if (!tok) continue;
    const m = tok.match(/^(.*?)\s*[\[（(]?(著|作|文|編著|編|監修|訳|翻訳|共訳|監訳|編訳|訳・解説|絵|画|イラスト|写真|原作|原著|漫画|まんが|作画|著者|作・絵|文・絵)[\]）)]?$/);
    if (m && m[1]) { buf.push(m[1]); buf.forEach(name => out.push({ name, role: m[2] })); buf = []; }
    else buf.push(tok);
  }
  buf.forEach(name => out.push({ name, role: '' }));
  return out;
}
// 「村上春樹／著 柴田元幸／訳」形式（openBD）
function parseOpenbdAuthor(str) {
  const out = [];
  const re = /([^／]+?)／(\S+)/g; let m;
  while ((m = re.exec(String(str || '')))) out.push({ name: m[1].trim(), role: m[2].replace(/[　\s]+$/, '') });
  if (!out.length && str) out.push({ name: String(str).trim(), role: '' });
  return out;
}

/* ================= lookup APIs ================= */
function fetchT(url, ms = 9000, opt = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  return fetch(url, { ...opt, signal: ac.signal })
    .then(r => { if (!r.ok && r.status !== 404) throw new Error('HTTP ' + r.status); return r; })
    .finally(() => clearTimeout(t));
}

async function fromOpenBD(i13) {
  const r = await fetchT(`https://api.openbd.jp/v1/get?isbn=${i13}`);
  const j = await r.json();
  const d = j && j[0];
  if (!d) return null;
  const s = d.summary || {};
  const desc = d.onix?.DescriptiveDetail || {};
  const ccode = (desc.Subject || []).find(x => x.SubjectSchemeIdentifier === '78')?.SubjectCode || '';
  const people = assignPeople(parseOpenbdAuthor(s.author));
  return {
    title: [s.title, s.volume].filter(Boolean).join(' '),
    ...people,
    publisher: s.publisher || '',
    year: (String(s.pubdate || '').match(/\d{4}/) || [''])[0],
    ccode,
    cover: s.cover || '', _src: 'openbd',
  };
}

function ndlItemToBook(item) {
  const g = tag => [...item.getElementsByTagName(tag)].map(e => e.textContent.trim()).filter(Boolean);
  const title = g('dc:title')[0] || g('title')[0] || '';
  const volume = g('dcndl:volume')[0] || '';
  const authorStr = g('author')[0] || g('dc:creator').join(', ');
  const people = assignPeople(parseNdlAuthor(authorStr));
  const ndcEl = [...item.getElementsByTagName('dc:subject')].find(e => /NDC/i.test(e.getAttribute('xsi:type') || ''));
  const isbnEl = [...item.getElementsByTagName('dc:identifier')].find(e => /ISBN/i.test(e.getAttribute('xsi:type') || ''));
  const i13 = toIsbn13(isbnEl?.textContent || '') || '';
  const issued = g('dcterms:issued')[0] || g('dc:date')[0] || g('pubDate')[0] || '';
  return {
    isbn: i13,
    title: [title, volume].filter(Boolean).join(' '),
    ...people,
    publisher: g('dc:publisher')[0] || '',
    year: (issued.match(/\d{4}/) || [''])[0],
    ndc: ndcEl?.textContent || '',
    cover: i13 ? `https://ndlsearch.ndl.go.jp/thumbnail/${i13}.jpg` : '',
    _coverMaybe: true,
  };
}
async function ndlSearch(params, cnt = 10) {
  const qs = new URLSearchParams({ ...params, cnt: String(cnt), mediatype: 'books' });
  const r = await fetchT(`https://ndlsearch.ndl.go.jp/api/opensearch?${qs}`);
  const xml = new DOMParser().parseFromString(await r.text(), 'application/xml');
  return [...xml.getElementsByTagName('item')].map(ndlItemToBook).filter(b => b.title);
}
async function fromNDL(i13) {
  const items = await ndlSearch({ isbn: i13 }, 3);
  return items[0] || null;
}

function gbToBook(v) {
  const vi = v.volumeInfo || {};
  const ids = vi.industryIdentifiers || [];
  const i13 = toIsbn13(ids.find(x => x.type === 'ISBN_13')?.identifier || ids.find(x => x.type === 'ISBN_10')?.identifier || '') || '';
  const authors = vi.authors || [];
  let img = vi.imageLinks?.thumbnail || vi.imageLinks?.smallThumbnail || '';
  if (img) img = img.replace(/^http:/, 'https:').replace('&edge=curl', '');
  return {
    isbn: i13,
    title: [vi.title, vi.subtitle].filter(Boolean).join(' '),
    author: authors[0] || '', coauthors: authors.slice(1), translators: [],
    publisher: vi.publisher || '',
    year: (String(vi.publishedDate || '').match(/\d{4}/) || [''])[0],
    cats: vi.categories || [],
    cover: img, _src: 'google',
  };
}
async function googleFetch(params) {
  const qs = new URLSearchParams(params);
  if (keys.google) qs.set('key', keys.google);
  let r;
  try { r = await fetchT(`https://www.googleapis.com/books/v1/volumes?${qs}`); }
  catch (e) { if (/HTTP (429|403)/.test(e.message)) throw quotaError({ status: e.message }); throw e; }
  return r.json();
}
async function fromGoogle(i13) {
  const j = await googleFetch({ q: `isbn:${i13}` });
  return j.items?.[0] ? gbToBook(j.items[0]) : null;
}
async function googleSearch(q) {
  const j = await googleFetch({ q, maxResults: '10' });
  return (j.items || []).map(gbToBook).filter(b => b.title);
}

/* Kakao 책 검색（韓国の本に強い。REST APIキーが必要） */
function kakaoToBook(d) {
  const i13 = String(d.isbn || '').split(/\s+/).map(toIsbn13).find(Boolean) || '';
  const authors = (d.authors || []).filter(Boolean);
  const thumb = String(d.thumbnail || '').replace(/^http:/, 'https:');
  const m = thumb.match(/[?&]fname=([^&]+)/);
  const big = m ? decodeURIComponent(m[1]).replace(/^http:/, 'https:') : '';
  return {
    isbn: i13,
    title: d.title || '',
    author: authors[0] || '', coauthors: authors.slice(1), translators: (d.translators || []).filter(Boolean),
    publisher: d.publisher || '',
    year: (String(d.datetime || '').match(/\d{4}/) || [''])[0],
    cover: big || thumb, coverAlt: big ? thumb : '', _src: 'kakao',
  };
}
async function kakaoFetch(params) {
  if (!keys.kakao) return null;
  let r;
  try {
    r = await fetchT(`https://dapi.kakao.com/v3/search/book?${new URLSearchParams(params)}`, 9000, { headers: { Authorization: `KakaoAK ${keys.kakao}` } });
  } catch (e) { if (/HTTP (401|403|429)/.test(e.message)) throw quotaError({ status: e.message }); throw e; }
  return r.json();
}
async function fromKakao(i13) {
  const j = await kakaoFetch({ target: 'isbn', query: i13 });
  return j?.documents?.[0] ? kakaoToBook(j.documents[0]) : null;
}
async function kakaoSearch(q) {
  const j = await kakaoFetch({ query: q, size: '10' });
  return (j?.documents || []).map(kakaoToBook).filter(b => b.title);
}

async function fromOpenLibrary(i13) {
  const r = await fetchT(`https://openlibrary.org/api/books?bibkeys=ISBN:${i13}&format=json&jscmd=data`);
  const j = await r.json();
  const d = j[`ISBN:${i13}`];
  if (!d) return null;
  const authors = (d.authors || []).map(a => a.name);
  return {
    title: [d.title, d.subtitle].filter(Boolean).join(' '),
    author: authors[0] || '', coauthors: authors.slice(1), translators: [],
    publisher: d.publishers?.[0]?.name || '',
    year: (String(d.publish_date || '').match(/\d{4}/) || [''])[0],
    cats: (d.subjects || []).map(s => s.name),
    cover: d.cover?.large || d.cover?.medium || '', _src: 'ol',
  };
}

// 画像URLが実在するか（無い場合は 404 や 1px の画像が返る）
function imageOk(url, ms = 9000) {
  return new Promise(res => {
    if (!url) return res(false);
    const img = new Image(); const t = setTimeout(() => res(false), ms);
    img.onload = () => { clearTimeout(t); res(img.naturalWidth > 10); };
    img.onerror = () => { clearTimeout(t); res(false); };
    img.src = url;
  });
}

// 複数のデータ元に同時に問い合わせて、優先度順に空欄を埋めていく
async function lookupIsbn(i13) {
  const order = isJapanese(i13) ? [fromOpenBD, fromNDL, fromGoogle, fromOpenLibrary]
    : isKorean(i13) ? [fromKakao, fromGoogle, fromOpenLibrary, fromNDL]
    : [fromGoogle, fromOpenLibrary, fromKakao, fromNDL, fromOpenBD];
  const results = await Promise.allSettled(order.map(f => f(i13)));
  const found = results.map(r => (r.status === 'fulfilled' ? r.value : null)).filter(Boolean);
  const rejected = results.filter(r => r.status === 'rejected');
  if (!found.length) {
    return { book: null, offline: rejected.length === results.length, quota: rejected.some(r => r.reason?.quota) };
  }
  let b = { isbn: i13, title: '', author: '', coauthors: [], translators: [], publisher: '', year: '', genre: '', cover: '', ndc: '', ccode: '', cats: [] };
  // 役割（著・訳）がわかるデータ元を優先して人名を採用
  const withRoles = found.filter(f => ['openbd', 'kakao'].includes(f._src) || f.ndc !== undefined);
  const people = withRoles.find(f => f.author) || found.find(f => f.author);
  if (people) Object.assign(b, { author: people.author, coauthors: people.coauthors || [], translators: people.translators || [] });
  if (!b.translators.length) { const t = found.find(f => f.translators?.length); if (t) b.translators = t.translators; }
  for (const f of found) {
    for (const k of ['title', 'publisher', 'year', 'ndc', 'ccode']) if (!b[k] && f[k]) b[k] = f[k];
    if (!b.cats.length && f.cats?.length) b.cats = f.cats;
  }
  if (isJapanese(i13) && people && !withRoles.includes(people)) b = guessTranslators(b);
  b.genre = classifyGenre(b, i13);
  b.cover = await findCover(coverCandidates(i13, found));
  delete b.ndc; delete b.ccode; delete b.cats;
  return { book: b };
}

/* ---------- 書影さがし ---------- */
// 候補を優先度順に並べる（日本の本は出版社提供 → 国会図書館 → Amazon → Google の順）
function coverCandidates(i13, found = []) {
  const from = src => found.filter(f => f && f._src === src && f.cover).flatMap(f => [f.cover, f.coverAlt]);
  const i10 = isbn10(i13);
  const amazon = loc => (i10 ? [`https://images-na.ssl-images-amazon.com/images/P/${i10}.${loc}.LZZZZZZZ.jpg`] : []);
  const ndl = [`https://ndlsearch.ndl.go.jp/thumbnail/${i13}.jpg`];
  const ol = [`https://covers.openlibrary.org/b/isbn/${i13}-L.jpg?default=false`];
  const kyobo = [`https://contents.kyobobook.co.kr/sih/fit-in/458x0/pdt/${i13}.jpg`]; // 教保文庫（韓国）
  const list = isJapanese(i13)
    ? [...from('openbd'), ...ndl, ...amazon('09'), ...from('google'), ...ol]
    : isKorean(i13)
      ? [...from('kakao'), ...kyobo, ...from('google'), ...ol, ...amazon('01'), ...ndl]
      : [...from('google'), ...amazon('01'), ...ol, ...from('kakao'), ...kyobo, ...ndl, ...amazon('09')];
  return uniq(list);
}
// すべての候補を同時に確認し、優先度の高いものから採用
async function findCover(list) {
  const checks = list.map(u => imageOk(u));
  for (let i = 0; i < list.length; i++) if (await checks[i]) return list[i];
  return '';
}
// 登録済みの本の表紙を探し直す（APIは表紙を持っていそうなものだけ問い合わせる）
async function refetchCover(i13) {
  const srcs = isJapanese(i13) ? [fromOpenBD, fromGoogle] : isKorean(i13) ? [fromKakao, fromGoogle] : [fromGoogle, fromOpenLibrary];
  const res = await Promise.allSettled(srcs.map(f => f(i13)));
  const found = res.map(r => (r.status === 'fulfilled' ? r.value : null)).filter(Boolean);
  return findCover(coverCandidates(i13, found));
}

async function searchByTitle(q) {
  const tasks = hasHangul(q) ? [kakaoSearch(q), googleSearch(q)] : [ndlSearch({ any: q }, 10), googleSearch(q), kakaoSearch(q)];
  const res = await Promise.allSettled(tasks);
  const out = []; const seen = new Set();
  for (const r of res) {
    if (r.status !== 'fulfilled') continue;
    for (const b of r.value) {
      const key = b.isbn || norm(b.title + b.author);
      if (seen.has(key)) continue; seen.add(key);
      out.push({ ...b, genre: classifyGenre(b, b.isbn) });
    }
  }
  return { items: out, failed: res.every(r => r.status === 'rejected') };
}

/* ================= rendering: shelf ================= */
const SPINE_COLORS = ['#7a2e2e', '#2f4a6d', '#3e5c46', '#8a6a2f', '#5b3a5e', '#2d2d2d', '#b5651d', '#456b73', '#9c3d54', '#e3d5bb', '#c9b18a', '#6d7f4e', '#1f3b57', '#efe7d6', '#a83e2c', '#4b4f8a'];
function spineColor(b) {
  const bg = SPINE_COLORS[hash(b.title + b.id) % SPINE_COLORS.length];
  const n = parseInt(bg.slice(1), 16);
  const lum = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return { bg, fg: lum > 0.6 ? '#2b2118' : '#f6eee0' };
}

const searchCache = new WeakMap(); // 3000冊でも軽く検索できるよう正規化済み文字列をキャッシュ
function matchBook(b, nq) {
  if (!nq) return true;
  let t = searchCache.get(b);
  if (!t) {
    t = [b.title, b.author, ...(b.coauthors || []), ...(b.translators || []), b.publisher, b.genre, b.isbn, b.note].map(norm).join('\u0001');
    searchCache.set(b, t);
  }
  return t.includes(nq);
}

function sortedBooks(list) {
  const coll = new Intl.Collator('ja');
  const s = [...list];
  if (state.sort === 'title') s.sort((a, b) => coll.compare(a.title, b.title));
  else if (state.sort === 'author') s.sort((a, b) => coll.compare(a.author || '', b.author || '') || coll.compare(a.title, b.title));
  else s.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return s;
}

function renderShelf() {
  const area = $('#shelfArea');
  const nq = norm(state.q);
  const list = sortedBooks(books.filter(b => (!state.genre || b.genre === state.genre) && matchBook(b, nq)));
  $('#count').textContent = books.length ? `${books.length}冊` + (list.length !== books.length ? `（表示 ${list.length}）` : '') : '';

  if (!books.length) {
    area.innerHTML = `<div class="shelf"></div><p class="empty"><strong>まだ本がありません</strong><br>右下の「＋」からバーコードを読み取るか、<br>手動で登録してください。</p>`;
    return;
  }
  if (!list.length) {
    area.innerHTML = `<p class="empty">「${esc(state.q || state.genre)}」に当てはまる本は<br><strong>本棚にありません</strong></p>`;
    return;
  }
  let groups;
  if (state.sort === 'genre') {
    const m = new Map();
    for (const b of list) { const g = b.genre || '未分類'; if (!m.has(g)) m.set(g, []); m.get(g).push(b); }
    const order = [...GENRES, '未分類'];
    groups = [...m.entries()].sort((a, b) => (order.indexOf(a[0]) + 1 || 99) - (order.indexOf(b[0]) + 1 || 99));
  } else groups = [['', list]];

  const per = +state.perRow || 0; // 0 = 大きめの背表紙で折り返し
  let fitStyle = '';
  if (per) {
    // 画面幅に per 冊ぴったり収める（左右の枠・余白を除いた幅で計算）
    const inner = Math.max(200, (area.clientWidth || window.innerWidth) - 64);
    const w = inner / per;
    const fs = Math.max(9, Math.min(14, Math.floor(w * 0.6)));
    fitStyle = ` style="--per:${per};--fs:${fs}px"`;
  }
  const shelfHtml = arr => `<div class="shelf${per ? ' fit' : ''}"${fitStyle}>${arr.map(b => spineHtml(b, !!per)).join('')}</div>`;
  area.innerHTML = groups.map(([label, arr]) => `
    <section class="shelf-group">
      ${label ? `<h2 class="shelf-label">${esc(label)}（${arr.length}）</h2>` : ''}
      ${shelfHtml(arr)}
    </section>`).join('');
}

function spineHtml(b, fit = false) {
  const { bg, fg } = spineColor(b);
  const h = hash(b.id + b.title);
  if (fit) {
    const height = 112 + (h % 34);
    return `<div class="slot"><button class="spine${state.q ? ' hit' : ''} noauthor" data-id="${esc(b.id)}" style="height:${height}px;background:${bg};color:${fg}" title="${esc(b.title)}" aria-label="${esc(b.title)}"><span class="t">${esc(b.title)}</span></button></div>`;
  }
  const height = 148 + (h % 40);
  const len = [...b.title].length;
  const width = Math.min(50, Math.max(30, 26 + Math.min(len, 20) * 0.9 + (h >> 8) % 6));
  const sub = b.author || b.publisher || '';
  return `<div class="slot"><button class="spine${state.q ? ' hit' : ''}${sub ? '' : ' noauthor'}" data-id="${esc(b.id)}" style="height:${height}px;width:${width}px;background:${bg};color:${fg}" title="${esc(b.title)}" aria-label="${esc(b.title)}">
    <span class="t">${esc(b.title)}</span>${sub ? `<span class="a">${esc(sub)}</span>` : ''}</button></div>`;
}

function renderChips() {
  const counts = {};
  books.forEach(b => { if (b.genre) counts[b.genre] = (counts[b.genre] || 0) + 1; });
  const gs = Object.keys(counts).sort((a, b) => (GENRES.indexOf(a) + 1 || 99) - (GENRES.indexOf(b) + 1 || 99));
  if (state.genre && !counts[state.genre]) state.genre = '';
  $('#chips').innerHTML = [`<button class="chip${!state.genre ? ' on' : ''}" data-genre="">すべて</button>`,
    ...gs.map(g => `<button class="chip${state.genre === g ? ' on' : ''}" data-genre="${esc(g)}">${esc(g)} ${counts[g]}</button>`)].join('');

}

function renderAll() { renderChips(); renderShelf(); }

/* ================= search suggestions ================= */
function highlight(text, nq) {
  const t = String(text ?? '');
  if (!nq) return esc(t);
  // 正規化後の一致位置を元の文字列にマッピング
  const chars = [...t]; const map = []; let n = '';
  chars.forEach((c, i) => { const x = norm(c); for (let k = 0; k < x.length; k++) map.push(i); n += x; });
  const at = n.indexOf(nq);
  if (at < 0) return esc(t);
  const s = map[at], e = map[at + nq.length - 1] + 1;
  return esc(chars.slice(0, s).join('')) + '<mark>' + esc(chars.slice(s, e).join('')) + '</mark>' + esc(chars.slice(e).join(''));
}

function renderSuggest() {
  const box = $('#suggest');
  const nq = norm(state.q);
  if (!nq) { box.hidden = true; return; }
  const people = new Map(), genres = new Map(), pubs = new Map();
  const hits = [];
  for (const b of books) {
    let reason = '';
    if (norm(b.title).includes(nq)) reason = 'title';
    for (const [arr, kind] of [[[b.author], '著者'], [b.coauthors || [], '共著者'], [b.translators || [], '翻訳者']]) {
      for (const p of arr) if (p && norm(p).includes(nq)) { people.set(p, kind); reason ||= kind; }
    }
    if (b.publisher && norm(b.publisher).includes(nq)) { pubs.set(b.publisher, 1); reason ||= '出版社'; }
    if (b.genre && norm(b.genre).includes(nq)) { genres.set(b.genre, 1); reason ||= 'ジャンル'; }
    if (!reason && (norm(b.isbn).includes(nq) || norm(b.note).includes(nq))) reason = 'その他';
    if (reason) hits.push({ b, reason });
  }
  hits.sort((a, b) => (a.reason === 'title' ? 0 : 1) - (b.reason === 'title' ? 0 : 1) || (norm(a.b.title).indexOf(nq) - norm(b.b.title).indexOf(nq)));
  const rows = [];
  for (const [p, kind] of [...people].slice(0, 4)) rows.push(`<button data-q="${esc(p)}"><span class="s-tag">${kind}</span>${highlight(p, nq)}<span class="s-sub">　の本をすべて表示</span></button>`);
  for (const g of [...genres.keys()].slice(0, 3)) rows.push(`<button data-genre="${esc(g)}"><span class="s-tag">ジャンル</span>${highlight(g, nq)}</button>`);
  for (const p of [...pubs.keys()].slice(0, 2)) rows.push(`<button data-q="${esc(p)}"><span class="s-tag">出版社</span>${highlight(p, nq)}</button>`);
  for (const { b } of hits.slice(0, 8)) {
    const sub = [b.author, ...(b.translators || []).map(t => t + ' 訳'), b.publisher, b.year].filter(Boolean).join(' / ');
    rows.push(`<button data-id="${esc(b.id)}"><div class="s-title">📕 ${highlight(b.title, nq)}</div><div class="s-sub">${highlight(sub, nq)}</div></button>`);
  }
  box.innerHTML = rows.length ? rows.join('') : `<div class="s-empty">「${esc(state.q)}」は本棚にありません</div>`;
  box.hidden = false;
}

/* ================= covers ================= */
function coverHtml(b, cls = '') {
  const src = b.coverData || b.cover;
  const { bg, fg } = spineColor(b);
  const gen = `<div class="cover gen ${cls}" style="background:${bg};color:${fg}"><div class="gt">${esc(b.title || '（タイトル未入力）')}</div><div class="ga">${esc(b.author || '')}</div></div>`;
  if (!src) return gen;
  return `<div class="cover ${cls}"><img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fallback="${esc(gen)}"></div>`;
}
document.addEventListener('error', e => {
  const img = e.target;
  if (img.tagName === 'IMG' && img.dataset.fallback) {
    const tmp = document.createElement('div'); tmp.innerHTML = img.dataset.fallback;
    img.closest('.cover').replaceWith(tmp.firstElementChild);
  }
}, true);

// 外出先（オフライン）でも表紙が見られるよう、登録時に画像をキャッシュしておく
async function cacheCover(url) {
  if (!url || !('caches' in window) || url.startsWith('data:')) return;
  try {
    const r = await fetch(url, { mode: 'no-cors' });
    const c = await caches.open('covers-v1');
    await c.put(url, r);
  } catch { /* ignore */ }
}

function resizeImage(file, max = 900) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const sc = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * sc); cv.height = Math.round(img.height * sc);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      res(cv.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('画像を読み込めませんでした')); };
    img.src = url;
  });
}

/* ================= dialogs ================= */
function openDlg(id) { const d = $(id); if (!d.open) d.showModal(); return d; }
function closeDlg(id) { const d = $(id); if (d.open) d.close(); }
document.querySelectorAll('dialog').forEach(d => {
  d.addEventListener('click', e => {
    if (e.target === d && !d.classList.contains('full')) d.close(); // 背景タップで閉じる
    if (e.target.closest('[data-close]')) d.close();
  });
});

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  const top = [...document.querySelectorAll('dialog[open]')].pop();
  (top || document.body).appendChild(t);
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ---------- detail ---------- */
let currentId = null;
function showDetail(id, badge = '') {
  const b = books.find(x => x.id === id);
  if (!b) return;
  currentId = id;
  const row = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
  const link = v => `<a href="#" data-q="${esc(v)}">${esc(v)}</a>`;
  $('#detailBody').innerHTML = `
    <div class="detail">
      ${badge ? `<div class="badge-wrap"><span class="badge">${esc(badge)}</span></div>` : ''}
      ${coverHtml(b, 'detail-cover')}
      <h3>${esc(b.title)}</h3>
      <div class="by">${esc([b.author, ...(b.translators || []).map(t => t + ' 訳')].filter(Boolean).join(' ／ '))}</div>
      <dl>
        ${row('著者', b.author && link(b.author))}
        ${row('共著者', (b.coauthors || []).map(link).join('、'))}
        ${row('翻訳者', (b.translators || []).map(link).join('、'))}
        ${row('出版社', b.publisher && link(b.publisher))}
        ${row('発行年', esc(b.year))}
        ${row('ジャンル', b.genre && `<a href="#" data-genre="${esc(b.genre)}">${esc(b.genre)}</a>`)}
        ${row('ISBN', esc(b.isbn))}
        ${row('メモ', esc(b.note).replace(/\n/g, '<br>'))}
        ${row('登録日', new Date(b.createdAt).toLocaleDateString('ja-JP'))}
      </dl>
    </div>`;
  openDlg('#dlgDetail');
}
$('#detailBody').addEventListener('click', e => {
  const a = e.target.closest('a[data-q], a[data-genre]');
  if (!a) return;
  e.preventDefault();
  closeDlg('#dlgDetail');
  if (a.dataset.genre !== undefined) { state.genre = a.dataset.genre; state.q = ''; $('#q').value = ''; }
  else { state.q = a.dataset.q; $('#q').value = a.dataset.q; state.genre = ''; }
  renderAll(); window.scrollTo({ top: 0 });
});
$('#btnEdit').onclick = () => { const b = books.find(x => x.id === currentId); closeDlg('#dlgDetail'); openEditor(b, { mode: 'edit' }); };
$('#btnDelete').onclick = async () => {
  const b = books.find(x => x.id === currentId);
  if (!b || !confirm(`「${b.title}」を本棚から削除しますか？`)) return;
  await DB.del(b.id);
  books = books.filter(x => x.id !== b.id);
  closeDlg('#dlgDetail'); renderAll(); toast('削除しました');
};

/* ---------- editor ---------- */
let editing = null; // {book, mode}
function findDuplicate(b, selfId) {
  if (b.isbn) { const d = books.find(x => x.isbn === b.isbn && x.id !== selfId); if (d) return d; }
  const nt = norm(b.title);
  if (!nt) return null;
  return books.find(x => x.id !== selfId && norm(x.title) === nt && (!b.author || !x.author || norm(x.author) === norm(b.author))) || null;
}

function openEditor(book, { mode = 'new', notice = '', warn = false } = {}) {
  editing = { book: { ...book }, mode };
  const f = $('#editForm');
  f.title.value = book.title || '';
  f.author.value = book.author || '';
  f.coauthors.value = (book.coauthors || []).join(', ');
  f.translators.value = (book.translators || []).join(', ');
  f.publisher.value = book.publisher || '';
  f.year.value = book.year || '';
  f.isbn.value = book.isbn || '';
  const gsel = f.genre;
  gsel.innerHTML = '<option value="">（未設定）</option>' + GENRES.map(g => `<option>${esc(g)}</option>`).join('')
    + (book.genre && !GENRES.includes(book.genre) ? `<option value="${esc(book.genre)}">${esc(book.genre)}（旧ジャンル）</option>` : '');
  gsel.value = book.genre || '';
  f.note.value = book.note || '';
  $('#btnSave').textContent = mode === 'edit' ? '保存' : '本棚に登録';
  const n = $('#editNotice');
  n.hidden = !notice; n.className = 'notice' + (warn ? ' warn' : ''); n.innerHTML = notice;
  renderEditCover();
  openDlg('#dlgEdit');
  if (mode === 'manual') setTimeout(() => f.title.focus(), 50);
}
function renderEditCover() {
  const f = $('#editForm');
  $('#editCover').innerHTML = coverHtml({ ...editing.book, title: f.title.value, author: f.author.value, id: editing.book.id || 'new' });
}
$('#editForm').title.addEventListener('input', () => { if (!editing.book.cover && !editing.book.coverData) renderEditCover(); });
$('#coverInput').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try { editing.book.coverData = await resizeImage(file); renderEditCover(); }
  catch (err) { toast(err.message); }
};
$('#btnCoverClear').onclick = () => { editing.book.coverData = ''; editing.book.cover = ''; renderEditCover(); };
$('#btnCoverFind').onclick = async () => {
  const i13 = toIsbn13($('#editForm').isbn.value);
  if (!i13) return toast('表紙を探すにはISBNが必要です');
  const btn = $('#btnCoverFind'); btn.disabled = true; btn.textContent = '探しています…';
  try {
    const url = await refetchCover(i13);
    if (url) { editing.book.cover = url; editing.book.coverData = ''; renderEditCover(); toast('表紙が見つかりました'); }
    else toast('表紙が見つかりませんでした。「表紙を撮影」で撮ることができます', 4000);
  } finally { btn.disabled = false; btn.textContent = '🔎 表紙を探す'; }
};
$('#editNotice').addEventListener('click', e => {
  if (e.target.closest('[data-open-keys]')) { closeDlg('#dlgEdit'); openMenu(true); return; }
  const btn = e.target.closest('[data-show]');
  if (btn) { closeDlg('#dlgEdit'); showDetail(btn.dataset.show); }
});

$('#editForm').onsubmit = async e => {
  e.preventDefault();
  const f = e.target;
  const isbnRaw = f.isbn.value.trim();
  const i13 = isbnRaw ? toIsbn13(isbnRaw) : '';
  const b = {
    ...editing.book,
    title: f.title.value.trim(),
    author: f.author.value.trim(),
    coauthors: splitList(f.coauthors.value),
    translators: splitList(f.translators.value),
    publisher: f.publisher.value.trim(),
    year: f.year.value.trim(),
    isbn: i13 || isbnRaw, // ISBNとして不正でも入力値は残す
    genre: f.genre.value,
    note: f.note.value.trim(),
    updatedAt: Date.now(),
  };
  if (!b.title) return toast('タイトルを入力してください');
  if (editing.mode !== 'edit') {
    const dup = findDuplicate(b);
    if (dup && !confirm(`「${dup.title}」はすでに本棚にあります。\nそれでも登録しますか？（2冊目として）`)) return;
    b.id = uid(); b.createdAt = Date.now();
  }
  delete b._coverMaybe;
  await DB.put(b);
  const i = books.findIndex(x => x.id === b.id);
  if (i >= 0) books[i] = b; else books.push(b);
  cacheCover(b.cover);
  closeDlg('#dlgEdit');
  renderAll();
  toast(editing.mode === 'edit' ? '保存しました' : `「${b.title}」を登録しました`);
  if (editing.mode === 'edit') showDetail(b.id);
};

/* ================= ISBN flow ================= */
async function handleIsbn(i13) {
  const owned = books.filter(b => b.isbn === i13);
  if (owned.length) {
    closeDlg('#dlgAdd'); closeDlg('#dlgInput');
    showDetail(owned[0].id, owned.length > 1 ? `持っています（${owned.length}冊）` : '✓ この本は持っています');
    return;
  }
  toast('書籍情報を検索中…', 15000);
  const { book, offline, quota } = await lookupIsbn(i13);
  $('#toast').hidden = true;
  closeDlg('#dlgAdd'); closeDlg('#dlgInput');
  if (book) {
    const dup = findDuplicate(book);
    const notice = dup
      ? `⚠️ 同じタイトルの本「${esc(dup.title)}」が本棚にあります（版違いかもしれません）。<br><button type="button" class="plain small-btn" data-show="${esc(dup.id)}">その本を見る</button>`
      : '🆕 <b>まだ持っていない本です。</b>内容を確認して登録してください。';
    openEditor({ ...book, source: 'isbn' }, { notice, warn: !!dup });
  } else {
    let why = offline ? '書籍データベースに接続できませんでした。電波の良い所で再度お試しください。' : `ISBN ${i13} の情報はデータベースに見つかりませんでした。`;
    const needKey = !isJapanese(i13) && (isKorean(i13) ? !keys.kakao : !keys.google);
    if (quota) why += '<br>（Googleブックスの無料利用枠が混み合っています）';
    if (needKey) why += `<br>${isKorean(i13) ? '韓国の本は<b>Kakao</b>' : '外国の本は<b>Google</b>'}のAPIキーを設定すると見つかりやすくなります。<br><button type="button" class="plain small-btn" data-open-keys>APIキーを設定する</button>`;
    openEditor({ isbn: i13 }, { mode: 'manual', notice: `🔎 ${why}<br>手動で入力して登録することもできます。`, warn: true });
  }
}

/* ================= barcode scanner ================= */
let zxingLoad;
function loadZXing() {
  if (window.ZXing) return Promise.resolve(window.ZXing);
  zxingLoad ||= new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = ZXING_URL; s.onload = () => res(window.ZXing); s.onerror = () => { zxingLoad = null; rej(new Error('読み取り機能を読み込めませんでした')); };
    document.head.appendChild(s);
  });
  return zxingLoad;
}
async function makeDecoder() {
  if ('BarcodeDetector' in window) {
    try {
      const fm = await BarcodeDetector.getSupportedFormats();
      if (fm.includes('ean_13')) {
        const det = new BarcodeDetector({ formats: ['ean_13'] });
        return async canvas => (await det.detect(canvas)).map(r => r.rawValue);
      }
    } catch { /* fall through */ }
  }
  const Z = await loadZXing();
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  const reader = new Z.MultiFormatReader(); reader.setHints(hints);
  return async canvas => {
    try {
      const src = new Z.HTMLCanvasElementLuminanceSource(canvas);
      const bmp = new Z.BinaryBitmap(new Z.HybridBinarizer(src));
      return [reader.decode(bmp).getText()];
    } catch { return []; }
  };
}
const pickIsbn = codes => codes.map(toIsbn13).find(Boolean) || null;

let scanStream = null, scanning = false;
async function startScan() {
  closeDlg('#dlgAdd');
  openDlg('#dlgScan');
  $('#scanMsg').textContent = 'カメラを起動中…';
  // iPhoneでは、ボタンを押した直後にカメラを要求しないと拒否されることがあるため、
  // 読み取りライブラリの読み込みより先にカメラを起動する
  const camPromise = navigator.mediaDevices?.getUserMedia
    ? navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false })
    : Promise.reject(Object.assign(new Error('このブラウザはカメラに対応していません'), { name: 'NotSupportedError' }));
  try {
    scanStream = await camPromise;
    const v = $('#video'); v.srcObject = scanStream; await v.play();
    const decode = await makeDecoder();
    $('#scanMsg').textContent = '「978」から始まるバーコード（上の段）を枠に合わせてください';
    scanning = true;
    const cv = document.createElement('canvas'); const ctx = cv.getContext('2d', { willReadFrequently: true });
    const counts = {};
    while (scanning) {
      if (v.videoWidth) {
        // 枠の部分（中央の横長エリア）だけを切り出して解析
        const sw = v.videoWidth * 0.8, sh = v.videoHeight * 0.35;
        cv.width = Math.min(1000, sw); cv.height = cv.width * sh / sw;
        ctx.drawImage(v, (v.videoWidth - sw) / 2, (v.videoHeight - sh) / 2, sw, sh, 0, 0, cv.width, cv.height);
        const codes = await decode(cv);
        const i13 = pickIsbn(codes);
        if (i13) {
          counts[i13] = (counts[i13] || 0) + 1;
          if (counts[i13] >= 2 || 'BarcodeDetector' in window) { // 誤読防止に2回一致を確認
            if (navigator.vibrate) navigator.vibrate(60);
            stopScan(); handleIsbn(i13); return;
          }
        } else if (codes.some(c => /^19[12]/.test(c))) {
          $('#scanMsg').textContent = 'それは下の段（価格）のバーコードです。上の段を読ませてください';
        }
      }
      await new Promise(r => setTimeout(r, 120));
    }
  } catch (err) {
    camPromise.then(s => s.getTracks().forEach(t => t.stop())).catch(() => {});
    stopScan();
    showCamHelp(err);
  }
}
function showCamHelp(err) {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let html;
  if (err.name === 'NotAllowedError' || err.name === 'SecurityError') {
    html = ios
      ? `<p>カメラの使用が許可されていません。次を確認してください。</p>
        <ol>
          <li>iPhoneの<b>「設定」アプリ → アプリ → Safari → カメラ</b> を「<b>確認</b>」か「<b>許可</b>」にする</li>
          <li>Safariで開いている場合：アドレスバーの「<b>ぁあ</b>」（または <b>⋯</b>）→ <b>Webサイトの設定 → カメラ</b> を「許可」にする</li>
          <li>「設定」→ <b>スクリーンタイム → コンテンツとプライバシーの制限</b> でカメラが制限されていないか確認する</li>
          <li>設定を変えたら、このアプリを<b>完全に閉じて</b>（下から上にスワイプして消す）開き直す</li>
        </ol>`
      : `<p>カメラの使用が許可されていません。ブラウザのアドレスバー左のアイコン → サイトの設定 → カメラ を「許可」にして、ページを再読み込みしてください。</p>`;
  } else if (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') {
    html = '<p>カメラが見つかりませんでした。</p>';
  } else if (err.name === 'NotReadableError') {
    html = '<p>カメラがほかのアプリで使われています。カメラを使っているアプリを閉じてから、もう一度お試しください。</p>';
  } else {
    html = `<p>カメラを起動できませんでした。</p><p class="hint">${esc(err.name || '')} ${esc(err.message || '')}</p>`;
  }
  $('#camHelpBody').innerHTML = html + '<p>カメラが使えなくても、下のボタンから<b>写真を撮ってバーコードを読む</b>ことができます。</p>';
  openDlg('#dlgCamHelp');
}
$('#btnCamPhoto').onclick = () => { closeDlg('#dlgCamHelp'); $('#photoInput').click(); };
function stopScan() {
  scanning = false;
  if (scanStream) scanStream.getTracks().forEach(t => t.stop());
  scanStream = null; $('#video').srcObject = null;
  closeDlg('#dlgScan');
}
$('#btnScanClose').onclick = stopScan;
$('#dlgScan').addEventListener('cancel', stopScan);

async function scanPhoto(file) {
  toast('画像を解析中…', 10000);
  try {
    const decode = await makeDecoder();
    const url = URL.createObjectURL(file);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const cv = document.createElement('canvas'); const ctx = cv.getContext('2d', { willReadFrequently: true });
    let found = null;
    const band = document.createElement('canvas'); const bctx = band.getContext('2d', { willReadFrequently: true });
    // 縮尺・回転を変え、さらに画像を横長の帯に分けて順に試す（バーコードが写真の端にあっても読めるように）
    outer:
    for (const size of [1400, 900]) {
      for (const rot of [0, 90]) {
        const sc = Math.min(1, size / Math.max(img.width, img.height));
        const w = img.width * sc, h = img.height * sc;
        cv.width = rot ? h : w; cv.height = rot ? w : h;
        ctx.save(); if (rot) { ctx.translate(h, 0); ctx.rotate(Math.PI / 2); }
        ctx.drawImage(img, 0, 0, w, h); ctx.restore();
        if ((found = pickIsbn(await decode(cv)))) break outer;
        const bh = cv.height / 3;
        for (let y = 0; y + bh <= cv.height + 1; y += bh / 2) {
          band.width = cv.width; band.height = bh;
          bctx.drawImage(cv, 0, y, cv.width, bh, 0, 0, cv.width, bh);
          if ((found = pickIsbn(await decode(band)))) break outer;
        }
      }
    }
    URL.revokeObjectURL(url);
    $('#toast').hidden = true;
    if (found) handleIsbn(found);
    else toast('バーコードが見つかりませんでした。明るい所で、バーコードを大きく写してください。', 4500);
  } catch (e) { toast('画像を読み込めませんでした'); }
}

/* ================= input dialogs ================= */
let inputMode = 'isbn';
function openInput(mode) {
  inputMode = mode;
  closeDlg('#dlgAdd');
  $('#inputTitle').textContent = mode === 'isbn' ? 'ISBNを入力' : 'タイトル・著者名で探す';
  const inp = $('#inputVal');
  inp.value = ''; inp.placeholder = mode === 'isbn' ? '例）978-4-10-101001-4' : '例）百年の孤独 ガルシア';
  inp.inputMode = mode === 'isbn' ? 'numeric' : 'text';
  $('#candidates').innerHTML = mode === 'title' ? '<p class="hint">国立国会図書館とGoogleブックスから候補を探します。見つからなければ「手動で登録」をお使いください。</p>' : '';
  openDlg('#dlgInput');
  setTimeout(() => inp.focus(), 50);
}
let candList = [];
$('#inputForm').onsubmit = async e => {
  e.preventDefault();
  const v = $('#inputVal').value.trim();
  if (!v) return;
  if (inputMode === 'isbn') {
    const i13 = toIsbn13(v);
    if (!i13) return toast('ISBNの形式が正しくありません（10桁または13桁）');
    return handleIsbn(i13);
  }
  const box = $('#candidates');
  box.innerHTML = '<p class="loading">検索中…</p>';
  const { items, failed } = await searchByTitle(v);
  candList = items;
  if (!items.length) {
    box.innerHTML = `<p class="hint">${failed ? '通信できませんでした。' : '見つかりませんでした。'}</p><button class="plain" data-manual style="width:100%">「${esc(v)}」を手動で登録</button>`;
    return;
  }
  box.innerHTML = items.map((b, i) => `<button class="cand" data-i="${i}">${coverHtml({ ...b, id: String(i) })}
    <div><div class="ct">${esc(b.title)}</div><div class="cs">${esc([b.author, ...(b.translators || []).map(t => t + ' 訳'), b.publisher, b.year].filter(Boolean).join(' / '))}</div></div></button>`).join('')
    + `<button class="plain" data-manual style="width:100%">候補にない → 手動で登録</button>`;
};
$('#candidates').addEventListener('click', async e => {
  const c = e.target.closest('[data-i]');
  if (c) {
    const b = candList[+c.dataset.i];
    if (b.isbn) return handleIsbn(b.isbn);
    closeDlg('#dlgInput');
    if (b.cover && !(await imageOk(b.cover, 3000))) b.cover = '';
    const dup = findDuplicate(b);
    openEditor(b, { notice: dup ? `⚠️ 同じタイトルの本が本棚にあります。<br><button type="button" class="plain small-btn" data-show="${esc(dup.id)}">その本を見る</button>` : '', warn: !!dup });
    return;
  }
  if (e.target.closest('[data-manual]')) {
    const v = $('#inputVal').value.trim();
    closeDlg('#dlgInput');
    openEditor({ title: toIsbn13(v) ? '' : v, isbn: toIsbn13(v) || '' }, { mode: 'manual' });
  }
});

/* ================= events ================= */
$('#fab').onclick = () => openDlg('#dlgAdd');
$('#dlgAdd').addEventListener('click', e => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;
  if (act === 'close') closeDlg('#dlgAdd');
  if (act === 'scan') startScan();
  if (act === 'photo') $('#photoInput').click();
  if (act === 'isbn') openInput('isbn');
  if (act === 'title') openInput('title');
  if (act === 'manual') { closeDlg('#dlgAdd'); openEditor({ genre: '' }, { mode: 'manual', notice: '✍️ ISBNのない本（ZINE・同人誌など）は、わかる項目だけ入力すればOKです。表紙も撮影できます。' }); }
});
$('#photoInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) { closeDlg('#dlgAdd'); scanPhoto(f); } };

$('#shelfArea').addEventListener('click', e => {
  const s = e.target.closest('.spine');
  if (s) showDetail(s.dataset.id);
});
$('#chips').addEventListener('click', e => {
  const c = e.target.closest('[data-genre]');
  if (!c) return;
  state.genre = c.dataset.genre; renderAll();
});
$('#perRow').value = state.perRow;
$('#perRow').onchange = e => { state.perRow = e.target.value; localSet('perRow', state.perRow); renderShelf(); };
let resizeT; window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(renderShelf, 200); });
$('#sort').value = state.sort;
$('#sort').onchange = e => { state.sort = e.target.value; localSet('sort', state.sort); renderShelf(); };

const q = $('#q');
q.addEventListener('input', () => { state.q = q.value.trim(); renderShelf(); renderSuggest(); });
q.addEventListener('focus', renderSuggest);
q.addEventListener('keydown', e => { if (e.key === 'Enter') { $('#suggest').hidden = true; q.blur(); } });
document.addEventListener('pointerdown', e => { if (!e.target.closest('.search-wrap')) $('#suggest').hidden = true; });
$('#suggest').addEventListener('click', e => {
  const btn = e.target.closest('button'); if (!btn) return;
  $('#suggest').hidden = true;
  if (btn.dataset.id) return showDetail(btn.dataset.id);
  if (btn.dataset.genre) { state.genre = btn.dataset.genre; state.q = ''; q.value = ''; }
  if (btn.dataset.q) { state.q = btn.dataset.q; q.value = btn.dataset.q; }
  renderAll();
});

/* ---------- settings / backup ---------- */
$('#btnMenu').onclick = () => openMenu(false);
async function openMenu(focusKeys) {
  $('#keyKakao').value = keys.kakao;
  $('#keyGoogle').value = keys.google;
  $('#keyResult').textContent = '';
  $('#syncRepo').value = sync.repo; $('#syncToken').value = sync.token; $('#syncResult').textContent = '';
  showLastSync();
  openDlg('#dlgMenu');
  if (focusKeys) { $('#keySection').open = true; setTimeout(() => $('#keySection').scrollIntoView({ block: 'start' }), 50); }
  let info = `登録数：${books.length}冊`;
  try {
    if (navigator.storage?.persisted) info += (await navigator.storage.persisted()) ? '／データ保護：有効' : '／データ保護：未設定（ホーム画面に追加すると消えにくくなります）';
  } catch { /* ignore */ }
  $('#storageInfo').textContent = info;
}
$('#btnCoverBatch').onclick = async () => {
  const targets = books.filter(b => !b.cover && !b.coverData && toIsbn13(b.isbn));
  const out = $('#coverBatchResult'), btn = $('#btnCoverBatch');
  if (!targets.length) { out.textContent = '表紙がなくてISBNのある本はありません'; return; }
  btn.disabled = true;
  let ok = 0;
  for (const [i, b] of targets.entries()) {
    out.textContent = `探しています… ${i + 1} / ${targets.length}（見つかった：${ok}冊）`;
    try {
      const url = await refetchCover(toIsbn13(b.isbn));
      if (url) { b.cover = url; b.updatedAt = Date.now(); await DB.put(b); cacheCover(url); ok++; }
    } catch { /* 次の本へ */ }
  }
  btn.disabled = false;
  out.textContent = `完了：${targets.length}冊中 ${ok}冊の表紙が見つかりました` + (ok < targets.length ? '。残りは「編集」→「表紙を撮影」で撮れます' : '');
  renderAll();
};
$('#btnRegenre').onclick = async () => {
  const targets = books.filter(b => !GENRES.includes(b.genre || ''));
  const out = $('#regenreResult'), btn = $('#btnRegenre');
  if (!targets.length) { out.textContent = 'すべての本が新しいジャンルになっています'; return; }
  if (!confirm(`ジャンルが未設定か古い分類の本 ${targets.length}冊 を、新しいジャンルで自動判定します。\n（判定できなかった本は「未設定」になります）`)) return;
  btn.disabled = true;
  let ok = 0;
  for (const [i, b] of targets.entries()) {
    out.textContent = `判定中… ${i + 1} / ${targets.length}`;
    let g = '';
    const i13 = toIsbn13(b.isbn);
    if (i13) { try { g = (await lookupIsbn(i13)).book?.genre || ''; } catch { /* skip */ } }
    if (!g && /zine|リトルプレス/i.test(b.genre || '')) g = 'ZINE';
    if (!g && /漫画|マンガ|コミック/.test(b.genre || '')) g = 'マンガ';
    if (!g && /写真/.test(b.genre || '')) g = '写真集';
    if (g) ok++;
    b.genre = g; b.updatedAt = Date.now(); await DB.put(b);
  }
  btn.disabled = false;
  out.textContent = `完了：${targets.length}冊中 ${ok}冊を自動で分類しました。残りは「編集」から選んでください`;
  renderAll();
};
$('#btnDiag').onclick = async () => {
  const out = $('#diagResult'), btn = $('#btnDiag');
  btn.disabled = true; out.textContent = '確認中…';
  const tests = [
    ['openBD', () => fromOpenBD('9784003275115')], ['国会図書館', () => fromNDL('9784003275115')],
    ['Google', () => fromGoogle('9784003275115')], ['Kakao', () => (keys.kakao ? fromKakao('9788936434120') : Promise.resolve('nokey'))],
    ['OpenLibrary', () => fromOpenLibrary('9780141439518')],
  ];
  const res = await Promise.allSettled(tests.map(([, f]) => f()));
  out.textContent = tests.map(([n], i) => {
    const r = res[i];
    if (r.status === 'rejected') return `❌ ${n}（${r.reason?.message || 'エラー'}）`;
    if (r.value === 'nokey') return `− ${n}（キー未設定）`;
    if (!r.value) return `⚠️ ${n}（結果なし）`;
    const v = r.value;
    return `✅ ${n}：${v.author || '-'}／訳:${(v.translators || []).join('、') || '-'}`;
  }).join('\n');
  btn.disabled = false;
};
$('#btnKeySave').onclick = async () => {
  localSet('kakaoKey', $('#keyKakao').value.trim());
  localSet('googleKey', $('#keyGoogle').value.trim());
  const out = $('#keyResult');
  out.textContent = '保存しました。接続を確認中…';
  const lines = [];
  if (keys.kakao) {
    try { lines.push((await fromKakao('9788936434120')) ? '✅ Kakao：OK' : '⚠️ Kakao：つながりましたが結果が空でした'); }
    catch (e) { lines.push(e.quota ? '❌ Kakao：キーが正しくないか、まだ有効になっていません' : '❌ Kakao：接続できませんでした'); }
  }
  if (keys.google) {
    try { lines.push((await fromGoogle('9788936434120')) ? '✅ Google：OK' : '⚠️ Google：つながりましたが結果が空でした'); }
    catch (e) { lines.push(e.quota ? '❌ Google：キーが正しくないか、Books APIが有効になっていません' : '❌ Google：接続できませんでした'); }
  }
  out.textContent = lines.length ? lines.join('　') : '保存しました（キーは未設定です）';
};
$('#btnExport').onclick = () => {
  const data = JSON.stringify({ app: 'bookshelf', version: 1, exportedAt: new Date().toISOString(), books }, null, 1);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  a.download = `bookshelf-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('バックアップを保存しました');
};
$('#importInput').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    const list = Array.isArray(j) ? j : j.books;
    if (!Array.isArray(list)) throw new Error();
    let n = 0;
    for (const b of list) {
      if (!b || typeof b.title !== 'string' || !b.title) continue;
      await DB.put(cleanBook(b)); n++;
    }
    books = await DB.all();
    renderAll(); closeDlg('#dlgMenu'); toast(`${n}冊を復元しました`);
  } catch { toast('バックアップファイルを読み込めませんでした'); }
};

function cleanBook(b) {
  return {
    id: String(b.id || uid()), title: String(b.title), author: String(b.author || ''),
    coauthors: Array.isArray(b.coauthors) ? b.coauthors.map(String) : [], translators: Array.isArray(b.translators) ? b.translators.map(String) : [],
    publisher: String(b.publisher || ''), year: String(b.year || ''), isbn: String(b.isbn || ''), genre: String(b.genre || ''), note: String(b.note || ''),
    cover: /^https:\/\//.test(b.cover || '') ? b.cover : '', coverData: /^data:image\//.test(b.coverData || '') ? b.coverData : '',
    createdAt: +b.createdAt || Date.now(), updatedAt: +b.updatedAt || Date.now(),
  };
}

/* ================= GitHubへの自動保存 ================= */
// 本の一覧(books.json)と撮影した表紙(covers/<id>.jpg)を、非公開リポジトリに保存する
const sync = {
  get repo() { return (localGet('syncRepo') || '').trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, ''); },
  get token() { return (localGet('syncToken') || '').trim(); },
  get on() { return !!(this.repo && this.token); },
  timer: null, running: false, again: false, paused: false,
};
function ghUrl(path) { return `https://api.github.com/repos/${sync.repo}/contents/${path}`; }
async function gh(path, opt = {}, accept = 'application/vnd.github+json') {
  const r = await fetch(ghUrl(path), {
    ...opt, cache: 'no-store',
    headers: { Authorization: `Bearer ${sync.token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', ...(opt.headers || {}) },
  });
  if (r.status === 404) return null;
  if (!r.ok) {
    const msg = r.status === 401 ? 'トークンが正しくありません' : r.status === 403 ? '書き込み権限がありません' : `GitHubエラー ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status });
  }
  return r;
}
function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str); let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function ghPut(path, b64, message) {
  const cur = await gh(path);
  const sha = cur ? (await cur.json()).sha : undefined;
  await gh(path, { method: 'PUT', body: JSON.stringify({ message, content: b64, ...(sha ? { sha } : {}) }) });
}
const photoKey = b => `${b.id}:${b.coverData.length}:${hash(b.coverData.slice(-300))}`;
function syncedPhotos() { try { return JSON.parse(localGet('syncedPhotos') || '{}'); } catch { return {}; } }

function scheduleSync(delay = 8000) {
  if (!sync.on || sync.paused) return;
  clearTimeout(sync.timer);
  sync.timer = setTimeout(runSync, delay);
  setSyncStatus('⏳ 保存待ち…');
}
async function runSync() {
  if (!sync.on) return;
  if (sync.running) { sync.again = true; return; }
  sync.running = true; sync.again = false;
  setSyncStatus('☁️ GitHubに保存中…');
  try {
    const done = syncedPhotos();
    for (const b of books.filter(x => x.coverData)) {
      const k = photoKey(b);
      if (done[b.id] === k) continue;
      await ghPut(`covers/${b.id}.jpg`, b.coverData.split(',')[1], `表紙: ${b.title}`);
      done[b.id] = k; localSet('syncedPhotos', JSON.stringify(done));
    }
    const data = { app: 'bookshelf', version: 2, savedAt: new Date().toISOString(),
      books: books.map(b => { const { coverData, ...rest } = b; return { ...rest, hasPhoto: !!coverData }; }) };
    await ghPut('books.json', utf8ToB64(JSON.stringify(data, null, 1)), `本棚を保存（${books.length}冊）`);
    localSet('lastSync', String(Date.now()));
    setSyncStatus(`✅ GitHubに保存済み（${new Date().toLocaleString('ja-JP')}・${books.length}冊）`);
  } catch (e) {
    setSyncStatus(`❌ 保存できませんでした：${e.message}。通信できる時に自動で再試行します`);
    clearTimeout(sync.timer); sync.timer = setTimeout(runSync, 60000);
  } finally {
    sync.running = false;
    if (sync.again) scheduleSync(2000);
  }
}
function setSyncStatus(t) { const el = $('#syncStatus'); if (el) el.textContent = t; }
function showLastSync() {
  if (!sync.on) return setSyncStatus('未設定です');
  const t = +localGet('lastSync');
  setSyncStatus(t ? `✅ 最後に保存：${new Date(t).toLocaleString('ja-JP')}` : 'まだ保存されていません');
}
async function restoreFromGitHub() {
  const out = $('#syncResult');
  out.textContent = 'GitHubから読み込み中…';
  const r = await gh('books.json', {}, 'application/vnd.github.raw+json');
  if (!r) { out.textContent = 'GitHubにまだデータがありません'; return; }
  const j = JSON.parse(await r.text());
  const list = (j.books || []).filter(b => b && b.title);
  const local = new Map(books.map(b => [b.id, b]));
  const done = syncedPhotos();
  sync.paused = true;
  let n = 0;
  try {
    for (const [i, raw] of list.entries()) {
      const mine = local.get(raw.id);
      if (mine && (mine.updatedAt || 0) > (raw.updatedAt || 0)) continue; // 端末の方が新しければそのまま
      const b = cleanBook(raw);
      if (raw.hasPhoto) {
        if (mine?.coverData) b.coverData = mine.coverData;
        else {
          out.textContent = `表紙写真を読み込み中… ${i + 1} / ${list.length}`;
          const p = await gh(`covers/${raw.id}.jpg`, {}, 'application/vnd.github.raw+json').catch(() => null);
          if (p) b.coverData = 'data:image/jpeg;base64,' + await blobToB64(await p.blob());
        }
        if (b.coverData) done[b.id] = photoKey(b);
      }
      await DB.put(b); n++;
    }
  } finally { sync.paused = false; }
  localSet('syncedPhotos', JSON.stringify(done));
  books = await DB.all(); renderAll();
  out.textContent = `${n}冊を復元しました`;
}
function blobToB64(blob) {
  return new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.onerror = rej; fr.readAsDataURL(blob); });
}
$('#btnSyncSave').onclick = async () => {
  localSet('syncRepo', $('#syncRepo').value.trim());
  localSet('syncToken', $('#syncToken').value.trim());
  const out = $('#syncResult');
  if (!sync.on) { out.textContent = 'リポジトリ名とトークンを入力してください'; return; }
  out.textContent = '接続を確認中…';
  try {
    const r = await fetch(`https://api.github.com/repos/${sync.repo}`, { cache: 'no-store', headers: { Authorization: `Bearer ${sync.token}`, Accept: 'application/vnd.github+json' } });
    if (r.status === 401) throw new Error('トークンが正しくありません');
    if (r.status === 404) throw new Error('リポジトリが見つかりません（名前か、トークンの対象リポジトリを確認）');
    if (!r.ok) throw new Error(`GitHubエラー ${r.status}`);
    const info = await r.json();
    if (!info.private) out.textContent = '⚠️ このリポジトリは公開(Public)です。蔵書が誰でも見られる状態になるので、Privateにしてください。';
    else if (info.permissions && !info.permissions.push) throw new Error('書き込み権限がありません（トークンの Contents を Read and write に）');
    else {
      out.textContent = '✅ 接続できました。今の本棚を保存します…';
      const remote = await gh('books.json');
      if (remote && !books.length) out.textContent = '✅ 接続できました。GitHubに保存済みのデータがあります。「GitHubから復元」を押してください。';
      else { await runSync(); out.textContent = '✅ 接続できました。これから自動で保存されます。'; }
    }
  } catch (e) { out.textContent = `❌ ${e.message}`; }
};
$('#btnSyncNow').onclick = () => { if (!sync.on) return toast('先にGitHubの設定をしてください'); runSync(); };
$('#btnSyncRestore').onclick = async () => {
  if (!sync.on) return toast('先にGitHubの設定をしてください');
  if (!confirm('GitHubに保存されているデータを、この端末に読み込みます。\n（この端末の方が新しく編集した本はそのまま残します）')) return;
  try { await restoreFromGitHub(); } catch (e) { $('#syncResult').textContent = `❌ ${e.message}`; }
};
// アプリを閉じる・切り替える時に、保存待ちがあればすぐ送る
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && sync.timer && !sync.running) { clearTimeout(sync.timer); runSync(); }
});

/* ================= boot ================= */
(async function init() {
  try { books = await DB.all(); } catch { toast('データを読み込めませんでした（プライベートブラウズでは保存できません）', 6000); }
  renderAll();
  try { navigator.storage?.persist?.(); } catch { /* ignore */ }
  if (sync.on && !books.length) {
    try {
      if (await gh('books.json') && confirm('この端末の本棚が空です。GitHubに保存されているデータから復元しますか？')) {
        openMenu(false); await restoreFromGitHub();
      }
    } catch { /* オフラインなど */ }
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
