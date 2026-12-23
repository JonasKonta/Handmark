// End-to-end tests: loads the real extension into Chromium and checks drawing,
// saving, restoring, undo, fade, import validation, site isolation and screenshots.
//
//   npm install
//   npx playwright install chromium
//   npm test
//
// The test copies the extension to a temp folder and grants it access to all sites,
// because a test cannot click the toolbar icon to give it access to a tab.
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIX = join(ROOT, 'tests', 'fixtures');
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// local web server for the test page
const html = await readFile(join(FIX, 'article.html'));
const server = createServer((req, res) => {
  if (req.url.startsWith('/favicon')) { res.writeHead(204); res.end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// test copy of the extension with host access
const tmp = await mkdtemp(join(tmpdir(), 'handmark-'));
const EXT = join(tmp, 'extension');
await cp(join(ROOT, 'extension'), EXT, { recursive: true });
const manifest = JSON.parse(await readFile(join(EXT, 'manifest.json'), 'utf8'));
manifest.host_permissions = ['<all_urls>'];
await writeFile(join(EXT, 'manifest.json'), JSON.stringify(manifest, null, 2));

const ctx = await chromium.launchPersistentContext(join(tmp, 'profile'), {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 }, acceptDownloads: true,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});

try {
  let sw = ctx.serviceWorkers()[0];
  if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const extId = sw.url().split('/')[2];
  const activeTab = 'const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });';
  const status = () => sw.evaluate(new Function(`return (async () => { ${activeTab} return chrome.tabs.sendMessage(t.id, { type: 'hm:status' }); })()`));
  const store = () => sw.evaluate(() => chrome.storage.local.get(null));

  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(`${BASE}/?utm_source=social&x=1`);
  await wait(800);

  const started = await sw.evaluate(new Function(`return (async () => { ${activeTab} return startOn(t.id, 'hm:activate'); })()`));
  check('starts on a page', started && started.active === true);

  const draw = async (pts, hold = 0) => {
    await page.mouse.move(pts[0][0], pts[0][1]); await page.mouse.down();
    for (const [x, y] of pts.slice(1)) { await page.mouse.move(x, y, { steps: 4 }); await wait(6); }
    if (hold) await wait(hold);
    await page.mouse.up();
  };
  const loop = []; for (let i = 0; i <= 44; i++) { const a = (i / 40) * Math.PI * 2 - 1.2; loop.push([640 + Math.cos(a) * 200, 120 + Math.sin(a) * 40]); }
  await draw(loop);
  await page.keyboard.press('a'); await draw([[900, 450], [880, 400], [840, 360], [780, 330]]);
  await page.keyboard.press('h'); await draw([[300, 300], [500, 302], [700, 299]]);
  await page.keyboard.press('p'); await draw([[80, 600], [200, 606], [320, 596], [420, 604]], 700); // hold to straighten
  await page.keyboard.press('t'); await page.mouse.click(900, 520); await page.keyboard.type('Café ąčęėįšųūž!'); await page.keyboard.press('Enter');
  await page.keyboard.press('b');
  await wait(900);

  let s = await store();
  const keys = Object.keys(s).filter((k) => k.startsWith('p:'));
  check('saves under the clean address (tracking parameter removed)', keys.length === 1 && keys[0] === `p:${BASE}/?x=1`, keys.join(', '));
  check('saves all 5 marks', keys.length === 1 && s[keys[0]].strokes.length === 5, String(keys.length && s[keys[0]].strokes.length));
  check('note text keeps accented letters', keys.length === 1 && s[keys[0]].strokes.some((x) => x.v === 'Café ąčęėįšųūž!'));

  await page.evaluate(() => { for (const k of ['c', 'f']) window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); });
  await wait(300);
  let st = await status();
  check('ignores fake key presses from the page', st.count === 5 && st.drawing === true);

  await page.keyboard.press('Control+z'); await wait(600);
  const afterUndo = (await status()).count;
  await page.keyboard.press('Control+Shift+z'); await wait(600);
  const afterRedo = (await status()).count;
  check('undo and redo', afterUndo === 4 && afterRedo === 5, `${afterUndo} → ${afterRedo}`);

  // boxes: R picks the box tool, pressing it again switches square → rounded → oval
  await page.keyboard.press('r'); await wait(200);
  await draw([[150, 380], [260, 440], [360, 480]]);
  await page.keyboard.press('r'); await page.keyboard.press('r'); await wait(300);
  await page.keyboard.down('Shift'); await draw([[700, 380], [820, 440], [950, 470]]); await page.keyboard.up('Shift');
  await page.mouse.click(600, 650); // a click without dragging draws nothing
  await wait(900);
  s = await store();
  let saved = s[`p:${BASE}/?x=1`].strokes;
  const boxes = saved.filter((x) => x.t === 'box');
  const sq = boxes.find((x) => x.sh === 'square'), ov = boxes.find((x) => x.sh === 'oval');
  check('draws and saves square and oval boxes', saved.length === 7 && boxes.length === 2 && !!sq && !!ov, JSON.stringify(boxes));
  check('box keeps its corners, size and seed', sq && sq.x === 150 && sq.y === 380 && sq.bw === 210 && sq.bh === 100 && Number.isInteger(sq.seed));
  check('Shift draws a perfect circle', ov && ov.bw === ov.bh && ov.bw === 250, ov && `${ov.bw}×${ov.bh}`);
  check('box corner style is remembered', s.settings.tool === 'box' && s.settings.shape === 'oval', JSON.stringify(s.settings));
  const inked = await page.screenshot({ clip: { x: 140, y: 370, width: 20, height: 120 } });
  await page.keyboard.press('e'); await draw([[120, 430], [150, 430], [185, 430]]); await wait(300);
  const erased = (await status()).count;
  check('eraser removes a box by its outline', erased === 6, String(erased));
  const blank = await page.screenshot({ clip: { x: 140, y: 370, width: 20, height: 120 } });
  check('box is drawn on the page', !inked.equals(blank));
  for (let i = 0; i < 3; i++) { await page.keyboard.press('Control+z'); await wait(150); }
  await wait(900);
  s = await store();
  check('undo removes boxes', (await status()).count === 5 && s[`p:${BASE}/?x=1`].strokes.length === 5);
  // variation: the same arrow or straightened line drawn twice must not come out identical
  await page.keyboard.press('a');
  await draw([[20, 330], [80, 320], [140, 308], [200, 300]]);
  await draw([[20, 480], [80, 470], [140, 458], [200, 450]]);
  await page.keyboard.press('p');
  await draw([[20, 380], [80, 382], [140, 378], [200, 380]], 700);
  await draw([[20, 530], [80, 532], [140, 528], [200, 530]], 700);
  await wait(900);
  const head1 = await page.screenshot({ clip: { x: 150, y: 260, width: 80, height: 80 } });
  const head2 = await page.screenshot({ clip: { x: 150, y: 410, width: 80, height: 80 } });
  check('each arrow gets its own head', !head1.equals(head2));
  s = await store();
  const pens = s[`p:${BASE}/?x=1`].strokes.filter((x) => x.t === 'pen' && x.p[0] === 20 && (x.p[1] === 380 || x.p[1] === 530));
  const shape = (x) => x.p.map((v, i) => (i % 3 === 1 ? Math.round((v - x.p[1]) * 10) : Math.round(v * 10))).join();
  check('each straightened line gets its own bow and pace', pens.length === 2 && shape(pens[0]) !== shape(pens[1]), String(pens.length));
  for (let i = 0; i < 4; i++) { await page.keyboard.press('Control+z'); await wait(150); }
  await wait(900);
  check('undo removes the variation test marks', (await status()).count === 5);

  const valid = await sw.evaluate(() => [
    HM.sanitizeStroke({ t: 'box', c: '#fa4101', w: 7, sh: 'round', x: 1, y: 2, bw: 30, bh: 40, seed: 9, extra: 1 }),
    HM.sanitizeStroke({ t: 'box', c: '#FA4101', w: 7, sh: 'star', x: 1, y: 2, bw: 30, bh: 40, seed: 9 }),
    HM.sanitizeStroke({ t: 'box', c: '#FA4101', w: 7, sh: 'oval', x: 1, y: 2, bw: -30, bh: 40, seed: 9 }),
    HM.sanitizeStroke({ t: 'box', c: '#FA4101', w: 7, sh: 'oval', x: 1, y: 2, bw: 30, bh: 40, seed: 1.5 }),
    HM.sanitizeSettings({ shape: 'triangle' }).shape,
  ]);
  check('box data is validated', valid[0] && valid[0].c === '#FA4101' && !('extra' in valid[0]) && valid[1] === null && valid[2] === null && valid[3] === null && valid[4] === 'square', JSON.stringify(valid));

  // quick key presses must all stick (size, then tool), even though settings round-trip through the service worker
  await page.keyboard.press('2'); await page.keyboard.press('h'); await wait(500);
  const quick = await sw.evaluate(() => chrome.storage.local.get('settings'));
  check('quick key presses are not lost', quick.settings.size === 2 && quick.settings.tool === 'hl', JSON.stringify(quick.settings));
  await page.keyboard.press('b');
  await page.keyboard.press('3'); await page.keyboard.press('g');
  await draw([[200, 700], [500, 710], [700, 690]]);
  await wait(800);
  st = await status();
  check('fading marks are not saved', st.count === 5, String(st.count));
  await page.keyboard.press('g');

  await page.keyboard.press('v');
  await page.click('#field'); await page.keyboard.type('fbc');
  st = await status();
  check('typing in a page text field does not trigger shortcuts', (await page.inputValue('#field')) === 'fbc' && st.count === 5 && st.active);

  await page.goto(`${BASE}/?fbclid=abc&x=1`); await wait(1500);
  st = await status();
  check('restores drawings after reopening the page', st.count === 5 && st.active === false, String(st.count));

  // import a crafted backup through the settings page
  const opts = await ctx.newPage();
  const dialogs = [];
  opts.on('dialog', (d) => { dialogs.push(d.message()); d.dismiss(); });
  await opts.goto(`chrome-extension://${extId}/options.html`); await wait(500);
  await opts.setInputFiles('#importFile', join(FIX, 'malicious-backup.json')); await wait(800);
  s = await store();
  check('import rejects javascript: addresses', !Object.keys(s).some((k) => k.includes('javascript')));
  const evil = s['p:https://evil.example/a'];
  check('import drops invalid marks and unknown fields', evil && evil.strokes.length === 2 && !('extra' in evil.strokes[1]));
  check('import cleans tracking parameters from keys', !!s['p:https://ok.example/b']);
  check('import cannot pollute prototypes', (await sw.evaluate(() => ({}).polluted)) === undefined && (await opts.evaluate(() => ({}).polluted)) === undefined);
  check('page titles are shown as text, never HTML', (await opts.evaluate(() => document.querySelectorAll('#saved img').length)) === 0 && dialogs.length === 0);

  // a page must not reach another site's drawings
  await page.bringToFront(); await wait(300);
  const cross = await sw.evaluate(new Function(`return (async () => { ${activeTab}
    const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: async () => {
      const read = await chrome.runtime.sendMessage({ type: 'hm:load-page', url: 'https://ok.example/b' });
      const write = await chrome.runtime.sendMessage({ type: 'hm:save-page', url: 'https://ok.example/b', record: { strokes: [] } });
      let direct = 'allowed'; try { await chrome.storage.local.get(null); } catch { direct = 'blocked'; }
      return { read, write, direct };
    } });
    return r.result; })()`));
  check('a page cannot read another site\'s drawings', cross.read === null);
  check('a page cannot write another site\'s drawings', cross.write && cross.write.error === 'not allowed');
  check('a page cannot read extension storage directly', cross.direct === 'blocked');

  // screenshots
  const shots = await sw.evaluate(new Function(`return (async () => { ${activeTab}
    await startOn(t.id, 'hm:activate'); return [await capture(t, 'visible'), await capture(t, 'full')]; })()`));
  await wait(1500);
  const dls = await sw.evaluate(() => chrome.downloads.search({ state: 'complete' }));
  check('visible and full-page screenshots save', shots.every((r) => r && r.ok) && dls.length >= 2, JSON.stringify(shots));

  // Play from the side panel: the countdown shows on its button
  const side = await ctx.newPage(); await side.goto(`chrome-extension://${extId}/panel.html`); await wait(500);
  const [seconds, label] = await side.evaluate(async () => {
    const host = document.createElement('div'); document.body.append(host);
    const c = HandmarkControls.build(document, { layout: 'vertical', onSetting() {}, onAction() {}, onOpenSettings() {} }); host.append(c.el);
    const btn = () => host.querySelector('button[aria-label="Play drawings"],button[aria-label="Stop"]');
    c.setPlaying(true, 3); const n = btn().textContent; c.setPlaying(false); return [n, btn().getAttribute('aria-label')];
  });
  check('the Play button shows the countdown', seconds === '3' && label === 'Play drawings');
  await side.close();
  const optsPage = await ctx.newPage(); await optsPage.goto(`chrome-extension://${extId}/options.html`); await wait(300);
  await optsPage.uncheck('#playCountdown'); await optsPage.check('#playTogether'); await optsPage.selectOption('#playSpeed', '3'); await optsPage.fill('#playHide', '7.5'); await optsPage.press('#playHide', 'Tab'); await wait(200);
  const ps = (await store()).settings;
  check('playback settings are saved', ps.playCountdown === false && ps.playTogether === true && ps.playSpeed === 3 && ps.playHide === 7.5 && ps.follow === true);
  await optsPage.fill('#playHide', '-4'); await optsPage.press('#playHide', 'Tab'); await wait(200);
  check('the hide time cannot go below 0', (await store()).settings.playHide === 0);
  if (process.env.SHOTS) await optsPage.screenshot({ path: join(process.env.SHOTS, 'options.png'), fullPage: true });
  await optsPage.close();

  // Updating or reloading the extension while Handmark runs on a tab: the old copy must stop drawing
  // (it can no longer hear tool changes or save), and Handmark must start again without a page refresh.
  await page.bringToFront(); await page.keyboard.press('p'); await wait(500);
  const before = (await status()).count;
  const ext = await ctx.newPage(); await ext.goto('chrome://extensions'); await wait(500);
  await ext.evaluate((id) => new Promise((done) => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, () => chrome.developerPrivate.reload(id, { failQuietly: true }, done))), extId);
  await ext.close(); await page.bringToFront(); await wait(2500);
  const area = { x: 10, y: 330, width: 240, height: 120 };
  const clean = await page.screenshot({ clip: area });
  await draw([[20, 340], [120, 400], [230, 440]]); await wait(300);
  check('the old copy stops drawing after an update', clean.equals(await page.screenshot({ clip: area })));

  const panel = await ctx.newPage(); await panel.goto(`chrome-extension://${extId}/panel.html`); await wait(800);
  sw = ctx.serviceWorkers().filter((w) => w.url().includes(extId)).pop();
  await page.bringToFront(); await wait(300);
  const again = await sw.evaluate(new Function(`return (async () => { ${activeTab} return startOn(t.id, 'hm:activate'); })()`));
  check('starts again after an update, with the drawings', again && again.active && again.count === before, JSON.stringify(again && again.count));
  await panel.bringToFront(); await panel.click('button[aria-label="Box"]'); await wait(300);
  await page.bringToFront(); await wait(200);
  await draw([[20, 340], [120, 400], [230, 440]]); await wait(900);
  s = await sw.evaluate(() => chrome.storage.local.get(null));
  const lastMark = Object.values(s).filter((v) => v && v.strokes && v.url.startsWith(BASE)).flatMap((v) => v.strokes).pop();
  check('Box picked in the side panel draws a box', lastMark && lastMark.t === 'box' && lastMark.bw === 210, JSON.stringify(lastMark));

  check('no page errors', pageErrors.length === 0, pageErrors.join('; '));
} catch (e) {
  console.error(e); failures++;
} finally {
  await ctx.close();
  server.close();
  await rm(tmp, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
