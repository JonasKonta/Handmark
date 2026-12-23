// Handmark: shared constants, URL handling and data validation.
// Loaded by the service worker, the content script and the extension pages.
// Everything that comes from storage, an import file or a message passes
// through the sanitize* functions before it is used.
(() => {
  'use strict';
  if (globalThis.HM) return;

  const COLORS = Object.freeze([
    Object.freeze({ hex: '#FFC702', name: 'Yellow' }),
    Object.freeze({ hex: '#F6F0E2', name: 'Cream' }),
    Object.freeze({ hex: '#141312', name: 'Black' }),
    Object.freeze({ hex: '#FA4101', name: 'Orange' }),
  ]);
  const SIZES = Object.freeze({ 1: 4, 2: 7, 3: 12 });
  const TOOLS = Object.freeze(['brush', 'pen', 'hl', 'arrow', 'box', 'text', 'laser', 'eraser', 'through']);
  const STROKE_TOOLS = Object.freeze(['pen', 'brush', 'hl', 'arrow']);
  const SHAPES = Object.freeze(['square', 'round', 'oval']);
  const LAYOUTS = Object.freeze(['side', 'popup', 'floating']);
  const FADE_TIMES = Object.freeze([3000, 5000, 8000]);
  const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
  const KEY_PREFIX = 'p:';

  const DEFAULTS = Object.freeze({
    tool: 'brush', shape: 'square', color: '#FFC702', custom: '#2F6BFF', size: 2, stab: 1,
    fade: false, fadeMs: 5000, layout: 'side', keepDefault: true,
    follow: true, playCountdown: true, playTogether: false, playSpeed: 2, playHide: 3,
  });

  const LIMITS = Object.freeze({
    strokesPerPage: 5000,
    pointsPerStroke: 20000,
    textLen: 500,
    titleLen: 300,
    urlLen: 2048,
    pages: 10000,
    importBytes: 50 * 1024 * 1024,
    coord: 1e6,
    anchorDepth: 64,
  });

  // Query parameters that only track where a click came from. Removing them
  // means the same article opened from a social media post or a bookmark finds the same drawings.
  const TRACKING = /^(utm_[a-z_]+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|ref_src|si|trk|trackingId)$/i;

  function normalizeUrl(href) {
    let u;
    try { u = new URL(String(href)); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return null;
    for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
    // Keep hash routes (#/page, #!page) used by single-page apps; drop plain anchors.
    if (!(u.hash.startsWith('#/') || u.hash.startsWith('#!'))) u.hash = '';
    u.username = '';
    u.password = '';
    const s = u.toString();
    return s.length > LIMITS.urlLen ? null : s;
  }

  function isOpenableUrl(href) {
    try { const u = new URL(String(href)); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
  }

  const pageKey = (url) => KEY_PREFIX + url;

  const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= LIMITS.coord;
  const isColor = (v) => typeof v === 'string' && COLOR_RE.test(v);

  function sanitizeSettings(s) {
    const o = { ...DEFAULTS };
    if (!s || typeof s !== 'object') return o;
    if (TOOLS.includes(s.tool)) o.tool = s.tool;
    if (SHAPES.includes(s.shape)) o.shape = s.shape;
    if (isColor(s.color)) o.color = s.color.toUpperCase();
    if (isColor(s.custom)) o.custom = s.custom.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(SIZES, s.size)) o.size = Number(s.size);
    if ([0, 1, 2].includes(s.stab)) o.stab = s.stab;
    o.fade = s.fade === true;
    if (FADE_TIMES.includes(s.fadeMs)) o.fadeMs = s.fadeMs;
    if (LAYOUTS.includes(s.layout)) o.layout = s.layout;
    o.keepDefault = s.keepDefault !== false;
    o.follow = s.follow !== false;
    o.playCountdown = s.playCountdown !== false;
    o.playTogether = s.playTogether === true;
    if ([1, 2, 3].includes(s.playSpeed)) o.playSpeed = s.playSpeed;
    if (typeof s.playHide === 'number' && s.playHide >= 0 && s.playHide <= 600) o.playHide = Math.round(s.playHide * 10) / 10;
    return o;
  }

  // Stored stroke shapes:
  //   line:  { t: 'pen'|'brush'|'hl'|'arrow', c: '#RRGGBB', w: number, p: [x, y, ms, x, y, ms, ...] }
  //   text:  { t: 'text', c, x, y, fs, v }
  //   box:   { t: 'box', c, w, sh: 'square'|'round'|'oval', x, y, bw, bh, seed }
  //          x, y is the top-left corner, bw × bh the size; seed fixes the hand-drawn wobble.
  // Coordinates are document pixels; ms is time since the stroke started.
  // Any of them can also have `a` (and arrows `b`, for the tip): what the mark is attached to. See anchor.js.
  // An invalid anchor is dropped and the mark is kept.
  function sanitizeStroke(s) {
    const o = sanitizeMark(s);
    if (!o) return null;
    const a = sanitizeAnchor(s.a), b = o.t === 'arrow' ? sanitizeAnchor(s.b) : null;
    if (a) o.a = a;
    if (b) o.b = b;
    return o;
  }
  const ANCHOR_KINDS = ['fit', 'line', 'move', 'scale', 'side'];
  const isCount = (v) => Number.isInteger(v) && v >= 0 && v <= LIMITS.coord;
  function sanitizeRef(r) {
    if (!r || typeof r !== 'object' || !Array.isArray(r.p) || r.p.length > LIMITS.anchorDepth || !r.p.every(isCount)) return null;
    if (typeof r.g !== 'string' || !/^[a-z][a-z0-9._:-]{0,39}$/i.test(r.g) || typeof r.h !== 'string' || !/^[a-z0-9]{0,8}$/.test(r.h)) return null;
    const o = { p: r.p.slice(), g: r.g, h: r.h };
    if (isCount(r.o) && isCount(r.n) && r.n > 0) { o.o = r.o; o.n = r.n; }
    return o;
  }
  function sanitizeAnchor(a) {
    if (!a || typeof a !== 'object' || !ANCHOR_KINDS.includes(a.k)) return null;
    const s = sanitizeRef(a.s), e = a.e === undefined ? undefined : sanitizeRef(a.e);
    if (!s || e === null || !Array.isArray(a.r) || a.r.length !== 4 || !a.r.every(isNum) || a.r[2] <= 0 || a.r[3] <= 0) return null;
    const o = { k: a.k, s, r: a.r.slice() };
    if (e) o.e = e;
    if (Array.isArray(a.q) && a.q.length === 2 && a.q.every(isNum)) o.q = a.q.slice();
    return o;
  }
  function sanitizeMark(s) {
    if (!s || typeof s !== 'object') return null;
    if (s.t === 'text') {
      if (typeof s.v !== 'string') return null;
      const v = s.v.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, LIMITS.textLen);
      if (!v || !isColor(s.c) || !isNum(s.x) || !isNum(s.y) || !isNum(s.fs) || s.fs < 6 || s.fs > 200) return null;
      return { t: 'text', c: s.c.toUpperCase(), x: s.x, y: s.y, fs: s.fs, v };
    }
    if (s.t === 'box') {
      if (!SHAPES.includes(s.sh) || !isColor(s.c) || !isNum(s.w) || s.w < 1 || s.w > 60) return null;
      if (!isNum(s.x) || !isNum(s.y) || !isNum(s.bw) || !isNum(s.bh) || s.bw < 0 || s.bh < 0 || s.bw + s.bh < 2) return null;
      if (!Number.isInteger(s.seed) || s.seed < 0 || s.seed > 0x7fffffff) return null;
      return { t: 'box', c: s.c.toUpperCase(), w: s.w, sh: s.sh, x: s.x, y: s.y, bw: s.bw, bh: s.bh, seed: s.seed };
    }
    if (!STROKE_TOOLS.includes(s.t) || !isColor(s.c) || !isNum(s.w) || s.w < 1 || s.w > 60) return null;
    if (!Array.isArray(s.p) || s.p.length < 6 || s.p.length % 3 !== 0 || s.p.length > LIMITS.pointsPerStroke * 3) return null;
    for (const v of s.p) if (!isNum(v)) return null;
    return { t: s.t, c: s.c.toUpperCase(), w: s.w, p: s.p.slice() };
  }

  function sanitizePage(r) {
    if (!r || typeof r !== 'object') return null;
    const url = typeof r.url === 'string' ? normalizeUrl(r.url) : null;
    if (!url) return null;
    const strokes = Array.isArray(r.strokes)
      ? r.strokes.slice(0, LIMITS.strokesPerPage).map(sanitizeStroke).filter(Boolean)
      : [];
    const updated = typeof r.updated === 'number' && Number.isFinite(r.updated) && r.updated > 0 ? Math.floor(r.updated) : 0;
    const title = typeof r.title === 'string' ? r.title.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, LIMITS.titleLen) : '';
    const vw = isNum(r.vw) && r.vw > 0 ? Math.round(r.vw) : 0;
    return { url, title, updated, vw, keep: r.keep !== false, strokes };
  }

  // Short non-reversible tag for a storage key, so change notices sent to every tab
  // never contain the addresses of other pages.
  function hashKey(k) {
    let h = 0x811c9dc5;
    for (let i = 0; i < k.length; i++) { h ^= k.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(36);
  }

  // JSON with object keys sorted, so two copies of the same record always compare equal
  // (chrome.storage may return keys in a different order than they were written).
  function stableJson(v) {
    if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
    if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
    return JSON.stringify(v === undefined ? null : v);
  }

  globalThis.HM = Object.freeze({
    COLORS, SIZES, TOOLS, STROKE_TOOLS, SHAPES, LAYOUTS, FADE_TIMES, COLOR_RE, KEY_PREFIX, DEFAULTS, LIMITS,
    normalizeUrl, isOpenableUrl, pageKey, hashKey, stableJson, isColor, sanitizeSettings, sanitizeStroke, sanitizePage,
  });
})();
