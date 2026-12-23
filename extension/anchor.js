// Handmark: keeps marks attached to what they were drawn on when the page layout changes.
//
// When a mark is finished, capture() finds the words or image under it and returns an "anchor":
//   { k, s, e?, r: [left, top, width, height], q?: [x, y] }
//   k  how the mark follows:  fit   (box or circle: re-fits the words it encloses)
//                             line  (underline or highlight: follows the words along it)
//                             move  (shifts with the nearest word)
//                             scale (drawn on an image or video: scales with it)
//                             side  (drawn next to a block of text: keeps its distance to that block)
//   s, e  first and last thing the mark covers: { p: child indexes from <body>, g: tag, h: fingerprint, o?, n?: characters }
//   r  where that content was, and q the mark's reference point, both in page pixels when the mark was drawn
// Page text is only looked at here, in the page. Only positions and a short one-way fingerprint are saved, never the text.
(() => {
  'use strict';
  if (globalThis.HandmarkAnchor) return;
  const HM = globalThis.HM;
  const MEDIA = 'img,video,canvas,svg,iframe,object,embed';
  const SOLID = MEDIA + ',button,input,select,textarea';
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'TITLE']);
  const MAX_NODES = 20000;

  function create(getHost) {
    const live = new WeakMap(); // reference → element, so a re-lookup is only needed after a reload or re-render

    // ---- references ----
    function fingerprint(el) {
      const t = el.matches(MEDIA) ? (el.getAttribute('src') || '') : (el.textContent || '').replace(/\s+/g, ' ').trim();
      return t ? HM.hashKey(t.length + ':' + t.slice(0, 2000)) : '';
    }
    function refTo(el, o, n) {
      const p = [];
      for (let x = el; x !== document.body; x = x.parentElement) {
        if (!x || !x.parentElement || p.length >= HM.LIMITS.anchorDepth) return null;
        p.unshift(Array.prototype.indexOf.call(x.parentElement.children, x));
      }
      const ref = { p, g: el.localName.slice(0, 40), h: fingerprint(el) };
      if (n) { ref.o = o; ref.n = n; }
      live.set(ref, el);
      return ref;
    }
    // Same place in the page with the same fingerprint; otherwise the same fingerprint elsewhere (something was
    // inserted above it). If neither matches the content has changed, and the mark stays where it was drawn.
    function resolve(ref, seen) {
      const known = live.get(ref);
      if (known && known.isConnected) return known;
      let el = document.body;
      for (const i of ref.p) el = el && el.children[i];
      if (!el || el.localName !== ref.g || fingerprint(el) !== ref.h) {
        el = null;
        if (ref.h) {
          let byPrint = seen.get(ref.g);
          if (!byPrint) {
            byPrint = new Map(); seen.set(ref.g, byPrint);
            const all = document.getElementsByTagName(ref.g);
            for (let i = 0; i < all.length && i < 4000; i++) { const h = fingerprint(all[i]); if (h && !byPrint.has(h)) byPrint.set(h, all[i]); }
          }
          el = byPrint.get(ref.h) || null;
        }
      }
      if (el) live.set(ref, el);
      return el;
    }
    function textNodes(root) {
      return document.createTreeWalker(root, NodeFilter.SHOW_TEXT, (n) => (n.parentElement && !SKIP.has(n.parentElement.tagName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT));
    }
    function edge(el, ref, end) { // [node, offset] of a word's start or end
      let at = ref.o + (end ? ref.n : 0);
      const w = textNodes(el);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (at < n.data.length || (end && at === n.data.length)) return [n, at];
        at -= n.data.length;
      }
      return null;
    }

    // ---- measuring ----
    const union = (rects) => {
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const q of rects) { l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); }
      return { left: l, top: t, right: r, bottom: b, width: r - l, height: b - t };
    };
    // Where the anchored content is now, in page pixels. undefined: not found. null: found, but not shown.
    function measure(a, seen = new Map()) {
      const s = resolve(a.s, seen), e = a.e ? resolve(a.e, seen) : s;
      if (!s || !e) return undefined;
      let box;
      if (!a.e && !a.s.n) box = s.getBoundingClientRect();
      else {
        const range = document.createRange(), last = a.e || a.s;
        if (a.s.n) { const q = edge(s, a.s, false); if (!q) return undefined; range.setStart(q[0], q[1]); } else range.setStartBefore(s);
        if (last.n) { const q = edge(e, last, true); if (!q) return undefined; range.setEnd(q[0], q[1]); } else range.setEndAfter(e);
        const rects = [...range.getClientRects()].filter((q) => q.width > 0 && q.height > 0);
        if (!rects.length) return null;
        if (a.k === 'line') { // only the first line, if the words no longer fit on one
          const f = rects[0], mid = f.top + f.height / 2;
          box = union(rects.filter((q) => q.top < mid && q.bottom > mid));
        } else box = union(rects);
      }
      if (!(box.width > 0 && box.height > 0)) return null;
      return [box.left + window.scrollX, box.top + window.scrollY, box.width, box.height];
    }

    // ---- finding what a mark is on ----
    function scan() {
      const out = [], range = document.createRange();
      if (!document.body) return out;
      const w = textNodes(document.body);
      for (let n = w.nextNode(); n && out.length < MAX_NODES; n = w.nextNode()) {
        if (!/\S/.test(n.data)) continue;
        range.selectNodeContents(n);
        const r = range.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) out.push({ n, r });
      }
      return out;
    }
    const inside = (x, y, r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    const touches = (a, b) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
    function gap(a, b) { return [Math.max(0, b.left - a.right, a.left - b.right), Math.max(0, b.top - a.bottom, a.top - b.bottom)]; }

    // Really visible at this point, not hidden or behind something, and not on a bar that stays put while scrolling.
    function usable(el, x, y) {
      if (el.checkVisibility && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
      for (let p = el; p && p !== document.body; p = p.parentElement) { const pos = getComputedStyle(p).position; if (pos === 'fixed' || pos === 'sticky') return false; }
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return true;
      const top = document.elementsFromPoint(x, y).find((q) => q !== getHost());
      return !top || top === el || el.contains(top) || top.contains(el);
    }
    function wordsIn(entry, test) {
      const out = [], range = document.createRange(), re = /\S+/g;
      let m;
      while ((m = re.exec(entry.n.data)) && m.index < 20000) {
        range.setStart(entry.n, m.index); range.setEnd(entry.n, m.index + m[0].length);
        const r = range.getClientRects()[0];
        if (r && test(r)) out.push({ n: entry.n, i: m.index, len: m[0].length, r });
      }
      return out;
    }
    const mid = (r) => [(r.left + r.right) / 2, (r.top + r.bottom) / 2];
    function wordRef(w) {
      const el = w.n.parentElement; let o = w.i;
      const walk = textNodes(el);
      for (let n = walk.nextNode(); n && n !== w.n; n = walk.nextNode()) o += n.data.length;
      return refTo(el, o, w.len);
    }
    function finish(k, s, e, q) {
      if (!s || (e === null)) return null;
      const a = { k, s }; if (e) a.e = e;
      const r = measure(a); if (!r) return null;
      a.r = r; if (q) a.q = [q[0] + window.scrollX, q[1] + window.scrollY];
      return a;
    }

    function mediaAt(x, y) {
      let best = null;
      for (const el of document.querySelectorAll(MEDIA)) {
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8 || !inside(x, y, r) || (best && r.width * r.height >= best.a)) continue;
        if (usable(el, x, y)) best = { el, a: r.width * r.height };
      }
      return best && best.el;
    }
    // A mark, or the end of an arrow, that isn't around or along any words
    function near(M, index) {
      const [x, y] = mid(M);
      const media = mediaAt(x, y);
      if (media) return finish('scale', refTo(media), undefined, [x, y]);
      let word = null, wd = Infinity;
      for (const en of index) {
        if (!touches(en.r, M)) continue;
        for (const w of wordsIn(en, (r) => touches(r, M))) {
          const c = mid(w.r), d = Math.hypot(c[0] - x, c[1] - y);
          if (d < wd && usable(w.n.parentElement, c[0], c[1])) { word = w; wd = d; }
        }
      }
      if (word) return finish('move', wordRef(word), undefined, [x, y]);
      const ranked = index.map((en) => { const g = gap(en.r, M); return [Math.hypot(g[0], g[1] * 3), en]; }).sort((a, b) => a[0] - b[0]);
      for (const [, en] of ranked.slice(0, 12)) {
        let el = en.n.parentElement; const c = mid(en.r);
        if (!usable(el, c[0], c[1])) continue;
        while (el !== document.body && /^inline/.test(getComputedStyle(el).display)) el = el.parentElement;
        if (el === document.body) continue;
        const r = el.getBoundingClientRect();
        const qx = M.left > r.right - 8 ? M.left : M.right < r.left + 8 ? M.right : x;
        return finish('side', refTo(el), undefined, [qx, y]);
      }
      return null;
    }
    function around(M, index) {
      const got = [];
      for (const en of index) {
        if (!touches(en.r, M)) continue;
        const ws = wordsIn(en, (r) => inside(...mid(r), M));
        if (ws.length && usable(en.n.parentElement, ...mid(ws[0].r))) got.push({ node: en.n, first: () => wordRef(ws[0]), last: () => wordRef(ws[ws.length - 1]) });
      }
      for (const el of document.querySelectorAll(SOLID)) {
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4 || r.left < M.left - 6 || r.right > M.right + 6 || r.top < M.top - 6 || r.bottom > M.bottom + 6) continue;
        if (usable(el, ...mid(r))) got.push({ node: el, first: () => refTo(el), last: () => refTo(el) });
      }
      if (!got.length) return null;
      got.sort((a, b) => (a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      const a = finish('fit', got[0].first(), got[got.length - 1].last());
      // e.g. one column of a table: everything between the first and last word is far more than was circled
      return a && a.r[2] <= (M.right - M.left) * 1.6 + 40 && a.r[3] <= (M.bottom - M.top) * 1.6 + 40 ? a : null;
    }
    function along(M, index) {
      const y = (M.top + M.bottom) / 2, ws = [];
      const band = (r) => y >= r.top - 2 && y <= r.bottom + r.height * 0.5;
      for (const en of index) {
        if (en.r.right < M.left || en.r.left > M.right || en.r.top > y + 4 || en.r.bottom + 40 < y) continue;
        for (const w of wordsIn(en, (r) => band(r) && mid(r)[0] >= M.left - 4 && mid(r)[0] <= M.right + 4)) ws.push(w);
      }
      const off = (w) => Math.abs(y - (w.r.top + w.r.height * 0.75));
      let best = null;
      for (const w of ws) if (!best || off(w) < off(best)) best = w;
      if (!best || !usable(best.n.parentElement, ...mid(best.r))) return null;
      const line = ws.filter((w) => Math.abs(mid(w.r)[1] - mid(best.r)[1]) < best.r.height / 2);
      return finish('line', wordRef(line[0]), wordRef(line[line.length - 1]));
    }

    // ink: the mark's extent in page pixels [left, top, right, bottom]. how: 'fit' | 'line' | 'move'
    function capture(ink, how, index = scan()) {
      const M = { left: ink[0] - scrollX, top: ink[1] - scrollY, right: ink[2] - scrollX, bottom: ink[3] - scrollY };
      try { return (how === 'fit' && around(M, index)) || (how === 'line' && along(M, index)) || near(M, index); } catch { return null; }
    }

    // ---- moving ----
    // How far the anchor's reference point (or a given point) has moved, from the old place r0 to the new one r1
    function shift(a, r1, pt) {
      const r0 = a.r, [x, y] = pt || a.q || [r0[0], r0[1]];
      const sy = r1[3] / r0[3];
      if (a.k === 'scale') return [r1[0] + (x - r0[0]) * r1[2] / r0[2] - x, r1[1] + (y - r0[1]) * sy - y];
      if (a.k === 'side') {
        const right0 = r0[0] + r0[2], bottom0 = r0[1] + r0[3];
        const dx = x > right0 - 8 ? r1[0] + r1[2] - right0 : r1[0] - r0[0];
        const dy = y < r0[1] ? r1[1] - r0[1] : y > bottom0 ? r1[1] + r1[3] - bottom0 : r1[1] + (y - r0[1]) * sy - y;
        return [dx, dy];
      }
      return [r1[0] - r0[0], r1[1] - r0[1]];
    }
    // Returns a function that moves any point of a 'fit', 'line' or 'scale' mark. Edges keep their distance to the content.
    function mapper(a, r1, ink, wide) {
      const r0 = a.r;
      if (a.k === 'scale') { const kx = r1[2] / r0[2], ky = r1[3] / r0[3]; return (x, y) => [r1[0] + (x - r0[0]) * kx, r1[1] + (y - r0[1]) * ky]; }
      const axis = (lo, hi, i) => {
        let d0 = r1[i] - r0[i], d1 = d0 + r1[i + 2] - r0[i + 2];
        const size = hi - lo;
        if (i === 0 && a.k === 'fit' && (Math.abs(d0) > 0.5 || Math.abs(d1) > 0.5)) { // tighten rather than run off the page
          d0 = Math.max(d0, Math.min(4, r1[0] - 6) - lo);
          d1 = Math.min(d1, Math.max(wide, r1[0] + r1[2] + 6) - hi);
        }
        if (size < 1 || (a.k === 'line' && i === 1)) return (v) => v + d0;
        const k = Math.max(Math.min(12, size), size + d1 - d0) / size;
        return (v) => lo + d0 + (v - lo) * k;
      };
      const fx = axis(ink[0], ink[2], 0), fy = axis(ink[1], ink[3], 1);
      return (x, y) => [fx(x), fy(y)];
    }
    return { scan, capture, measure, shift, mapper };
  }

  globalThis.HandmarkAnchor = Object.freeze({ create });
})();
