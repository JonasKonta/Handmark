// End-to-end tests for marks that follow the page when it is resized, and for playback.
// Measures the ink in real screenshots. PART=follow or PART=play runs one half, so the two can run side by side. Set SHOTS=<folder> to keep pictures.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); if (!ok) failures++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const para = (id, n) => `<p id="${id}">` + Array.from({ length: n }, (_, i) => `${id}word${i}`).join(' ') + '</p>';
const html = `<!doctype html><meta charset="utf-8"><title>Follow</title><style>body{font:18px/1.7 Georgia,serif;margin:0}main{width:62%;margin:30px auto}img{width:100%;height:auto;display:block}</style>
<main><h1 id="title">A heading to put a box around</h1>${para('a', 60)}${para('b', 50)}
<img id="pic" alt="" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 800 300'%3E%3Crect width='800' height='300' fill='%23dde6ee'/%3E%3Ccircle cx='600' cy='150' r='50' fill='%2399aabb'/%3E%3C/svg%3E">
<div style="height:900px"></div>${para('z', 30)}<div style="height:600px"></div></main>`;
let extra = '';
const server = createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end(html.replace('<main>', '<main>' + extra)); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}/`;
const tmp = await mkdtemp(join(tmpdir(), 'handmark-f-')), EXT = join(tmp, 'extension');
await cp(join(ROOT, 'extension'), EXT, { recursive: true });
const m = JSON.parse(await readFile(join(EXT, 'manifest.json'), 'utf8')); m.host_permissions = ['<all_urls>'];
await writeFile(join(EXT, 'manifest.json'), JSON.stringify(m));
const WIDE = { width: 1400, height: 850 }, NARROW = { width: 820, height: 850 };
const ctx = await chromium.launchPersistentContext(join(tmp, 'p'), { channel: 'chromium', headless: true, viewport: WIDE, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage(), lab = await ctx.newPage(); // lab: decodes screenshots
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.bringToFront(); await page.goto(URL_); await wait(400);
  const tab = (code) => sw.evaluate(new Function(`return (async () => { const [t] = await chrome.tabs.query({ url: 'http://127.0.0.1/*' }); ${code} })()`));
  const start = () => tab(`return startOn(t.id, 'hm:activate');`);
  const status = () => tab(`return chrome.tabs.sendMessage(t.id, { type: 'hm:status' });`);
  const act = (name) => tab(`return chrome.tabs.sendMessage(t.id, { type: 'hm:action', name: '${name}' });`);
  const set = async (o) => { await sw.evaluate(async (v) => { const g = await chrome.storage.local.get('settings'); await chrome.storage.local.set({ settings: { ...g.settings, ...v } }); }, o); await wait(120); };
  const saved = () => sw.evaluate(async () => Object.entries(await chrome.storage.local.get(null)).filter(([k]) => k.startsWith('p:')).flatMap(([, v]) => v.strokes));
  let n = 0;
  const shot = async (name) => { const b = await page.screenshot(); if (process.env.SHOTS && name) await writeFile(join(process.env.SHOTS, `${++n}-${name}.png`), b); return b.toString('base64'); };
  // extent of one ink colour on screen, and how many pixels it has
  const ink = async (color, name) => lab.evaluate(async ([b64, hex]) => {
    const im = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob());
    const c = new OffscreenCanvas(im.width, im.height), g = c.getContext('2d'); g.drawImage(im, 0, 0);
    const d = g.getImageData(0, 0, im.width, im.height).data, w = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
    let l = 1e9, t = 1e9, r = -1, b = -1, k = 0;
    for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - w[0]) + Math.abs(d[i + 1] - w[1]) + Math.abs(d[i + 2] - w[2]) < 40) { const x = (i / 4) % im.width, y = Math.floor(i / 4 / im.width); l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y); k++; }
    return { l, t, r, b, k, x: (l + r) / 2, y: (t + b) / 2 };
  }, [await shot(name), color]);
  const word = (id, i, j = i) => page.evaluate(([id, i, j]) => {
    const n = document.getElementById(id).firstChild, a = n.data.indexOf(`${id}word${i}`), e = `${id}word${j}`, r = document.createRange();
    r.setStart(n, a); r.setEnd(n, n.data.indexOf(e) + e.length); const q = r.getBoundingClientRect(); return { l: q.left, t: q.top, r: q.right, b: q.bottom, x: (q.left + q.right) / 2, y: (q.top + q.bottom) / 2 };
  }, [id, i, j]);
  const rect = (id) => page.evaluate((i) => { const q = document.getElementById(i).getBoundingClientRect(); return { l: q.left, t: q.top, r: q.right, b: q.bottom, w: q.width, h: q.height }; }, id);
  const draw = async (pts) => { await page.mouse.move(...pts[0]); await page.mouse.down(); for (const p of pts.slice(1)) { await page.mouse.move(...p, { steps: 4 }); await wait(8); } await page.mouse.up(); };
  const ring = (c, rx, ry) => Array.from({ length: 25 }, (_, i) => [c.x + Math.cos(i / 24 * 6.4) * rx, c.y + Math.sin(i / 24 * 6.4) * ry]);
  const C = { ring: '#E00000', line: '#00A000', box: '#0000E0', arrow: '#C000C0', note: '#008080', pic: '#905000', far: '#606000' };
  const near = (a, b, tol) => Math.abs(a - b) <= tol;

  await start(); await wait(300);
  await set({ tool: 'pen', size: 1, stab: 0, color: C.ring });
  const w0 = await word('a', 25); await draw(ring(w0, 55, 20));
  await set({ color: C.line }); const u0 = await word('b', 10, 11); await draw([[u0.l, u0.b - 3], [u0.x, u0.b - 2], [u0.r, u0.b - 3]]);
  await set({ tool: 'box', shape: 'square', color: C.box }); const h0 = await rect('title');
  await draw([[h0.l - 12, h0.t - 6], [h0.l + 200, h0.b], [h0.r + 12, h0.b + 6]]);
  await set({ tool: 'text', color: C.note }); const a0 = await rect('a');
  await page.mouse.click(a0.r + 90, a0.t + 60); await page.keyboard.type('margin'); await page.keyboard.press('Enter');
  await set({ tool: 'arrow', color: C.arrow }); const t0 = await word('a', 40);
  await draw([[a0.r + 85, a0.t + 70], [a0.r + 20, a0.t + 80], [t0.r + 12, t0.y]]);
  await set({ tool: 'box', shape: 'oval', color: C.pic }); const p0 = await rect('pic');
  await draw([[p0.l + p0.w * .68, p0.t + p0.h * .3], [p0.l + p0.w * .8, p0.t + p0.h * .6], [p0.l + p0.w * .82, p0.t + p0.h * .7]]);
  await wait(700);
  const marks = await saved();
  check('every mark is attached to something', marks.length === 6 && marks.every((q) => q.a), marks.map((q) => q.t + ':' + (q.a && q.a.k)).join(' '));
  check('no page text is saved', !/word\d/.test(JSON.stringify(marks)));
  const wide = {}; for (const k of ['ring', 'line', 'box', 'arrow', 'note', 'pic']) wide[k] = await ink(C[k], k === 'ring' && 'wide');

  const follows = async (label) => {
    const w = await word('a', 25), r = await ink(C.ring, label);
    check(`${label}: a circled word stays circled`, r.l < w.l + 3 && r.r > w.r - 3 && near(r.x, w.x, 12) && near(r.y, w.y, 8), JSON.stringify({ ink: [r.x, r.y], word: [w.x, w.y] }));
    const u = await word('b', 10), l = await ink(C.line);
    check(`${label}: an underline stays under its words`, near(l.l, u.l, 6) && near(l.y, u.b - 3, 6), `${l.l},${l.y} / ${u.l},${u.b}`);
    const h = await page.evaluate(() => { const q = document.createRange(); q.selectNodeContents(document.getElementById('title')); const r = q.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; }), b = await ink(C.box);
    check(`${label}: a box still encloses its heading`, b.l < h.l && b.r > h.r && b.t < h.t + 4 && b.b > h.b - 4 && b.r < page.viewportSize().width - 1, JSON.stringify([b, h]));
    const t = await word('a', 40), a = await ink(C.arrow);
    check(`${label}: an arrow still points at its word`, near(a.l, t.r + 12, 12) && a.t < t.y + 14 && a.b > t.y - 14, `${a.l},${a.t}-${a.b} / ${t.r},${t.y}`);
    const nn = await ink(C.note), v = page.viewportSize();
    check(`${label}: a margin note stays on the page`, nn.k > 50 && nn.r < v.width && nn.l > 0, JSON.stringify(nn));
    const p = await rect('pic'), o = await ink(C.pic);
    check(`${label}: a mark on an image stays on the same spot`, near((o.x - p.l) / p.w, .75, .03) && near((o.y - p.t) / p.h, .5, .06), `${(o.x - p.l) / p.w}, ${(o.y - p.t) / p.h}`);
  };
  if (process.env.PART !== 'play') {
  await page.setViewportSize(NARROW); await wait(400); await follows('narrow');
  await page.setViewportSize({ width: 1100, height: 700 }); await wait(400); await follows('medium');
  await page.setViewportSize(WIDE); await wait(400);
  let back = true; for (const k in wide) { const q = await ink(C[k]); back = back && near(q.x, wide[k].x, 1) && near(q.y, wide[k].y, 1) && near(q.k, wide[k].k, wide[k].k * .03 + 5); }
  check('back at the first size, everything is exactly where it was', back);

  extra = '<div style="height:70px">Something new above everything</div>'; // the site inserts something above
  await page.setViewportSize(NARROW); await page.goto(URL_); await wait(400); await start(); await wait(500);
  await follows('reopened narrow, content added');
  check('no width warning when all marks found their content', (await status()).mismatch === false);
  await set({ follow: false }); await wait(300); const off = await ink(C.box);
  check('following can be turned off', near(off.l, wide.box.l, 2), JSON.stringify([off, wide.box]));
  await set({ follow: true });
  await page.evaluate(() => { document.getElementById('b').style.display = 'none'; }); await wait(300);
  check('a mark hides while its content is hidden', (await ink(C.line)).k === 0);
  await page.evaluate(() => { document.getElementById('b').style.display = ''; }); await wait(300);
  check('and comes back with it', (await ink(C.line)).k > 20);

  }
  if (process.env.PART !== 'follow') {
  // ---- playback ----
  await set({ tool: 'pen', color: C.far });
  await page.evaluate(() => scrollTo(0, 1700)); await wait(200);
  const z = await word('z', 3); await draw(ring(z, 45, 20)); await wait(700);
  await page.evaluate(() => scrollTo(0, 0)); await wait(200);
  const full = await ink(C.ring);
  const before = JSON.stringify(await saved());
  await set({ layout: 'floating' }); const bar = '#FFC702', idle = (await ink(bar)).k;
  const t0Play = Date.now(); await page.keyboard.press('Shift+P'); await wait(1200);
  const during = await ink(C.ring, 'countdown'), num = await ink(bar), mid = (await status()).countdown;
  check('the countdown hides the drawings and shows on the toolbar', during.k === 0 && num.k > idle + 300 && num.b < 90 && mid >= 1 && mid <= 2 && (await status()).playing, JSON.stringify([during.k, num.k]));
  while ((await status()).countdown) await wait(20);
  const counted = Date.now() - t0Play; await wait(60);
  const seen = {}, t1 = Date.now(); let partial = false, scrolled = false, firstInk = 0, barSeen = 0;
  while (Date.now() - t1 < 25000 && (await status()).playing) {
    if (firstInk) barSeen = Math.max(barSeen, (await ink(bar)).k);
    const y = await page.evaluate(() => scrollY); if (y > 500) scrolled = true;
    for (const k of ['ring', 'line', 'box', 'note', 'arrow', 'pic']) if (!seen[k] || k === 'ring') { const q = await ink(C[k], !seen.box && k === 'box' ? 'playing' : ''); if (q.k) { seen[k] ||= Date.now(); firstInk ||= Date.now() - t1; if (k === 'ring' && q.k < full.k * .8) partial = true; } }
  }
  const quiet = (await ink(bar)).k; await wait(1700); const quiet2 = (await ink(bar, 'after playback')).k; await wait(1800);
  check('the toolbar is gone during playback and for 3 seconds after it, then returns', barSeen === 0 && quiet === 0 && quiet2 === 0 && near((await ink(bar)).k, idle, 20), [barSeen, quiet, quiet2, idle].join());
  await set({ playHide: 0.5, playCountdown: false, playTogether: true, playSpeed: 3 });
  await act('play'); while ((await status()).playing) await wait(20);
  const h1 = (await ink(bar)).k; await wait(700); const h2 = (await ink(bar)).k;
  check('the hide time follows the setting', h1 === 0 && near(h2, idle, 20), [h1, h2].join());
  await set({ layout: 'side', playHide: 3, playCountdown: true, playTogether: false, playSpeed: 2 });
  const order = Object.entries(seen).sort((a, b) => a[1] - b[1]).map((q) => q[0]);
  check('marks appear one by one in the order they were drawn', ['ring', 'line', 'box', 'note', 'arrow', 'pic'].every((k, i) => order[i] === k), order.join(' > '));
  check('drawing waits for the 3 second countdown', counted > 2600 && firstInk > 0, `${counted} ms, first ink ${firstInk} ms later`);
  check('lines grow instead of popping in', partial);
  check('the page scrolls to marks further down', scrolled && (await ink(C.far, 'end')).k > 20);
  await wait(500);
  check('playing changes nothing that is saved', JSON.stringify(await saved()) === before);

  await page.evaluate(() => scrollTo(0, 0));
  await set({ playCountdown: false, playTogether: true, playSpeed: 1 });
  await act('play'); await wait(550);
  const all = await Promise.all(['ring', 'box', 'arrow'].map((k) => ink(C[k]))); await shot('together');
  check('without countdown, all at the same time', all.every((q) => q.k > 0) && (await status()).playing, all.map((q) => q.k).join());
  await page.keyboard.press('Escape'); await wait(200);
  const stopped = await ink(C.ring);
  check('Esc stops and shows everything', !(await status()).playing && near(stopped.k, full.k, 10) && (await page.evaluate(() => scrollY)) === 0);
  const span = async () => { await act('play'); const t = Date.now(); while ((await status()).playing) await wait(15); return Date.now() - t; };
  const slow = await span(); await set({ playSpeed: 3 }); const fast = await span();
  check('the speed setting changes the pace', slow > fast * 2.5, `${slow} ms / ${fast} ms`);

  }
  if (process.env.PART !== 'play') {
  // ---- marks saved by an earlier version have no anchors ----
  await sw.evaluate(async () => { const g = await chrome.storage.local.get(null); for (const [k, v] of Object.entries(g)) if (k.startsWith('p:')) { v.strokes.forEach((q) => { delete q.a; delete q.b; }); v.strokes = v.strokes.slice(0, 1); await chrome.storage.local.set({ [k]: v }); } });
  extra = ''; await page.setViewportSize(WIDE); await page.goto(URL_); await wait(500); await start(); await wait(700);
  await page.setViewportSize(NARROW); await wait(400);
  const w9 = await word('a', 25), r9 = await ink(C.ring);
  check('older drawings follow too, once opened at their original width', near(r9.x, w9.x, 12) && near(r9.y, w9.y, 8));
  const bad = await sw.evaluate(() => { const b = { t: 'text', c: '#FA4101', x: 1, y: 1, fs: 20, v: 'x' }, a = { k: 'move', s: { p: [0], g: 'p', h: 'ab' }, r: [1, 2, 3, 4] }; return [a, { ...a, k: 'x' }, { ...a, r: [1, 2, 0, 4] }, { ...a, s: { p: ['<b>'], g: 'p', h: '' } }, { ...a, s: { p: [0], g: '<img>', h: '' } }].map((q) => { const s = HM.sanitizeStroke({ ...b, a: q }); return s ? !!s.a : null; }); });
  check('invalid anchors are dropped, the mark is kept', JSON.stringify(bad) === '[true,false,false,false,false]', JSON.stringify(bad));
  }
  check('no page errors', !errors.length, errors.join('; '));
} catch (e) { console.error(e); failures++; } finally { await ctx.close(); server.close(); await rm(tmp, { recursive: true, force: true }); }
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
