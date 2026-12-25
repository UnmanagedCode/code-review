// Layout checks that need a real engine (happy-dom has no layout): the review pane's tabs stay inside their row. Own
// seeded world.
// Run: node harness/playwright/layout.mjs   (needs `npm install` first, for frontend/dist)
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER } from './resolve.mjs';
import { seed } from './seed.mjs';

const { withPage } = await import(BROWSER);
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });
const HOST_URLS = /pluginBridge\.js|pluginTheme\.css/;

const world = await seed();
const { range, guided } = world.ids;
const q = (o) => `${world.url}/?${new URLSearchParams({ project: 'app', worktree: 'feature', ...o })}`;

function watchErrors(page) {
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !HOST_URLS.test(m.text()) && !/^Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('response', (r) => { if (r.status() >= 400 && !HOST_URLS.test(r.url())) errors.push(`${r.status()} ${r.url()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

let failures = 0;
const check = async (label, fn) => {
  try { await fn(); } catch (e) { failures++; console.log(`FAIL ${label}: ${e.message.split('\n')[0]}`); }
};
const shot = async (page, name) => {
  const file = path.join(outDir, `layout-${name}.png`);
  await page.screenshot({ path: file, animations: 'disabled' });
  console.log(`screenshot: ${file}`);
};
const run = (fn, init) => withPage(async (page) => {
  const errors = watchErrors(page);
  if (init) await page.addInitScript(init);
  await fn(page);
  await check('page errors', () => assert.deepEqual(errors, []));
}, { headless: true, viewport: { width: 1280, height: 800 } });

/** The stored side pane width is read at load, so it is set on the origin and the page loaded again. */
async function openWithPane(page, url, pane) {
  await page.goto(url);
  await page.evaluate((w) => localStorage.setItem('code-review:sidePaneWidth', String(w)), pane);
  await page.reload();
}

// A. Every pane tab lies inside the tab row, and the row inside its pane.
async function tabs(page) {
  const url = q({ worktree: 'guided', review: guided });
  const cases = [...[390, 320, 240].map((w) => ({ w, pane: null })), ...[384, 288].map((pane) => ({ w: 1280, pane }))];
  for (const { w, pane } of cases) {
    const label = pane ? `pane-${pane}` : `phone-${w}`;
    await check(`A tabs ${label}`, async () => {
      await page.setViewportSize({ width: w, height: 800 });
      if (pane) await openWithPane(page, url, pane);
      else await page.goto(url);
      const list = page.getByRole('tablist', { name: 'Review pane' });
      await list.getByRole('tab', { name: 'History' }).waitFor();
      await shot(page, `tabs-${label}`);
      const out = await list.evaluate((el) => {
        const box = (n) => n.getBoundingClientRect();
        const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
        const bad = [...el.querySelectorAll('[role=tab]')].filter((t) => !inside(box(t), box(el))).map((t) => `tab ${t.textContent.trim()} at x=${Math.round(box(t).left)}`);
        if (!inside(box(el), box(el.parentElement))) bad.push(`row ${Math.round(box(el).left)}..${Math.round(box(el).right)} outside its pane`);
        return bad;
      });
      assert.deepEqual(out, []);
    });
  }
}

try {
  await run(async (page) => {
    await tabs(page);
  });
  assert.equal(failures, 0, `${failures} layout check(s) failed`);
  console.log('layout ok');
} finally {
  await world.close();
}
