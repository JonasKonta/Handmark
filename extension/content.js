// Handmark: content script. Draws on the page, restores saved drawings and,
// in floating mode, shows the toolbar inside the page.
//
// Security notes (see SECURITY.md):
// - Everything lives in a closed shadow root, so page scripts cannot reach the canvas, the controls or note text.
// - Only real user input is accepted: every pointer and key handler checks event.isTrusted,
//   so a page cannot draw, erase, clear or take screenshots by sending fake events.
// - Messages are only accepted from this extension (sender.id), with a fixed list of types.
// - No innerHTML, no eval and no network requests. Stored data is validated on every load.
(() => {
  'use strict';
  if (globalThis.__handmarkContent) return;
  globalThis.__handmarkContent = true;
  const HM = globalThis.HM;
  const HC = globalThis.HandmarkControls;
  const HA = globalThis.HandmarkAnchor;
  if (!HM || !HC || !HA) return;

  const STAB = [1, 0.45, 0.2];
  // extra smoothing for arrows (Off / Low / High): moving-average radius in points, and number of passes
  const ARROW_SMOOTH = [[3, 1], [6, 2], [10, 3]];
  const HOLD_MS = 500;
  const FONT = '"Handmark Caveat", "Segoe Print", "Bradley Hand", cursive';
  const INCOGNITO = !!(chrome.extension && chrome.extension.inIncognitoContext);

  const st = {
    settings: { ...HM.DEFAULTS },
    active: false,      // a Handmark session is running on this tab (icon / shortcut / pop-up)
    drawing: false,     // pointer input goes to the canvas
    url: null, key: null, keep: true, vwSaved: 0,
    strokes: [], undo: [], redo: [],
    lastWritten: null,
    capturing: false,
    widthNoticeDismissed: false,
  };

  let ui = null;
  let cur = null, last = null, holdTimer = 0, laserPts = [], textEl = null, raf = 0, saveTimer = 0;
  let fontState = 'none'; // none | loading | ready | failed
  let ready = null;

  const anchors = HA.create(() => ui && ui.host);
  let layoutDirty = false; // the page may have re-wrapped: re-place the marks before the next frame
  let play = null;         // playback in progress
  let quietTimer = 0;      // after playback the page stays clean for a moment, so a screen recording can be ended

  const dpr = () => Math.min(3, window.devicePixelRatio || 1);
  const now = () => performance.now();

  // ---------- UI (closed shadow root) ----------
  const CSS = `
:host{all:initial}
.ink{position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;touch-action:none}
.ink.on{pointer-events:auto;cursor:crosshair}
.ink.on.playing{cursor:default}
.bar{position:fixed;left:20px;top:16px;display:flex;align-items:center;gap:2px;padding:6px;background:rgba(27,26,24,.96);border:1px solid #3c3a35;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.35);pointer-events:auto;user-select:none;max-width:calc(100vw - 24px)}
.bar[hidden],.notice[hidden],.toast[hidden]{display:none}
.bar[data-collapsed="true"] .hmc{display:none}
.grip{width:30px;height:30px;border-radius:7px;background:#FFC702;border:0;cursor:grab;display:grid;place-items:center;flex:none;padding:0}
.grip svg{width:18px;height:18px;stroke:#141312;fill:none;stroke-width:2.2;stroke-linecap:round}
.grip:focus-visible{outline:2px solid #FFC702;outline-offset:2px}
.mover{flex:none;align-self:stretch;width:18px;min-height:30px;margin:-6px 0;border-radius:9px 0 0 9px;background:#2b2926;cursor:grab;touch-action:none;display:grid;place-items:center;border-right:1px solid #3c3a35}
.mover.end{border-radius:0 9px 9px 0;border-right:0;border-left:1px solid #3c3a35}
.mover:first-child{margin-left:-6px;margin-right:4px}
.mover.end{margin-right:-6px;margin-left:4px}
.mover::before{content:"";width:8px;height:20px;background-image:radial-gradient(circle,#b5afa3 1.5px,transparent 1.9px);background-size:4px 5px;background-repeat:repeat}
.mover:hover{background:#363430}
.mover:hover::before{background-image:radial-gradient(circle,#f3eee4 1.2px,transparent 1.5px)}
.bar.dragging,.bar.dragging .mover,.bar.dragging .grip{cursor:grabbing}
.toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#1d1c1a;color:#f3eee4;border:1px solid #3c3a35;border-radius:10px;padding:8px 16px;font:500 13px system-ui,sans-serif;max-width:min(560px,90vw);pointer-events:none}
.notice{position:fixed;right:16px;bottom:16px;width:min(320px,calc(100vw - 32px));background:#1d1c1a;color:#f3eee4;border:1px solid #3c3a35;border-radius:10px;padding:12px 14px;font:13px/1.45 system-ui,sans-serif;pointer-events:auto;display:grid;gap:10px;box-shadow:0 10px 30px rgba(0,0,0,.35)}
.notice .acts{display:flex;gap:8px;justify-content:flex-end}
.notice button{font:600 12.5px system-ui,sans-serif;border-radius:7px;padding:6px 10px;cursor:pointer;border:1px solid #3c3a35;background:transparent;color:#f3eee4}
.notice button.primary{background:#FFC702;color:#141312;border-color:#FFC702}
.textin{position:fixed;pointer-events:auto;font-family:${FONT};font-weight:700;background:rgba(255,255,255,.04);border:1px dashed rgba(127,127,127,.7);outline:none;padding:0 4px;min-width:80px;line-height:1.1}
`;

  function ensureUI() {
    if (retired) return null;
    if (ui) { if (!ui.host.isConnected) (document.documentElement || document.body).appendChild(ui.host); return ui; }
    const host = document.createElement('div');
    const hs = host.style;
    hs.setProperty('all', 'initial', 'important');
    hs.setProperty('position', 'fixed', 'important');
    hs.setProperty('inset', '0', 'important');
    hs.setProperty('pointer-events', 'none', 'important');
    hs.setProperty('z-index', '2147483647', 'important');
    hs.setProperty('display', 'block', 'important');
    const root = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS + HC.CSS);
    root.adoptedStyleSheets = [sheet];

    const canvas = document.createElement('canvas');
    canvas.className = 'ink';
    const ctx = canvas.getContext('2d');

    const bar = document.createElement('div');
    bar.className = 'bar'; bar.hidden = true; bar.dataset.collapsed = 'false';
    const grip = document.createElement('button');
    grip.className = 'grip'; grip.type = 'button'; grip.title = 'Drag to move · click or F to turn drawing on/off';
    grip.setAttribute('aria-label', 'Move toolbar or turn drawing on and off');
    const gsvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); gsvg.setAttribute('viewBox', '0 0 24 24');
    const gp = document.createElementNS('http://www.w3.org/2000/svg', 'path'); gp.setAttribute('d', 'M6 13c3-6 9-7 12-3s-3 8-7 6');
    gsvg.appendChild(gp); grip.appendChild(gsvg);
    const controls = HC.build(document, {
      layout: 'bar',
      onSetting: (p) => setSettings(p),
      onAction: (n) => runAction(n),
      onOpenSettings: () => chrome.runtime.sendMessage({ type: 'hm:open-options' }).catch(() => {}),
    });
    const moverL = document.createElement('div');
    const moverR = document.createElement('div');
    for (const m of [moverL, moverR]) { m.className = 'mover'; m.title = 'Drag to move the toolbar'; m.setAttribute('aria-hidden', 'true'); }
    moverR.classList.add('end');
    bar.append(moverL, grip, controls.el, moverR);

    const toast = document.createElement('div'); toast.className = 'toast'; toast.hidden = true; toast.setAttribute('role', 'status');
    const notice = document.createElement('div'); notice.className = 'notice'; notice.hidden = true;

    root.append(canvas, bar, notice, toast);
    (document.documentElement || document.body).appendChild(host);
    ui = { host, root, canvas, ctx, bar, grip, controls, toast, notice };
    pageSize.observe(document.documentElement); if (document.body) pageSize.observe(document.body);

    // drag the floating bar: by either side handle, or by the grip (where a click without moving toggles drawing)
    function makeDraggable(el, onClick) {
      let drag = null;
      el.addEventListener('pointerdown', (e) => {
        if (!e.isTrusted || e.button !== 0) return;
        const r = bar.getBoundingClientRect();
        drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, x0: e.clientX, y0: e.clientY, moved: false };
        el.setPointerCapture(e.pointerId);
        e.preventDefault();
      });
      el.addEventListener('pointermove', (e) => {
        if (!drag || !e.isTrusted) return;
        if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 3) return;
        drag.moved = true; bar.classList.add('dragging');
        const x = Math.max(4, Math.min(innerWidth - bar.offsetWidth - 4, e.clientX - drag.dx));
        const y = Math.max(4, Math.min(innerHeight - bar.offsetHeight - 4, e.clientY - drag.dy));
        bar.style.left = x + 'px'; bar.style.top = y + 'px';
      });
      const end = (e) => {
        if (e.isTrusted && drag && !drag.moved && onClick && e.type === 'pointerup') onClick();
        drag = null; bar.classList.remove('dragging');
      };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
    }
    makeDraggable(grip, toggleDrawing);
    makeDraggable(moverL);
    makeDraggable(moverR);
    grip.addEventListener('keydown', (e) => { if (e.isTrusted && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleDrawing(); } });

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    window.addEventListener('resize', () => { layoutDirty = true; sizeCanvas(); }, { passive: true });
    window.addEventListener('scroll', schedule, { passive: true });
    sizeCanvas();
    controls.update(st.settings);
    return ui;
  }

  // Late images, fonts and opened sections also move content, not only window resizes
  const pageSize = new ResizeObserver(() => { layoutDirty = true; schedule(); });

  function sizeCanvas() {
    if (!ui) return;
    const d = dpr();
    ui.canvas.width = Math.max(1, Math.round(innerWidth * d));
    ui.canvas.height = Math.max(1, Math.round(innerHeight * d));
    schedule();
  }

  // When the extension is updated or reloaded, pages keep running the old copy of this script, but it can no longer
  // reach the extension: tool changes don't arrive and nothing can be saved. So the old copy removes itself,
  // instead of carrying on drawing with whatever tool was picked before.
  let retired = false;
  function orphaned() {
    if (retired) return true;
    let ok = false;
    try { ok = !!chrome.runtime.id; } catch {}
    if (!ok) retire();
    return !ok;
  }
  function retire() {
    retired = true;
    clearTimeout(holdTimer); clearTimeout(saveTimer); saveTimer = 0;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    clearInterval(urlTimer); clearTimeout(quietTimer); quietTimer = 0; pageSize.disconnect(); play = null;
    cur = null; textEl = null;
    const wasActive = st.active;
    st.active = false; st.drawing = false;
    if (!ui) return;
    const { host, toast: note } = ui;
    for (const el of [...ui.root.children]) if (el !== note) el.remove();
    ui = null;
    if (!wasActive) { host.remove(); return; }
    note.textContent = 'Handmark was updated. Click its icon to start it again on this page.';
    note.hidden = false;
    setTimeout(() => host.remove(), 6000);
  }

  let toastTimer = 0;
  function toast(msg) {
    if (!ui || st.capturing || play || quietTimer) return;
    ui.toast.textContent = msg; ui.toast.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { if (ui) ui.toast.hidden = true; }, 2400);
  }

  function refreshUI() {
    if (!ui) return;
    ui.canvas.classList.toggle('on', st.active && st.drawing && st.settings.tool !== 'through');
    ui.bar.hidden = !(st.active && st.settings.layout === 'floating') || st.capturing || (!!play && !countdown()) || !!quietTimer;
    ui.canvas.classList.toggle('playing', !!play);
    ui.controls.setPlaying(!!play, countdown());
    ui.bar.dataset.collapsed = String(!st.drawing && !play);
    ui.controls.update(st.settings);
    schedule();
  }

  // ---------- settings ----------
  async function loadSettings() {
    st.settings = HM.sanitizeSettings(await chrome.runtime.sendMessage({ type: 'hm:get-settings' }));
  }
  let pendingSettings = 0;
  function setSettings(partial) {
    const next = HM.sanitizeSettings({ ...st.settings, ...partial });
    if (partial.tool && partial.tool !== 'text') commitText();
    st.settings = next;
    if (!st.drawing && partial.tool && partial.tool !== 'through') st.drawing = true;
    refreshUI();
    // While our own changes are on their way, ignore settings echoed back by the service worker:
    // they can be older than what the user just pressed. The last reply is the final state.
    pendingSettings++;
    chrome.runtime.sendMessage({ type: 'hm:set-settings', settings: partial })
      .then((r) => { if (--pendingSettings === 0 && r) { st.settings = HM.sanitizeSettings(r); refreshUI(); } })
      .catch(() => { pendingSettings = Math.max(0, pendingSettings - 1); });
  }

  // ---------- page data ----------
  // s.base is the mark as it was drawn; s.x, s.p and so on are where it is now. Only the original is saved.
  const geometry = (s) => (s.t === 'text' ? { x: s.x, y: s.y } : s.t === 'box' ? { x: s.x, y: s.y, bw: s.bw, bh: s.bh } : { p: s.p });
  function unpack(s) {
    const o = { ...s, done: 0, fade: false, base: geometry(s) };
    o.bb = bbox(o);
    return o;
  }
  function pack(s) {
    const g = s.base, o = { t: s.t, c: s.c };
    if (s.t === 'text') Object.assign(o, { x: r1(g.x), y: r1(g.y), fs: s.fs, v: s.v });
    else if (s.t === 'box') Object.assign(o, { w: s.w, sh: s.sh, x: r1(g.x), y: r1(g.y), bw: r1(g.bw), bh: r1(g.bh), seed: s.seed });
    else Object.assign(o, { w: s.w, p: g.p.map(r1) });
    for (const k of ['a', 'b']) if (s[k]) { o[k] = { ...s[k], r: s[k].r.map(r1) }; if (s[k].q) o[k].q = s[k].q.map(r1); }
    return o;
  }
  const r1 = (v) => Math.round(v * 10) / 10;

  function bbox(s) {
    if (s.t === 'text') {
      const wid = textWidth(s);
      return [s.x - 4, s.y - s.fs * 1.1, s.x + wid + 4, s.y + s.fs * 0.5];
    }
    if (s.t === 'box') { const pad = s.w * 3 + 44; return [s.x - pad, s.y - pad, s.x + s.bw + pad, s.y + s.bh + pad]; }
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (let i = 0; i < s.p.length; i += 3) { const x = s.p[i], y = s.p[i + 1]; if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y; }
    const pad = s.w * 4 + 28;
    return [a - pad, b - pad, c + pad, d + pad];
  }
  function textWidth(s) {
    if (!ui) return s.v.length * s.fs * 0.45;
    const g = ui.ctx; g.save(); g.font = `700 ${s.fs}px ${FONT}`; const w = g.measureText(s.v).width; g.restore(); return w;
  }

  async function loadPage() {
    commitText(); stopPlay();
    const url = HM.normalizeUrl(location.href);
    st.url = url; st.key = url ? HM.pageKey(url) : null;
    st.strokes = []; st.undo = []; st.redo = []; st.keep = st.settings.keepDefault; st.vwSaved = 0;
    st.widthNoticeDismissed = false;
    if (st.key && !INCOGNITO) {
      // Storage is locked to the extension itself; the service worker hands back
      // only this page's record, and only to a page on the same website.
      const raw = await chrome.runtime.sendMessage({ type: 'hm:load-page', url }).catch(() => null);
      const rec = HM.sanitizePage(raw);
      st.lastWritten = raw ? HM.stableJson(raw) : null;
      if (rec && rec.url === url) {
        st.keep = rec.keep; st.vwSaved = rec.vw;
        st.strokes = rec.strokes.map(unpack);
      }
    }
    if (st.strokes.length) { ensureUI(); if (st.strokes.some((s) => s.t === 'text')) loadFont(); }
    if (ui) { for (const s of st.strokes) s.bb = bbox(s); }
    relayout(); checkWidth();
    schedule();
  }

  // ---------- following the page ----------
  // How far a mark reaches, without line width: [left, top, right, bottom]
  function inkOf(s, g = s.base) {
    if (s.t === 'text') return [g.x, g.y - s.fs * 0.75, g.x + textWidth(s), g.y + s.fs * 0.15];
    if (s.t === 'box') return [g.x, g.y, g.x + g.bw, g.y + g.bh];
    let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
    for (let i = 0; i < g.p.length; i += 3) { a = Math.min(a, g.p[i]); b = Math.min(b, g.p[i + 1]); c = Math.max(c, g.p[i]); d = Math.max(d, g.p[i + 1]); }
    return [a, b, c, d];
  }
  const ends = (p) => [[p[0], p[1]], [p[p.length - 3], p[p.length - 2]]];
  const dot = ([x, y]) => [x - 1, y - 1, x + 1, y + 1];
  const apart = (a, b) => Math.hypot(Math.max(0, b[0] - a[2], a[0] - b[2]), Math.max(0, b[1] - a[3], a[1] - b[3]));

  // Handwriting is many separate strokes, and a note often sits at the end of an arrow. Marks that belong together
  // share one anchor, so they move as one piece.
  function sharedAnchor(ink, reach, before) {
    for (let i = before - 1; i >= 0 && i >= before - 60; i--) {
      const o = st.strokes[i];
      if (o.fade || o.hid || o.loose || !o.a) continue;
      const near = o.t === 'arrow' ? apart(ink, dot(ends(o.p)[0])) < reach && reach > 30 : (o.a.k === 'move' || o.a.k === 'side') && apart(ink, inkOf(o, o)) < reach;
      if (!near) continue;
      const r = anchors.measure(o.a);
      if (!r) continue;
      const [dx, dy] = o.a.q ? anchors.shift(o.a, r) : [0, 0];
      return { ...o.a, r, ...(o.a.q ? { q: [o.a.q[0] + dx, o.a.q[1] + dy] } : {}) };
    }
    return null;
  }
  // Attach a mark, as it is on the page right now, to the content it is on
  function attach(s, index, before = st.strokes.length) {
    s.base = geometry(s); delete s.a; delete s.b; s.hid = s.loose = false;
    if (s.fade) return;
    const ink = inkOf(s), w = ink[2] - ink[0], h = ink[3] - ink[1];
    let a = null, b = null;
    if (s.t === 'arrow') {
      const [tail, tip] = ends(s.p);
      a = sharedAnchor(dot(tail), 60, before) || anchors.capture(dot(tail), 'move', index);
      // people stop just short of what they point at, so look a little ahead of the tip
      let k = s.p.length - 3; while (k > 0 && Math.hypot(tip[0] - s.p[k], tip[1] - s.p[k + 1]) < 24) k -= 3;
      const dx = tip[0] - s.p[k], dy = tip[1] - s.p[k + 1], L = Math.hypot(dx, dy) || 1;
      b = anchors.capture(dot([tip[0] + dx / L * 14, tip[1] + dy / L * 14]), 'move', index);
    } else if (s.t === 'text') a = sharedAnchor(ink, 60, before) || anchors.capture(ink, 'move', index);
    else if (s.t === 'box') a = anchors.capture(ink, 'fit', index);
    else {
      const [p0, p1] = ends(s.p), loop = w > 16 && h > 12 && Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < Math.max(w, h) * 0.35;
      const flat = w > 30 && h < Math.max(8, w * 0.2);
      if (loop) a = anchors.capture(ink, 'fit', index);
      else if (flat) a = anchors.capture(ink, 'line', index);
      if (!a || (a.k !== 'fit' && a.k !== 'line' && a.k !== 'scale')) a = sharedAnchor(ink, 28, before) || a || anchors.capture(ink, 'move', index);
    }
    if (a) s.a = a;
    if (b) s.b = b;
  }
  // Marks saved by an earlier version have no anchor. If the window is as wide as when they were drawn, attach them now.
  function attachOld() {
    if (document.readyState !== 'complete' || !st.vwSaved || Math.abs(innerWidth - st.vwSaved) > 2) return;
    const old = st.strokes.filter((s) => !s.fade && !s.a && !s.b);
    if (!old.length) return;
    const index = anchors.scan(), until = now() + 400;
    st.strokes.forEach((s, i) => { if (old.includes(s) && now() < until) attach(s, index, i); });
    if (st.strokes.some((s) => s.a || s.b)) scheduleSave();
  }

  // Put every mark where its content is now. Always worked out from the original drawing, so nothing drifts.
  function relayout() {
    layoutDirty = false;
    if (retired) return;
    const seen = new Map(), cache = new Map(), follow = st.settings.follow;
    const keyOf = (a) => JSON.stringify([a.k, a.s.p, a.s.o, a.r, a.q]);
    const measure = (a) => { const k = keyOf(a) + JSON.stringify(a.e || 0); if (!cache.has(k)) cache.set(k, anchors.measure(a, seen)); return cache.get(k); };
    const wide = Math.max(innerWidth, document.documentElement.scrollWidth) - 4;
    const keep = (lo, hi) => (lo < 4 || hi - lo > wide - 4 ? 4 - lo : hi > wide ? wide - hi : 0); // stay inside the page
    const groups = new Map(), todo = [];
    for (const s of st.strokes) {
      if (s.fade) continue;
      const ra = s.a && follow ? measure(s.a) : undefined, rb = s.b && follow ? measure(s.b) : undefined;
      s.hid = s.t === 'arrow' ? ra === null && rb === null : ra === null; // its content is not shown right now
      s.loose = !ra && !rb && !s.hid;
      if (!s.hid) todo.push([s, ra, rb]);
      if (ra && s.t !== 'arrow' && (s.a.k === 'move' || s.a.k === 'side')) {
        const k = keyOf(s.a), ink = inkOf(s), g = groups.get(k);
        if (!g) groups.set(k, { d: anchors.shift(s.a, ra), l: ink[0], r: ink[2] });
        else { g.l = Math.min(g.l, ink[0]); g.r = Math.max(g.r, ink[2]); }
      }
    }
    for (const g of groups.values()) if (Math.abs(g.d[0]) > 0.5) g.d[0] += keep(g.l + g.d[0], g.r + g.d[0]);
    for (const [s, ra, rb] of todo) {
      const b = s.base; let at = null;
      if (s.t === 'arrow') {
        if (ra || rb) {
          const pts = ends(b.p), move = (a, r, pt) => {
            if (!a || !r) return null;
            const g = groups.get(keyOf(a)); if (g) return g.d;
            const d = anchors.shift(a, r, pt); if (Math.abs(d[0]) > 0.5) d[0] += keep(pt[0] + d[0], pt[0] + d[0]);
            return d;
          };
          const d0 = move(s.a, ra, pts[0]) || move(s.b, rb, pts[1]), d1 = move(s.b, rb, pts[1]) || d0;
          at = bend(b.p, d0, d1);
        }
      } else if (ra) {
        const g = groups.get(keyOf(s.a)), f = g ? (x, y) => [x + g.d[0], y + g.d[1]] : anchors.mapper(s.a, ra, inkOf(s), wide - (s.t === 'box' ? 24 : 0)); // room for overshooting corners
        if (s.t === 'text') { const [x, y] = f(b.x, b.y); at = { x, y }; }
        else if (s.t === 'box') { const [x, y] = f(b.x, b.y), q = f(b.x + b.bw, b.y + b.bh); at = { x, y, bw: q[0] - x, bh: q[1] - y }; }
        else { const p = b.p.slice(); for (let i = 0; i < p.length; i += 3) [p[i], p[i + 1]] = f(p[i], p[i + 1]); at = { p }; }
      }
      Object.assign(s, at || b);
      s.bb = bbox(s);
    }
  }
  // Move an arrow's two ends separately, spreading the difference along its length
  function bend(p, d0, d1) {
    const n = p.length / 3, len = [0];
    for (let i = 1; i < n; i++) len.push(len[i - 1] + Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 1] - p[i * 3 - 2]));
    const out = p.slice(), all = len[n - 1] || 1;
    for (let i = 0; i < n; i++) { const u = len[i] / all; out[i * 3] += d0[0] + (d1[0] - d0[0]) * u; out[i * 3 + 1] += d0[1] + (d1[1] - d0[1]) * u; }
    return { p: out };
  }

  function savedStrokes() { return st.strokes.filter((s) => !s.fade); }

  function scheduleSave() {
    if (INCOGNITO || !st.key) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 400);
  }
  // Saves run one after another, so a change notice never sees a half-finished save.
  let savePromise = Promise.resolve();
  function save() {
    clearTimeout(saveTimer); saveTimer = 0;
    savePromise = savePromise.then(doSave, doSave);
    return savePromise;
  }
  async function doSave() {
    if (orphaned()) return;
    if (INCOGNITO || !st.key) return;
    const strokes = savedStrokes().map(pack);
    try {
      if (st.keep && !strokes.length) {
        if (st.lastWritten !== null) { st.lastWritten = null; await chrome.runtime.sendMessage({ type: 'hm:save-page', url: st.url, record: null }); }
        return;
      }
      if (!st.vwSaved || !strokes.length) st.vwSaved = Math.round(innerWidth);
      const rec = {
        url: st.url, title: (document.title || '').slice(0, HM.LIMITS.titleLen), updated: Date.now(),
        vw: st.vwSaved, keep: st.keep, strokes: st.keep ? strokes : [],
      };
      const r = await chrome.runtime.sendMessage({ type: 'hm:save-page', url: st.url, record: rec });
      if (!r || !r.stored) throw new Error(r && r.error ? r.error : 'not saved');
      st.lastWritten = HM.stableJson(r.stored);
    } catch (e) {
      toast('Could not save drawings: ' + (e && e.message ? e.message : 'storage error'));
    }
  }

  // ---------- history ----------
  function pushHistory() { st.undo.push(st.strokes.slice()); if (st.undo.length > 200) st.undo.shift(); st.redo = []; }
  function undo() { if (!st.undo.length) return; st.redo.push(st.strokes.slice()); st.strokes = st.undo.pop(); changed(); }
  function redo() { if (!st.redo.length) return; st.undo.push(st.strokes.slice()); st.strokes = st.redo.pop(); changed(); }
  function clearPage() {
    if (!st.strokes.length) return;
    pushHistory(); st.strokes = []; changed(); toast('Page cleared · Ctrl+Z to undo');
  }
  function changed() { layoutDirty = true; schedule(); scheduleSave(); notifyPanel(); }
  function notifyPanel() { chrome.runtime.sendMessage({ type: 'hm:changed' }).catch(() => {}); }

  // ---------- input ----------
  function docPoint(e) { return { x: e.clientX + window.scrollX, y: e.clientY + window.scrollY, t: now() }; }

  function onDown(e) {
    if (orphaned()) return;
    if (!e.isTrusted || e.button !== 0 || !st.active || !st.drawing) return;
    e.preventDefault(); e.stopPropagation();
    const tool = st.settings.tool;
    const p = docPoint(e);
    if (play) return;
    if (tool === 'text') { placeText(e.clientX, e.clientY, p); return; }
    ui.canvas.setPointerCapture(e.pointerId);
    if (tool === 'laser') { cur = { laser: true }; laserPts.push({ x: e.clientX, y: e.clientY, t: p.t }); schedule(); return; }
    if (tool === 'eraser') { pushHistory(); cur = { erase: true, hit: false }; eraseAt(p); return; }
    if (tool === 'box') {
      cur = { t: 'box', c: st.settings.color, w: HM.SIZES[st.settings.size], sh: st.settings.shape, ax: p.x, ay: p.y, x: p.x, y: p.y, bw: 0, bh: 0, seed: (Math.random() * 0x7fffffff) >>> 0 };
      schedule(); return;
    }
    if (!HM.STROKE_TOOLS.includes(tool)) return;
    cur = { t: tool, c: st.settings.color, w: HM.SIZES[st.settings.size], p: [p.x, p.y, 0], t0: p.t, straight: false };
    last = p; armHold(); schedule();
  }
  function onMove(e) {
    if (retired) return;
    if (!e.isTrusted || !cur) return;
    if (cur.laser) { laserPts.push({ x: e.clientX, y: e.clientY, t: now() }); if (laserPts.length > 400) laserPts.shift(); schedule(); return; }
    const p = docPoint(e);
    if (cur.erase) { eraseAt(p); return; }
    if (cur.t === 'box') { boxFrom(cur, p, e); schedule(); return; }
    if (cur.straight) { if (Math.hypot(p.x - cur.end.x, p.y - cur.end.y) > 14) cur.straight = false; else return; }
    const k = STAB[st.settings.stab];
    const sp = { x: last.x + (p.x - last.x) * k, y: last.y + (p.y - last.y) * k, t: p.t };
    if (Math.hypot(sp.x - last.x, sp.y - last.y) < 0.8) return;
    if (cur.p.length >= HM.LIMITS.pointsPerStroke * 3) return;
    cur.p.push(sp.x, sp.y, sp.t - cur.t0);
    last = sp; armHold(); schedule();
  }
  function onUp(e) {
    if (e && !e.isTrusted) return;
    clearTimeout(holdTimer);
    if (!cur) return;
    if (cur.laser) { cur = null; return; }
    if (cur.erase) { const hit = cur.hit; cur = null; if (hit) changed(); else st.undo.pop(); return; }
    const s = cur; cur = null;
    if (s.t === 'box') { commitBox(s); return; }
    if (s.p.length === 3) s.p.push(s.p[0] + 0.5, s.p[1] + 0.5, 10);
    if (s.t === 'arrow' && !s.straight) s.p = smoothArrow(s.p, st.settings.stab);
    if (st.strokes.length >= HM.LIMITS.strokesPerPage) { toast('This page has reached the limit of ' + HM.LIMITS.strokesPerPage + ' marks'); schedule(); return; }
    const stroke = { t: s.t, c: s.c, w: s.w, p: s.p, done: now(), fade: st.settings.fade, fadeMs: st.settings.fadeMs };
    stroke.bb = bbox(stroke);
    attach(stroke); pushHistory(); st.strokes.push(stroke);
    schedule();
    if (!stroke.fade) { scheduleSave(); notifyPanel(); }
  }
  // Drag sets two corners. Shift makes a perfect square or circle, Alt draws out from the centre.
  function boxFrom(b, p, e) {
    let w = p.x - b.ax, h = p.y - b.ay;
    if (e.shiftKey) { const m = Math.max(Math.abs(w), Math.abs(h)); w = (w < 0 ? -1 : 1) * m; h = (h < 0 ? -1 : 1) * m; }
    let x = b.ax, y = b.ay;
    if (e.altKey) { x -= w; y -= h; w *= 2; h *= 2; }
    if (w < 0) { x += w; w = -w; }
    if (h < 0) { y += h; h = -h; }
    b.x = x; b.y = y; b.bw = w; b.bh = h;
  }
  function commitBox(b) {
    if (b.bw < 6 && b.bh < 6) { schedule(); return; } // a click, not a drag
    if (st.strokes.length >= HM.LIMITS.strokesPerPage) { toast('This page has reached the limit of ' + HM.LIMITS.strokesPerPage + ' marks'); schedule(); return; }
    const box = { t: 'box', c: b.c, w: b.w, sh: b.sh, x: b.x, y: b.y, bw: b.bw, bh: b.bh, seed: b.seed, done: now(), fade: st.settings.fade, fadeMs: st.settings.fadeMs };
    box.bb = bbox(box);
    attach(box); pushHistory(); st.strokes.push(box);
    schedule();
    if (!box.fade) { scheduleSave(); notifyPanel(); }
  }
  // Smooths an arrow's path into a clean curve. The first and last points stay exactly where they were drawn;
  // the averaging window shrinks towards the ends so the arrowhead keeps the drawn direction.
  function smoothArrow(p, stab) {
    const n = p.length / 3; if (n < 5) return p;
    const [r, passes] = ARROW_SMOOTH[stab] || ARROW_SMOOTH[1];
    let a = p.slice();
    for (let k = 0; k < passes; k++) {
      const b = a.slice();
      for (let i = 1; i < n - 1; i++) {
        const w = Math.min(r, i, n - 1 - i); let x = 0, y = 0;
        for (let j = i - w; j <= i + w; j++) { x += a[j * 3]; y += a[j * 3 + 1]; }
        b[i * 3] = x / (2 * w + 1); b[i * 3 + 1] = y / (2 * w + 1);
      }
      a = b;
    }
    return a;
  }
  function armHold() { clearTimeout(holdTimer); holdTimer = setTimeout(straighten, HOLD_MS); }
  function straighten() {
    if (!cur || !cur.p || cur.p.length < 18) return;
    const ax = cur.p[0], ay = cur.p[1], bx = cur.p[cur.p.length - 3], by = cur.p[cur.p.length - 2];
    const L = Math.hypot(bx - ax, by - ay); if (L < 30) return;
    // Each straightened line gets its own slight bow (either side, peak off-centre) and pace,
    // so repeated lines don't look stamped. The variation lives in the points, so it is saved as drawn.
    const n = Math.max(8, Math.round(L / 6)), p = [];
    const nx = -(by - ay) / L, ny = (bx - ax) / L;
    const bow = (Math.random() < 0.5 ? -1 : 1) * (0.35 + Math.random() * 0.65) * Math.min(10, 1 + L * 0.03);
    const skew = 0.55 + Math.random() * 0.9, dur = 140 + Math.random() * 260, ease = 0.05 + Math.random() * 0.6;
    for (let i = 0; i <= n; i++) {
      const u = i / n, b = Math.sin(Math.pow(u, skew) * Math.PI) * bow;
      const t = u - ease * Math.sin(u * Math.PI * 2) / (Math.PI * 2); // slower at the ends, faster in the middle
      p.push(ax + (bx - ax) * u + nx * b, ay + (by - ay) * u + ny * b, t * dur);
    }
    cur.p = p; cur.straight = true; cur.end = { x: bx, y: by }; schedule(); toast('Straightened');
  }
  function eraseAt(p) {
    const before = st.strokes.length;
    st.strokes = st.strokes.filter((s) => {
      if (s.hid) return true;
      const b = s.bb; if (p.x < b[0] || p.x > b[2] || p.y < b[1] || p.y > b[3]) return true;
      if (s.t === 'text') return false;
      const r = 12 + s.w;
      if (s.t === 'box') {
        const { tilt } = boxChar(s), cx = s.x + s.bw / 2, cy = s.y + s.bh / 2, c = Math.cos(-tilt), sn = Math.sin(-tilt);
        const q0 = { x: cx + (p.x - cx) * c - (p.y - cy) * sn, y: cy + (p.x - cx) * sn + (p.y - cy) * c };
        for (const q of boxOutline(s)) if (Math.hypot(q[0] - q0.x, q[1] - q0.y) < r) return false;
        return true;
      }
      for (let i = 0; i < s.p.length; i += 3) if (Math.hypot(s.p[i] - p.x, s.p[i + 1] - p.y) < r) return false;
      return true;
    });
    if (st.strokes.length !== before) { cur.hit = true; schedule(); }
  }

  // text notes
  function placeText(cx, cy, p) {
    commitText();
    loadFont();
    const fs = HM.SIZES[st.settings.size] * 4 + 12;
    const input = document.createElement('input');
    input.className = 'textin'; input.type = 'text'; input.maxLength = HM.LIMITS.textLen;
    input.setAttribute('aria-label', 'Note text');
    input.style.left = cx + 'px'; input.style.top = (cy - fs * 0.85) + 'px';
    input.style.fontSize = fs + 'px'; input.style.color = st.settings.color;
    textEl = { input, x: p.x, y: p.y, fs, c: st.settings.color, fade: st.settings.fade, fadeMs: st.settings.fadeMs };
    ui.root.appendChild(input);
    input.focus({ preventScroll: true });
    setTimeout(() => { if (textEl && textEl.input === input) input.focus({ preventScroll: true }); }, 0);
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (!e.isTrusted) return;
      if (e.key === 'Enter') commitText();
      if (e.key === 'Escape') { input.remove(); textEl = null; }
    });
    input.addEventListener('blur', () => setTimeout(() => { if (textEl && textEl.input === input) commitText(); }, 0));
  }
  function commitText() {
    if (!textEl) return;
    const t = textEl; textEl = null;
    const v = t.input.value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, HM.LIMITS.textLen);
    t.input.remove();
    if (!v) return;
    const s = { t: 'text', c: t.c, x: t.x, y: t.y, fs: t.fs, v, done: now(), fade: t.fade, fadeMs: t.fadeMs };
    s.bb = bbox(s);
    attach(s); pushHistory(); st.strokes.push(s); schedule();
    if (!s.fade) { scheduleSave(); notifyPanel(); }
  }

  // The note font is bundled with the extension and handed over by the service worker
  // as bytes, so no page CSP, network request or web-accessible resource is involved.
  async function loadFont() {
    if (fontState !== 'none') return;
    fontState = 'loading';
    try {
      const faces = await chrome.runtime.sendMessage({ type: 'hm:font' });
      if (!Array.isArray(faces)) throw new Error('no font');
      for (const f of faces) {
        const bin = atob(f.data); const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const face = new FontFace('Handmark Caveat', bytes.buffer, { weight: '700', unicodeRange: f.range });
        await face.load(); document.fonts.add(face);
      }
      fontState = 'ready';
      for (const s of st.strokes) s.bb = bbox(s);
      layoutDirty = true; schedule();
    } catch { fontState = 'failed'; }
  }

  // ---------- rendering ----------
  function schedule() { if (!raf && ui && !retired) raf = requestAnimationFrame(render); }

  function widths(s) {
    const p = s.p, n = p.length / 3, out = new Array(n); let v = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) { const d = Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 1] - p[i * 3 - 2]); const dt = Math.max(1, p[i * 3 + 2] - p[i * 3 - 1]); v = v * 0.7 + (d / dt) * 0.3; }
      let w = s.w * Math.max(0.65, 1 - v * 0.18);
      const e = Math.min(i, n - 1 - i); if (e < 3) w *= 0.72 + 0.28 * (e / 3);
      out[i] = w;
    }
    return out;
  }
  function pathLine(g, p) {
    const n = p.length / 3;
    g.beginPath(); g.moveTo(p[0], p[1]);
    for (let i = 1; i < n - 1; i++) g.quadraticCurveTo(p[i * 3], p[i * 3 + 1], (p[i * 3] + p[i * 3 + 3]) / 2, (p[i * 3 + 1] + p[i * 3 + 4]) / 2);
    g.lineTo(p[(n - 1) * 3], p[(n - 1) * 3 + 1]);
  }
  // ---- hand-drawn boxes ----
  // Seeded random numbers, so a box keeps the same wobble on every frame, reload and export.
  function rng(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  // Points along the outline with outward normals: [x, y, nx, ny]. At most ~1500 points, however big.
  function roundRectPts(x, y, w, h, r) {
    const pts = [], step = Math.max(6, (2 * (w + h)) / 1500);
    const seg = (ax, ay, bx, by, nx, ny) => { const m = Math.max(1, Math.round(Math.hypot(bx - ax, by - ay) / step)); for (let i = 0; i < m; i++) pts.push([ax + (bx - ax) * i / m, ay + (by - ay) * i / m, nx, ny]); };
    const arc = (cx, cy, a0) => { if (r <= 0) return; const m = Math.max(3, Math.round(r * 1.57 / step)); for (let i = 0; i < m; i++) { const a = a0 + (i / m) * Math.PI / 2; pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r, Math.cos(a), Math.sin(a)]); } };
    seg(x + r, y, x + w - r, y, 0, -1); arc(x + w - r, y + r, -Math.PI / 2);
    seg(x + w, y + r, x + w, y + h - r, 1, 0); arc(x + w - r, y + h - r, 0);
    seg(x + w - r, y + h, x + r, y + h, 0, 1); arc(x + r, y + h - r, Math.PI / 2);
    seg(x, y + h - r, x, y + r, -1, 0); arc(x + r, y + r, Math.PI);
    return pts;
  }
  function ellipsePts(cx, cy, rx, ry) {
    const per = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
    const n = Math.min(1500, Math.max(24, Math.round(per / 6))), pts = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2, c = Math.cos(a), sn = Math.sin(a), nx = c * ry, ny = sn * rx, m = Math.hypot(nx, ny) || 1;
      pts.push([cx + c * rx, cy + sn * ry, nx / m, ny / m]);
    }
    return pts;
  }
  // A stable seed for a line mark, from its first point. That point never moves (smoothing keeps it) and
  // is rounded the same way it is saved, so the mark looks the same while drawing, after saving and after reload.
  const seedOf = (p) => (Math.imul(Math.round(p[0] * 10), 73856093) ^ Math.imul(Math.round(p[1] * 10), 19349663)) >>> 0;
  const cornerR = (s) => Math.min(40, Math.min(s.bw, s.bh) * 0.22 + 2, s.bw / 2, s.bh / 2);
  function boxOutline(s) {
    if (s.sh === 'oval') return ellipsePts(s.x + s.bw / 2, s.y + s.bh / 2, s.bw / 2, s.bh / 2);
    return roundRectPts(s.x, s.y, s.bw, s.bh, s.sh === 'round' ? cornerR(s) : 0);
  }
  // One side of a square box: ends nudged and running past the corner, middle bowed a little.
  function roughLine(g, x1, y1, x2, y2, R, k, over, part = 1) {
    const len = Math.hypot(x2 - x1, y2 - y1) || 1, ux = (x2 - x1) / len, uy = (y2 - y1) / len;
    const j = (m) => (R() - 0.5) * 2 * m;
    const e = Math.min(6, len * 0.05) * k;
    const o1 = over * (0.2 + R() * 0.8), o2 = over * (0.2 + R() * 0.8);
    const sx = x1 - ux * o1 + j(e), sy = y1 - uy * o1 + j(e), ex = x2 + ux * o2 + j(e), ey = y2 + uy * o2 + j(e);
    const bow = j(Math.min(11, len * 0.03) * k), t = 0.35 + R() * 0.3;
    if (part <= 0) return;
    const f = Math.min(1, part), cx = sx + (ex - sx) * t - uy * bow, cy = sy + (ey - sy) * t + ux * bow, e2 = 1 - f;
    g.moveTo(sx, sy);
    g.quadraticCurveTo(sx + (cx - sx) * f, sy + (cy - sy) * f, e2 * e2 * sx + 2 * e2 * f * cx + f * f * ex, e2 * e2 * sy + 2 * e2 * f * cy + f * f * ey);
  }
  // A closed outline drawn in one go: a slow wobble, and a start that the end overlaps without quite meeting.
  function roughLoop(g, pts, R, k, amp, part = 1) {
    const n = pts.length;
    const ph1 = R() * 6.283, ph2 = R() * 6.283, f2 = 2 + Math.floor(R() * 2);
    const start = Math.floor(R() * n), extra = Math.max(1, Math.floor(n * (0.06 + R() * 0.08)));
    const out = [];
    for (let i = 0; i <= n + extra; i++) {
      const q = pts[(start + i) % n], u = i / n;
      const d = (Math.sin(u * 6.283 + ph1) * 0.6 + Math.sin(u * 6.283 * f2 + ph2) * 0.4) * amp * k;
      const drift = i > n ? (i - n) / extra * amp * 0.9 * k : 0;
      out.push(q[0] + q[2] * (d - drift), q[1] + q[3] * (d - drift));
    }
    const m = Math.max(2, Math.round(out.length / 2 * Math.min(1, part)));
    g.moveTo(out[0], out[1]);
    for (let i = 1; i < m - 1; i++) g.quadraticCurveTo(out[i * 2], out[i * 2 + 1], (out[i * 2] + out[i * 2 + 2]) / 2, (out[i * 2 + 1] + out[i * 2 + 3]) / 2);
    g.lineTo(out[(m - 1) * 2], out[(m - 1) * 2 + 1]);
  }
  // Each box has its own character: rougher or neater, longer or shorter corner overshoot, a slight tilt
  // (up to about 1.4°, and never more than 12 px at the corners).
  function boxChar(s) {
    const C = rng(s.seed ^ 0x5bd1e995);
    const rough = 0.6 + C() * 1.0, overK = 0.3 + C() * 1.7;
    const tilt = (C() - 0.5) * 2 * Math.min(0.025, 12 / (Math.hypot(s.bw, s.bh) / 2 || 1));
    return { rough, overK, tilt };
  }
  // part (0 to 1) draws only the beginning, for playback
  function drawBox(g, s, alpha, part = 1) {
    const { x, y, bw: w, bh: h } = s;
    if (w < 1 && h < 1) return;
    const lw = Math.max(1.6, s.w * 0.42);
    const { rough, overK, tilt } = boxChar(s);
    const k = Math.min(1, Math.max(0.35, Math.min(w, h) / 120)) * (0.8 + lw * 0.05) * rough;
    g.save(); g.strokeStyle = s.c; g.lineCap = 'round'; g.lineJoin = 'round';
    if (tilt) { const cx = x + w / 2, cy = y + h / 2; g.translate(cx, cy); g.rotate(tilt); g.translate(-cx, -cy); }
    // two passes with different wobble, like a pen going round twice
    for (let pass = 0; pass < 2; pass++) {
      const done = part >= 1 ? 1 : part * 2 - pass; // first one pass, then the other
      if (done <= 0) break;
      const R = rng(s.seed * 7 + pass * 101);
      g.lineWidth = pass ? lw * 0.85 : lw;
      g.globalAlpha = alpha * (pass ? 0.9 : 1);
      g.beginPath();
      if (s.sh === 'square') {
        const over = (Math.min(10, Math.min(w, h) * 0.08) + lw * 0.3) * overK;
        roughLine(g, x, y, x + w, y, R, k, over, done * 4);
        roughLine(g, x + w, y, x + w, y + h, R, k, over, done * 4 - 1);
        roughLine(g, x + w, y + h, x, y + h, R, k, over, done * 4 - 2);
        roughLine(g, x, y + h, x, y, R, k, over, done * 4 - 3);
      } else {
        roughLoop(g, boxOutline(s), R, k, s.sh === 'oval' ? 5.5 : 4.5, done);
      }
      g.stroke();
    }
    g.restore();
  }

  function drawStroke(g, s, alpha, head = 1) {
    if (s.t === 'box') { drawBox(g, s, alpha); return; }
    g.save(); g.globalAlpha = alpha;
    if (s.t === 'text') { g.fillStyle = s.c; g.font = `700 ${s.fs}px ${FONT}`; g.fillText(s.v, s.x, s.y); g.restore(); return; }
    const p = s.p, n = p.length / 3;
    if (s.t === 'hl') { g.globalCompositeOperation = 'multiply'; g.globalAlpha = alpha * 0.38; g.strokeStyle = s.c; g.lineWidth = s.w * 3.2; g.lineCap = 'butt'; g.lineJoin = 'round'; pathLine(g, p); g.stroke(); g.restore(); return; }
    if (s.t === 'pen') { g.strokeStyle = s.c; g.lineWidth = Math.max(2, s.w * 0.6); g.lineCap = 'round'; g.lineJoin = 'round'; pathLine(g, p); g.stroke(); g.restore(); return; }
    // marker brush and arrow: a filled outline whose width follows speed
    const ws = widths(s), L = [], R = [];
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
      let dx = p[b * 3] - p[a * 3], dy = p[b * 3 + 1] - p[a * 3 + 1]; const m = Math.hypot(dx, dy) || 1; dx /= m; dy /= m;
      const w = ws[i] / 2;
      L.push(p[i * 3] - dy * w, p[i * 3 + 1] + dx * w); R.push(p[i * 3] + dy * w, p[i * 3 + 1] - dx * w);
    }
    const poly = L; for (let i = R.length - 2; i >= 0; i -= 2) poly.push(R[i], R[i + 1]);
    g.fillStyle = s.c; g.beginPath(); g.moveTo(poly[0], poly[1]);
    for (let i = 2; i < poly.length - 2; i += 2) g.quadraticCurveTo(poly[i], poly[i + 1], (poly[i] + poly[i + 2]) / 2, (poly[i + 1] + poly[i + 3]) / 2);
    g.closePath(); g.fill();
    g.beginPath(); g.arc(p[0], p[1], ws[0] / 2, 0, Math.PI * 2); g.arc(p[(n - 1) * 3], p[(n - 1) * 3 + 1], ws[n - 1] / 2, 0, Math.PI * 2); g.fill();
    if (s.t === 'arrow' && n > 2) {
      const ex = p[(n - 1) * 3], ey = p[(n - 1) * 3 + 1]; let k = n - 1;
      while (k > 0 && Math.hypot(p[k * 3] - ex, p[k * 3 + 1] - ey) < s.w * 3 + 10) k--;
      const ang = Math.atan2(ey - p[k * 3 + 1], ex - p[k * 3]);
      // every arrow gets its own head: spread, barb lengths, a lopsided side and a slight bend in each barb
      const rnd = rng(seedOf(s.base && s.base.p || p)); // from where it was drawn, so the head keeps its shape when it moves
      const h = (s.w * 2.6 + 12) * (0.72 + rnd() * 0.6) * head;
      const a1 = 0.32 + rnd() * 0.4, a2 = 0.28 + rnd() * 0.38, l2 = 0.6 + rnd() * 0.5;
      const flip = rnd() < 0.5 ? 1 : -1, bend1 = (rnd() - 0.5) * 0.42, bend2 = (rnd() - 0.5) * 0.42;
      // about half the heads are drawn as two strokes that don't quite meet (or cross) at the tip
      const split = rnd() < 0.5, o1 = (rnd() - 0.35) * 0.16 * h, o2 = (rnd() - 0.5) * 0.12 * h;
      const tx = split ? ex + Math.cos(ang) * o1 - Math.sin(ang) * o2 : ex, ty = split ? ey + Math.sin(ang) * o1 + Math.cos(ang) * o2 : ey;
      const barb = (da, len, bend) => {
        const bx = ex + Math.cos(ang + Math.PI + da) * len, by = ey + Math.sin(ang + Math.PI + da) * len;
        const mx = (bx + ex) / 2 - (by - ey) * bend, my = (by + ey) / 2 + (bx - ex) * bend;
        return [bx, by, mx, my];
      };
      const [b1x, b1y, m1x, m1y] = barb(-a1 * flip, h, bend1), [b2x, b2y, m2x, m2y] = barb(a2 * flip, h * l2, bend2);
      g.strokeStyle = s.c; g.lineWidth = ws[n - 1] * 0.95; g.lineCap = 'round'; g.lineJoin = 'round'; g.beginPath();
      g.moveTo(b1x, b1y); g.quadraticCurveTo(m1x, m1y, ex, ey);
      if (split) g.moveTo(tx, ty);
      g.quadraticCurveTo(m2x, m2y, b2x, b2y); g.stroke();
    }
    g.restore();
  }

  // ---------- playback ----------
  // Hides the drawings, counts down on the toolbar's Play button, then draws them again in the order they were made.
  // The toolbar goes away LEAD_MS before the first stroke and returns settings.playHide seconds after the last, to keep it out of recordings.
  const PACE = { 1: 0.5, 2: 1, 3: 2 };
  const HEAD_MS = 180, GAP_MS = 260, COUNT_MS = 3000, LEAD_MS = 300, SCROLL_MS = 600;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  // How long a mark takes to draw, in ms at normal speed. at: when each point of a line is reached.
  function timing(s) {
    if (s.t === 'text') return { ms: clamp(s.v.length * 70, 300, 4000) };
    if (s.t === 'box') return { ms: clamp((s.bw + s.bh) * 1.6, 500, 1600) };
    const p = s.p, n = p.length / 3, at = [0];
    for (let i = 1; i < n; i++) at.push(at[i - 1] + clamp(p[i * 3 + 2] - p[i * 3 - 1], 0, 250)); // no long waits mid-line
    const k = Math.max(1, 150 / (at[n - 1] || 1));
    return { at: at.map((v) => v * k), ms: at[n - 1] * k + (s.t === 'arrow' ? HEAD_MS : 0) };
  }
  function drawPartial(g, item, t) {
    const { s, at, ms } = item;
    if (t >= ms) { drawStroke(g, s, 1); return; }
    if (t <= 0) return;
    if (s.t === 'box') { drawBox(g, s, 1, t / ms); return; }
    if (s.t === 'text') {
      g.save(); g.beginPath(); g.rect(s.x - s.fs, s.y - s.fs * 1.5, s.fs + (textWidth(s) + s.fs * 0.2) * t / ms, s.fs * 2.5); g.clip();
      drawStroke(g, s, 1); g.restore(); return;
    }
    const n = at.length, p = s.p;
    if (t >= at[n - 1]) { drawStroke(g, s, 1, (t - at[n - 1]) / HEAD_MS); return; }
    let i = 1; while (at[i] < t) i++;
    const f = (t - at[i - 1]) / (at[i] - at[i - 1] || 1), q = p.slice(0, i * 3);
    for (let k = 0; k < 3; k++) q.push(p[i * 3 - 3 + k] + (p[i * 3 + k] - p[i * 3 - 3 + k]) * f);
    drawStroke(g, { ...s, t: s.t === 'arrow' ? 'brush' : s.t, p: q }, 1);
  }

  // The number to show on the Play button, or 0 when there is none
  const countdown = () => (play && play.count && play.wait > LEAD_MS ? Math.ceil(play.wait / 1000) : 0);

  function startPlay() {
    clearTimeout(quietTimer); quietTimer = 0;
    commitText(); cur = null; clearTimeout(holdTimer);
    relayout();
    const items = st.strokes.filter((s) => !s.fade && !s.hid).map((s) => ({ s, ...timing(s) }));
    if (!items.length) { toast('Nothing to play yet. Draw something first.'); return; }
    ensureUI();
    ui.toast.hidden = true; ui.notice.hidden = true; laserPts = [];
    play = { items, i: 0, t: 0, last: now(), count: st.settings.playCountdown, wait: st.settings.playCountdown ? COUNT_MS : LEAD_MS, together: st.settings.playTogether, pace: PACE[st.settings.playSpeed], scroll: null, aimed: -1 };
    refreshUI(); notifyPanel();
  }
  function stopPlay(finished = false) {
    if (!play) return;
    play = null;
    clearTimeout(quietTimer);
    quietTimer = finished && st.settings.playHide ? setTimeout(() => { quietTimer = 0; refreshUI(); checkWidth(); }, st.settings.playHide * 1000) : 0;
    refreshUI(); checkWidth(); notifyPanel();
  }
  // Where to scroll so the next mark is comfortably in view, or null if it already is
  function aim(s) {
    const [x0, y0, x1, y1] = inkOf(s, s), m = 40, vw = innerWidth, vh = innerHeight;
    const axis = (lo, hi, from, size) => (lo >= from + Math.min(m, lo) && hi <= from + size - m ? from : hi - lo > size - m * 2 ? lo - m : (lo + hi - size) / 2);
    const max = document.documentElement;
    const x = clamp(x0 >= scrollX && x1 <= scrollX + vw ? scrollX : axis(x0, x1, scrollX, vw), 0, Math.max(0, max.scrollWidth - max.clientWidth));
    const y = clamp(axis(y0, y1, scrollY, vh), 0, Math.max(0, max.scrollHeight - max.clientHeight));
    return Math.hypot(x - scrollX, y - scrollY) < 2 ? null : { x0: scrollX, y0: scrollY, x, y, t: 0 };
  }
  // Advance by one frame. Its own clock, so a hidden tab pauses instead of skipping ahead.
  function stepPlay(t) {
    const pl = play, dt = Math.min(100, t - pl.last); pl.last = t;
    if (!pl.together && pl.i < pl.items.length && pl.aimed !== pl.i) { pl.aimed = pl.i; pl.scroll = aim(pl.items[pl.i].s); }
    if (pl.scroll) {
      const c = pl.scroll; c.t += dt;
      const u = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : Math.min(1, c.t / SCROLL_MS), e = u < 0.5 ? 2 * u * u : 1 - (2 - 2 * u) ** 2 / 2;
      window.scrollTo({ left: c.x0 + (c.x - c.x0) * e, top: c.y0 + (c.y - c.y0) * e, behavior: 'instant' });
      if (u >= 1) pl.scroll = null;
    }
    if (pl.wait > 0) {
      const before = countdown(); pl.wait -= dt;
      if (countdown() !== before) { refreshUI(); notifyPanel(); }
      return;
    }
    if (pl.scroll) return;
    pl.t += dt * pl.pace;
    if (pl.together) { if (pl.items.every((q) => pl.t >= q.ms)) stopPlay(true); return; }
    const end = pl.items[pl.i].ms;
    if (pl.i === pl.items.length - 1 ? pl.t >= end : pl.t >= end + GAP_MS) { pl.i++; pl.t = 0; if (pl.i === pl.items.length) stopPlay(true); }
  }

  function render() {
    raf = 0;
    if (!ui) return;
    if (layoutDirty && !cur) { relayout(); checkWidth(); }
    if (play) stepPlay(now());
    if (!ui.host.isConnected) (document.documentElement || document.body).appendChild(ui.host);
    const g = ui.ctx, d = dpr(), t = now();
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, ui.canvas.width, ui.canvas.height);
    const before = st.strokes.length;
    st.strokes = st.strokes.filter((s) => !(s.fade && t - s.done > s.fadeMs));
    if (st.strokes.length !== before) notifyPanel();
    const sx = window.scrollX, sy = window.scrollY, vx2 = sx + innerWidth, vy2 = sy + innerHeight;
    g.setTransform(d, 0, 0, d, -sx * d, -sy * d);
    let animate = false;
    if (play) {
      play.items.forEach((q, i) => { if (play.together || i <= play.i) drawPartial(g, q, play.wait > 0 ? 0 : play.together || i === play.i ? play.t : Infinity); });
      animate = true;
    } else for (const s of st.strokes) {
      if (s.hid) continue;
      const b = s.bb; if (b[2] < sx || b[0] > vx2 || b[3] < sy || b[1] > vy2) { if (s.fade) animate = true; continue; }
      let a = 1; if (s.fade) { a = Math.max(0, 1 - (t - s.done) / s.fadeMs); animate = true; }
      drawStroke(g, s, a);
    }
    if (cur && cur.t === 'box') { drawStroke(g, cur, 1); animate = true; }
    else if (cur && cur.p) { drawStroke(g, cur.t === 'arrow' && !cur.straight ? { ...cur, p: smoothArrow(cur.p, st.settings.stab) } : cur, 1); animate = true; }
    laserPts = laserPts.filter((q) => t - q.t < 700);
    if (laserPts.length) {
      g.setTransform(d, 0, 0, d, 0, 0);
      for (let i = 1; i < laserPts.length; i++) {
        const q = laserPts[i], o = laserPts[i - 1], a = 1 - (t - q.t) / 700;
        g.strokeStyle = `rgba(250,65,1,${a * 0.85})`; g.lineWidth = 6 * a + 1; g.lineCap = 'round';
        g.beginPath(); g.moveTo(o.x, o.y); g.lineTo(q.x, q.y); g.stroke();
      }
      const h = laserPts[laserPts.length - 1];
      g.fillStyle = 'rgba(250,65,1,.95)'; g.shadowColor = 'rgba(250,65,1,.9)'; g.shadowBlur = 16;
      g.beginPath(); g.arc(h.x, h.y, 6, 0, Math.PI * 2); g.fill(); g.shadowBlur = 0;
      animate = true;
    }
    if (animate) schedule();
  }

  // ---------- width notice ----------
  function widthMismatch() {
    return !!(st.vwSaved && savedStrokes().some((s) => s.loose) && Math.abs(innerWidth - st.vwSaved) / st.vwSaved > 0.08);
  }
  function checkWidth() {
    if (!ui) return;
    const n = ui.notice;
    if (!st.active || st.widthNoticeDismissed || !widthMismatch() || st.capturing || play || quietTimer) { n.hidden = true; return; }
    n.replaceChildren();
    const msg = document.createElement('div');
    msg.textContent = `These drawings were made in a ${st.vwSaved}px wide window. This one is ${Math.round(innerWidth)}px, so marks may not line up with the text.`;
    const acts = document.createElement('div'); acts.className = 'acts';
    const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.textContent = 'Show anyway';
    const match = document.createElement('button'); match.type = 'button'; match.className = 'primary'; match.textContent = 'Match width';
    dismiss.addEventListener('click', (e) => { if (!e.isTrusted) return; st.widthNoticeDismissed = true; n.hidden = true; });
    match.addEventListener('click', (e) => {
      if (!e.isTrusted) return;
      chrome.runtime.sendMessage({ type: 'hm:resize', width: Math.round(window.outerWidth + (st.vwSaved - innerWidth)) }).catch(() => {});
      st.widthNoticeDismissed = true; n.hidden = true;
    });
    acts.append(dismiss, match); n.append(msg, acts); n.hidden = false;
  }

  // ---------- session ----------
  async function activate() {
    await ready;
    ensureUI();
    st.active = true; st.drawing = true;
    attachOld();
    refreshUI(); checkWidth();
    toast(st.settings.layout === 'floating' ? 'Handmark on · F turns drawing on/off' : 'Handmark on · F turns drawing on/off · Esc to click the page');
  }
  function deactivate() {
    commitText(); cur = null; stopPlay();
    st.active = false; st.drawing = false;
    if (ui) ui.notice.hidden = true;
    refreshUI(); save();
  }
  function toggleDrawing() {
    if (!st.active) { activate(); return; }
    commitText();
    st.drawing = !st.drawing;
    if (st.drawing && st.settings.tool === 'through') setSettings({ tool: 'brush' });
    refreshUI(); toast(st.drawing ? 'Drawing on' : 'Drawing off · F to turn back on');
    notifyPanel();
  }
  function runAction(name) {
    if (name === 'play') { if (play) stopPlay(); else startPlay(); return; }
    stopPlay();
    if (name === 'undo') undo();
    else if (name === 'redo') redo();
    else if (name === 'clear') clearPage();
    else if (name === 'shot-visible' || name === 'shot-full') {
      chrome.runtime.sendMessage({ type: 'hm:capture', mode: name === 'shot-full' ? 'full' : 'visible' })
        .then((r) => { if (r && r.error) toast(r.error); })
        .catch(() => toast('Screenshot failed'));
    }
  }

  // keyboard: only while a session is running, only real key presses, never inside text fields
  function isEditable(e) {
    const t = e.composedPath()[0];
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable) return true;
    const tag = t.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }
  window.addEventListener('keydown', (e) => {
    // our own note box lives in a closed shadow root, so check it directly
    if ((!st.active && !play) || !e.isTrusted || textEl || isEditable(e) || e.repeat || orphaned()) return;
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    let handled = true;
    if (play) { // only stopping works while playing; everything else goes to the page
      if (k === 'escape' || (k === 'p' && e.shiftKey && !mod)) { stopPlay(); e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (mod && !e.altKey && k === 'z' && st.drawing) { e.shiftKey ? redo() : undo(); }
    else if (mod && e.shiftKey && !e.altKey && k === 's') runAction('shot-visible');
    else if (mod && e.shiftKey && !e.altKey && k === 'f') runAction('shot-full');
    else if (mod || e.altKey) handled = false;
    else if (k === 'p' && e.shiftKey) runAction('play');
    else if (k === 'f') toggleDrawing();
    else if (k === 'escape') { if (st.drawing) setSettings({ tool: 'through' }); else handled = false; }
    else if (!st.drawing) handled = false;
    else {
      const map = { p: 'pen', b: 'brush', h: 'hl', a: 'arrow', t: 'text', l: 'laser', e: 'eraser', v: 'through' };
      if (k === 'r') {
        // R picks the box tool; pressed again it switches the corner style
        if (st.settings.tool !== 'box') setSettings({ tool: 'box' });
        else { const i = (HM.SHAPES.indexOf(st.settings.shape) + 1) % HM.SHAPES.length; setSettings({ shape: HM.SHAPES[i] }); }
        toast('Box: ' + { square: 'square corners', round: 'rounded corners', oval: 'oval' }[st.settings.shape]);
      }
      else if (map[k]) setSettings({ tool: map[k] });
      else if (k === '1' || k === '2' || k === '3') setSettings({ size: Number(k) });
      else if (k === 's') { const v = (st.settings.stab + 1) % 3; setSettings({ stab: v }); toast('Stabiliser: ' + ['Off', 'Low', 'High'][v]); }
      else if (k === 'g') { setSettings({ fade: !st.settings.fade }); toast(st.settings.fade ? `Fade on: new marks disappear after ${st.settings.fadeMs / 1000} s` : 'Fade off'); }
      else if (k === 'c') clearPage();
      else handled = false;
    }
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // ---------- messages from the extension ----------
  function status() {
    return {
      active: st.active, drawing: st.drawing, url: st.url, title: (document.title || '').slice(0, 200),
      count: savedStrokes().length, keep: st.keep, vwSaved: st.vwSaved, vw: Math.round(innerWidth),
      outerWidth: Math.round(window.outerWidth), mismatch: widthMismatch(), playing: !!play, countdown: countdown(), incognito: INCOGNITO,
    };
  }
  const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let captureRestore = null;

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return;
    switch (msg.type) {
      case 'hm:activate': activate().then(() => reply(status())); return true;
      case 'hm:toggle-session': (st.active ? Promise.resolve(deactivate()) : activate()).then(() => reply(status())); return true;
      case 'hm:toggle-drawing': toggleDrawing(); reply(status()); return;
      case 'hm:status': ready.then(() => reply(status())); return true;
      case 'hm:action':
        if (['undo', 'redo', 'clear', 'play'].includes(msg.name)) runAction(msg.name);
        reply(status()); return;
      case 'hm:set-keep':
        if (typeof msg.keep === 'boolean') { st.keep = msg.keep; save().then(() => reply(status())); return true; }
        reply(status()); return;
      case 'hm:capture-prepare':
        commitText(); stopPlay();
        st.capturing = true; captureRestore = { x: window.scrollX, y: window.scrollY };
        if (ui) { ui.toast.hidden = true; ui.notice.hidden = true; }
        refreshUI();
        frames().then(() => reply({
          x: window.scrollX, y: window.scrollY, vw: innerWidth, vh: innerHeight, dpr: window.devicePixelRatio || 1,
          docH: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0),
        }));
        return true;
      case 'hm:capture-scroll': {
        const y = Number(msg.y);
        if (!st.capturing || !Number.isFinite(y) || y < 0) { reply(null); return; }
        window.scrollTo(captureRestore ? captureRestore.x : 0, y);
        frames().then(() => sleep(120)).then(() => { render(); reply({ y: window.scrollY }); });
        return true;
      }
      case 'hm:settings': {
        if (pendingSettings > 0) return;
        const prevLayout = st.settings.layout; layoutDirty = true;
        st.settings = HM.sanitizeSettings(msg.settings);
        if (prevLayout !== st.settings.layout) commitText();
        refreshUI(); return;
      }
      case 'hm:page-changed': onPageChanged(msg.h); return;
      case 'hm:capture-end':
        if (captureRestore) window.scrollTo(captureRestore.x, captureRestore.y);
        st.capturing = false; captureRestore = null; refreshUI(); checkWidth();
        reply(true); return;
      default: return;
    }
  });

  // Other tabs, the side panel or an import may change settings or this page's drawings.
  // The service worker announces changes; this page then asks for its own record again.
  async function onPageChanged(hashes) {
    if (!st.key || INCOGNITO || !Array.isArray(hashes) || !hashes.includes(HM.hashKey(st.key))) return;
    await savePromise;
    if (saveTimer || cur) return; // our own pending save or a stroke in progress wins
    const raw = await chrome.runtime.sendMessage({ type: 'hm:load-page', url: st.url }).catch(() => null);
    if ((raw ? HM.stableJson(raw) : null) === st.lastWritten) return;
    const fading = st.strokes.filter((x) => x.fade);
    await loadPage();
    st.strokes.push(...fading); schedule(); notifyPanel();
  }

  // single-page apps change the address without reloading
  const urlTimer = setInterval(() => {
    if (orphaned()) return;
    const u = HM.normalizeUrl(location.href);
    if (u !== st.url) { save().finally(() => loadPage().then(notifyPanel)); }
  }, 1000);
  window.addEventListener('load', () => { layoutDirty = true; schedule(); });
  window.addEventListener('pagehide', () => { if (saveTimer) save(); });

  ready = loadSettings().then(loadPage).catch(() => {});
})();
