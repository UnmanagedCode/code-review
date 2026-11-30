// Scroll containment check: the document never scrolls. No document overflow on any screen, a wheel outside a scroller leaves the page
// and the sidebar in place, and every scroller still scrolls. Runs at desktop, short and phone sizes, top-level and in a same-origin
// iframe (how cc hosts the plugin). Own seeded world with a 40-file tree, so the overflow shows at a normal desktop height.
// Run: node harness/playwright/scroll.mjs   (needs `npm install` first, for frontend/dist)
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER } from './resolve.mjs';
import { seed } from './seed.mjs';

const { withPage } = await import(BROWSER);
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });
const HOST_URLS = /pluginBridge\.js|pluginTheme\.css|__host\.html/;

const world = await seed();
const { range, guided } = world.ids;
world.commit('feature', Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`many/dir${i % 5}/f${i}.js`, `export const f${i} = ${i};\n`])));
await world.call('POST', `reviews/${range}/refresh`);
const rewritten = await world.rewrites(); // the synced notice and the blocked banner must not make the page scroll either

const q = (o) => `${world.url}/?${new URLSearchParams({ project: 'app', worktree: 'feature', ...o })}`;
const SCREENS = {
  list: q({}),
  inbox: q({ view: 'inbox' }),
  overview: q({ review: range }),
  'overview page': q({ review: range, view: 'overview' }),
  'file a.js': q({ review: range, file: 'a.js' }),
  'file c.js': q({ review: range, file: 'c.js' }),
  'file wide.js': q({ review: range, file: 'wide.js' }),
  'compare 1..2': q({ review: range, compare: '1..2', file: 'a.js' }),
  guided: `${world.url}/?${new URLSearchParams({ project: 'app', worktree: 'guided', review: guided })}`,
  'synced notice': q({ worktree: 'synced', review: rewritten.synced }),
  'blocked banner': q({ worktree: 'blocked', review: rewritten.blocked }),
};
const VIEWPORTS = { desktop: [1280, 800], short: [1280, 300], phone: [375, 700], narrow: [320, 568], 'phone-short': [375, 300] };
const isDesktop = (name) => name === 'desktop' || name === 'short';

function watchErrors(page) {
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !HOST_URLS.test(m.text()) && !/^Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('response', (r) => { if (r.status() >= 400 && !HOST_URLS.test(r.url())) errors.push(`${r.status()} ${r.url()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

// A cc-like host: a 40px bar, then a relative area holding an absolutely-positioned full-size iframe, same origin as the plugin.
const hostHtml = (src) => `<!doctype html><html><head><style>html,body{margin:0;height:100%}
.col{display:flex;flex-direction:column;height:100vh}.bar{height:40px;flex:none;background:#444}
.area{position:relative;flex:1;min-height:0}iframe{position:absolute;inset:0;width:100%;height:100%;border:0}</style></head>
<body><div class="col"><div class="bar"></div><div class="area"><iframe src="${src}"></iframe></div></div></body></html>`;

/** Opens `url` in `embed` ('top' or 'iframe'); resolves the root to query (the page or the frame locator). */
async function open(page, embed, url) {
  if (embed === 'top') {
    await page.goto(url);
    return page;
  }
  await page.route(`${world.url}/__host.html`, (route) => route.fulfill({ contentType: 'text/html', body: hostHtml(url) }));
  await page.goto(`${world.url}/__host.html`);
  return page.frameLocator('iframe');
}
/** Waits until the app has rendered its layout. */
async function settle(root) {
  await root.getByRole('main').waitFor();
  await root.getByRole('main').locator('*').first().waitFor();
}

/** The document's scroll geometry, from the element's own document; `host` is the embedding page's scrollY (iframe case). */
const docState = (root) => root.locator('html').evaluate((el) => {
  const d = el.ownerDocument;
  const s = d.scrollingElement;
  const aside = d.querySelector('aside');
  return { ash: aside?.scrollHeight ?? null, ach: aside?.clientHeight ?? null, sh: s.scrollHeight, ch: s.clientHeight, sw: s.scrollWidth, cw: s.clientWidth, scrollY: s.scrollTop, scrollX: s.scrollLeft, asideTop: aside ? Math.round(aside.getBoundingClientRect().top) : null };
});
/**
 * Every rendered `position: absolute` element whose containing block (`offsetParent`) lies outside its nearest scroll container: it
 * escapes that container's clip and stretches whatever scrolls above it. Elements with no scroller above them, or no containing
 * block (display: none, fixed), are out of scope. Resolves a short description per offender.
 */
const escapees = (root) => root.locator('html').evaluate((el) => {
  const d = el.ownerDocument;
  const scrolls = (n) => { const c = getComputedStyle(n); return ['auto', 'scroll'].includes(c.overflowY) || ['auto', 'scroll'].includes(c.overflowX); };
  const name = (n) => `${n.tagName.toLowerCase()}${n.getAttribute('role') ? `[${n.getAttribute('role')}]` : ''}.${String(n.getAttribute('class') ?? '').split(' ').slice(0, 3).join('.')}`;
  const out = [];
  for (const n of d.querySelectorAll('body *')) {
    if (getComputedStyle(n).position !== 'absolute' || !n.offsetParent) continue;
    let s = n.parentElement;
    while (s && !scrolls(s)) s = s.parentElement;
    if (s && !s.contains(n.offsetParent)) out.push(`${name(n)} "${(n.textContent ?? '').trim().slice(0, 20)}" escapes ${name(s)} (containing block ${name(n.offsetParent)})`);
  }
  return out;
});
const assertContained = async (root, label) => {
  const out = await escapees(root);
  assert.deepEqual(out.slice(0, 3), [], `${label}: ${out.length} absolutely-positioned element(s) escape their scroll container`);
};
const hostScrollY = (page) => page.evaluate(() => document.scrollingElement.scrollTop);
/** The nearest ancestor-or-self that scrolls on the given axis. */
const scrollerOf = (locator, axis = 'y') => locator.evaluateHandle((el, ax) => {
  for (let n = el; n; n = n.parentElement) {
    const o = getComputedStyle(n)[ax === 'y' ? 'overflowY' : 'overflowX'];
    if (o === 'auto' || o === 'scroll') return n;
  }
  return null;
}, axis);
/** The tallest scroller at or below `locator` (a panel whose scroller is an inner element). */
const innerScroller = (locator) => locator.evaluateHandle((root) => {
  let best = null;
  for (const n of [root, ...root.querySelectorAll('*')]) {
    const o = getComputedStyle(n).overflowY;
    if ((o === 'auto' || o === 'scroll') && (!best || n.clientHeight > best.clientHeight)) best = n;
  }
  return best;
});
const scrollInfo = (handle) => handle.evaluate((n) => ({ top: n.scrollTop, left: n.scrollLeft, canY: n.scrollHeight > n.clientHeight, canX: n.scrollWidth > n.clientWidth }));
/** Wheels over the centre of `locator`, five steps. */
async function wheelOver(page, locator, dx, dy) {
  await locator.scrollIntoViewIfNeeded().catch(() => {});
  const b = await locator.boundingBox();
  assert.ok(b, 'the wheel target has a box');
  await page.mouse.move(b.x + Math.min(b.width / 2, 100), b.y + b.height / 2);
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(dx, dy);
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(50);
}
/** The wheel must leave the document and the sidebar where they were. */
async function wheelStays(page, root, locator, label) {
  const before = await docState(root);
  await wheelOver(page, locator, 0, 400);
  const after = await docState(root);
  assert.equal(after.scrollY, 0, `${label}: the document did not scroll (${after.scrollY})`);
  assert.equal(after.asideTop, before.asideTop, `${label}: the sidebar stayed in place`);
}

const shotName = (...p) => path.join(outDir, `scroll-${p.join('-')}.png`);
let failures = 0;
const check = async (label, fn) => {
  try { await fn(); } catch (e) { failures++; console.log(`FAIL ${label}: ${e.message.split('\n')[0]}`); }
};

try {
  await withPage(async (page) => {
    const errors = watchErrors(page);
    for (const embed of ['top', 'iframe']) {
      for (const [vp, [w, h]] of Object.entries(VIEWPORTS)) {
        // The iframe embedding runs at the two full-size viewports only.
        if (embed === 'iframe' && vp !== 'desktop' && vp !== 'phone') continue;
        await page.setViewportSize({ width: w, height: h });
        await page.unrouteAll({ behavior: 'ignoreErrors' });

        // 1. Containment: the document has no scrollable overflow on any screen, so neither wheel nor touch can move the page.
        for (const [name, url] of Object.entries(SCREENS)) {
          await check(`1 ${embed} ${vp} ${name}`, async () => {
            await page.unrouteAll({ behavior: 'ignoreErrors' });
            const root = await open(page, embed, url);
            await settle(root);
            const s = await docState(root);
            console.log(`${embed} ${vp} ${name}: doc ${s.sh}/${s.ch} x ${s.sw}/${s.cw}`);
            assert.ok(s.sh <= s.ch, `document overflows vertically: scrollHeight ${s.sh} > clientHeight ${s.ch}`);
            assert.ok(s.sw <= s.cw, `document overflows horizontally: scrollWidth ${s.sw} > clientWidth ${s.cw}`);
            if (embed === 'iframe') assert.equal(await hostScrollY(page), 0, 'the host page did not scroll');
            // The sidebar itself has nothing to scroll at a full desktop height (short windows legitimately overflow it).
            if (vp === 'desktop' && s.ash !== null) assert.ok(s.ash <= s.ach, `the sidebar scrolls with empty space: scrollHeight ${s.ash} > clientHeight ${s.ach}`);
            // The rule behind the symptom: absolute content stays inside the scroller that holds it.
            await assertContained(root, `${name}`);
          });
        }

        // 1b. The same rule on every pane tab and thread filter (inactive panels are display: none, so each must be shown to be checked).
        for (const screen of ['overview', 'guided', 'compare 1..2']) {
          await check(`1b ${embed} ${vp} ${screen} tabs`, async () => {
            await page.unrouteAll({ behavior: 'ignoreErrors' });
            const root = await open(page, embed, SCREENS[screen]);
            await settle(root);
            for (const list of ['Review pane', 'Thread filter']) {
              const tabs = root.getByRole('tablist', { name: list }).first().getByRole('tab');
              for (let i = 0; i < await tabs.count(); i++) {
                const tab = tabs.nth(i);
                await tab.click();
                await assertContained(root, `${screen} / ${list} / ${(await tab.textContent()).trim()}`);
                if (list === 'Review pane' && /^Threads/.test(await tab.textContent())) {
                  const filters = root.getByRole('tablist', { name: 'Thread filter' }).getByRole('tab');
                  for (let j = 0; j < await filters.count(); j++) {
                    await filters.nth(j).click();
                    await assertContained(root, `${screen} / Threads / filter ${j}`);
                  }
                }
              }
            }
          });
        }

        // 2. Wheel outside a scroller (desktop): the page and the sidebar stay put.
        if (isDesktop(vp)) {
          await check(`2 ${embed} ${vp}`, async () => {
            await page.unrouteAll({ behavior: 'ignoreErrors' });
            let root = await open(page, embed, SCREENS['file c.js']);
            await settle(root);
            await wheelStays(page, root, root.getByRole('complementary').getByRole('heading').first(), 'over the sidebar header');
            await wheelStays(page, root, root.getByRole('tablist', { name: 'Review pane' }), 'over the pane tabs');
            const main = root.getByRole('main');
            const mb = await main.boundingBox();
            await page.mouse.move(mb.x + mb.width / 2, mb.y + mb.height - 15);
            const before = await docState(root);
            for (let i = 0; i < 5; i++) { await page.mouse.wheel(0, 400); await page.waitForTimeout(50); }
            const after = await docState(root);
            assert.equal(after.scrollY, 0, `empty space under c.js: the document did not scroll (${after.scrollY})`);
            assert.equal(after.asideTop, before.asideTop, 'empty space under c.js: the sidebar stayed in place');
            await page.unrouteAll({ behavior: 'ignoreErrors' });
            root = await open(page, embed, SCREENS.overview);
            await settle(root);
            await wheelStays(page, root, root.getByRole('main'), 'over the overview');
          });
        }

        // 3. Wheel over a diff: `main` scrolls, the document does not.
        if (vp === 'short' || (embed === 'iframe' && vp === 'desktop')) {
          await check(`3 ${embed} ${vp}`, async () => {
            await page.unrouteAll({ behavior: 'ignoreErrors' });
            const root = await open(page, embed, SCREENS['file a.js']);
            await settle(root);
            const grid = root.getByRole('grid').first();
            await grid.waitFor();
            const sc = await scrollerOf(grid);
            const pre = await scrollInfo(sc);
            if (vp === 'short') assert.ok(pre.canY, 'the diff pane overflows at this height');
            await wheelOver(page, grid, 0, 400);
            const after = await docState(root);
            assert.equal(after.scrollY, 0, 'the document did not scroll over the diff');
            if (pre.canY) assert.ok((await scrollInfo(sc)).top > 0, 'main scrolled over the diff');
          });
        }

        // 4. Every scroll region still scrolls (each guarded by a precondition so it cannot pass vacuously).
        if (embed === 'top' && vp === 'desktop') {
          await check('4 file tree', async () => {
            const root = await open(page, embed, SCREENS.overview);
            await settle(root);
            const panel = root.getByRole('tabpanel', { name: 'Files' });
            const sc = await scrollerOf(panel);
            assert.ok((await scrollInfo(sc)).canY, 'the file tree overflows');
            await wheelOver(page, panel, 0, 400);
            assert.ok((await scrollInfo(sc)).top > 0, 'the file tree scrolled');
          });
          await check('4 horizontal diff', async () => {
            const root = await open(page, embed, SCREENS['file wide.js']);
            await settle(root);
            const row = root.getByRole('row').filter({ hasText: '0123456789' }).first();
            await row.waitFor();
            const sc = await scrollerOf(row, 'x');
            assert.ok((await scrollInfo(sc)).canX, 'the long line overflows horizontally');
            await wheelOver(page, row, 400, 0);
            assert.ok((await scrollInfo(sc)).left > 0, 'the row scrolled sideways');
            assert.equal((await docState(root)).scrollX, 0, 'the document did not scroll sideways');
          });
        }
        if (embed === 'top' && vp === 'short') {
          await check('4 threads panel', async () => {
            const root = await open(page, embed, SCREENS.overview);
            await settle(root);
            await root.getByRole('tab', { name: /^Threads/ }).click();
            const panel = root.getByRole('tabpanel', { name: /^Threads/ }).first();
            const sc = await innerScroller(panel);
            assert.ok((await scrollInfo(sc)).canY, 'the thread list overflows');
            await wheelOver(page, sc.asElement(), 0, 400);
            assert.ok((await scrollInfo(sc)).top > 0, 'the thread list scrolled');
            assert.equal((await docState(root)).scrollY, 0, 'the document did not scroll');
          });
          // The review list and the inbox sit in the sidebar when no review is open; the short window makes them overflow.
          for (const [label, screen, tab] of [['review list', 'list', 'Checkout'], ['inbox', 'inbox', 'Inbox']]) {
            await check(`4 ${label}`, async () => {
              const root = await open(page, embed, SCREENS[screen]);
              await settle(root);
              const panel = root.getByRole('tabpanel', { name: tab });
              const sc = await innerScroller(panel);
              assert.ok((await scrollInfo(sc)).canY, `the ${label} overflows`);
              await wheelOver(page, sc.asElement(), 0, 400);
              assert.ok((await scrollInfo(sc)).top > 0, `the ${label} scrolled`);
              assert.equal((await docState(root)).scrollY, 0, 'the document did not scroll');
            });
          }
        }
        if (embed === 'top' && vp === 'phone') {
          await check('4 phone file list', async () => {
            const root = await open(page, embed, SCREENS.overview);
            await settle(root);
            const panel = root.getByRole('tabpanel', { name: 'Files' });
            const sc = await scrollerOf(panel);
            assert.ok((await scrollInfo(sc)).canY, 'the phone file list overflows');
            await wheelOver(page, panel, 0, 400);
            assert.ok((await scrollInfo(sc)).top > 0, 'the phone file list scrolled');
            assert.equal((await docState(root)).scrollY, 0, 'the document did not scroll');
          });
        }

        // The phone layout's own `main` scrolls the overview page (it has no inner scroller there).
        if (embed === 'top' && vp === 'phone') {
          await check('4 phone main', async () => {
            await page.unrouteAll({ behavior: 'ignoreErrors' });
            const root = await open(page, embed, SCREENS['overview page']);
            await settle(root);
            const main = root.getByRole('main');
            assert.ok(await main.evaluate((n) => n.scrollHeight > n.clientHeight), 'the phone main overflows');
            await wheelOver(page, main, 0, 400);
            assert.ok(await main.evaluate((n) => n.scrollTop > 0), 'the phone main scrolled');
            assert.equal((await docState(root)).scrollY, 0, 'the document did not scroll');
          });
        }

        // 5/6/7. A screenshot per viewport per embedding, after the wheel sequence above.
        await page.unrouteAll({ behavior: 'ignoreErrors' });
        const root = await open(page, embed, SCREENS.overview);
        await settle(root);
        await wheelOver(page, root.getByRole('main'), 0, 400);
        await page.screenshot({ path: shotName(embed, vp), animations: 'disabled' });
        console.log(`screenshot: ${shotName(embed, vp)}`);
      }
    }
    assert.deepEqual(errors, []);
  }, { headless: true });
  assert.equal(failures, 0, `${failures} scroll containment check(s) failed`);
  console.log('scroll ok');
} finally {
  await world.close();
}
