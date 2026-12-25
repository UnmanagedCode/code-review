// Layout checks that need a real engine (happy-dom has no layout): the review pane's tabs stay inside their row, a
// dialog's footer, focus and Close stay usable, a long thread place stays inside its card, a jumped-to card ends up centred,
// and the success badge is readable. Own seeded world.
// Run: node harness/playwright/layout.mjs   (needs `npm install` first, for frontend/dist)
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { textContrast } from './contrast.mjs';
import { BROWSER } from './resolve.mjs';
import { seed } from './seed.mjs';

const { withPage } = await import(BROWSER);
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });
const HOST_URLS = /pluginBridge\.js|pluginTheme\.css/;

const world = await seed();
const { range, guided, uncommitted } = world.ids;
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

const MAIN_SIZES = [[1280, 800], [1280, 400], [1280, 260], [390, 844], [320, 568], [390, 260]];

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

/** A dialog's footer and Close at the current size, at both ends of its scroll. */
async function assertDialog(page) {
  const dialog = page.getByRole('dialog');
  for (const end of ['top', 'bottom']) {
    const bad = await dialog.evaluate((d, at) => {
      d.scrollTop = at === 'top' ? 0 : d.scrollHeight;
      const box = (n) => n.getBoundingClientRect();
      const outer = box(d);
      const out = [];
      const buttons = [...d.querySelectorAll('[data-slot=dialog-footer] button')];
      if (!buttons.length) out.push('no footer button');
      for (const b of buttons) {
        const r = box(b);
        const inside = r.top >= Math.max(0, outer.top) - 0.5 && r.bottom <= Math.min(innerHeight, outer.bottom) + 0.5
          && r.left >= Math.max(0, outer.left) - 0.5 && r.right <= Math.min(innerWidth, outer.right) + 0.5;
        if (!inside) out.push(`footer button "${b.textContent.trim()}" out of sight (y ${Math.round(r.top)}..${Math.round(r.bottom)})`);
      }
      if (d.scrollWidth > d.clientWidth) out.push(`sideways overflow ${d.scrollWidth - d.clientWidth}px`);
      return out;
    }, end);
    assert.deepEqual(bad, [], `scrolled to the ${end}`);
  }
  await dialog.evaluate((d) => { d.scrollTop = 0; });
  const close = await dialog.locator(':scope > button').boundingBox();
  assert.ok(close.width >= 24 && close.height >= 24, `Close is ${close.width}×${close.height}`);
  const title = await dialog.locator('[data-slot=dialog-title]').boundingBox();
  const apart = title.x + title.width <= close.x || title.y >= close.y + close.height || title.y + title.height <= close.y;
  assert.ok(apart, 'Close is clear of the title');
}

/** Where the focused control sits against the dialog's visible top and its footer; null once it is clear of both. */
const hiddenFocus = (page) => page.evaluate(() => {
  const RING = 2;
  const el = document.activeElement;
  const dialog = el?.closest('[role=dialog]');
  if (!dialog) return 'focus is outside the dialog';
  const footer = dialog.querySelector('[data-slot=dialog-footer]');
  if (el === dialog || footer.contains(el)) return null;
  const [r, d, f] = [el, dialog, footer].map((n) => n.getBoundingClientRect());
  const top = Math.max(0, d.top + dialog.clientTop);
  const fits = r.height + 2 * RING <= f.top - top;
  // A control taller than the free space shows its top part.
  const lowest = fits ? r.bottom + RING : r.top + Math.min(24, r.height);
  if (r.top - RING >= top - 0.5 && lowest <= f.top + 0.5) return null;
  const name = el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.textContent.trim() || el.tagName;
  return `"${name.slice(0, 30)}" at y ${Math.round(r.top)}..${Math.round(r.bottom)}, visible ${Math.round(top)}..${Math.round(f.top)}`;
});

/** The focused control is clear on open, and after every Tab and Shift+Tab of a full lap each way. */
async function assertFocusClear(page) {
  const bad = new Set();
  const note = async (how) => { const at = await hiddenFocus(page); if (at) bad.add(`${how}: ${at}`); };
  await note('on open');
  const lap = await page.getByRole('dialog').evaluate((d) => d.querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]').length + 1);
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i < lap; i++) {
      await page.keyboard.press(key);
      await note(key);
    }
  }
  assert.deepEqual([...bad], []);
}

/** A stub cc bridge whose sends fail or never answer, which is what opens the delivery dialog; null is standalone. */
const stubBridge = (page, sends) => page.evaluate((kind) => {
  const sendPrompt = kind === 'fails' ? async () => ({ ok: false, code: 'SESSION_NOT_READY' }) : () => new Promise(() => {});
  window.ccBridge = { session: undefined, onSession: () => () => {}, openSession: async () => ({ ok: true }), sendPrompt, setChip: async () => ({ ok: true }) };
  if (kind === 'silent') {
    // The send deadline is shortened rather than waited out.
    const later = window.setTimeout.bind(window);
    window.setTimeout = (fn, ms, ...rest) => later(fn, ms === 25_000 ? 100 : ms, ...rest);
  }
}, sends);

// B. Every dialog footer button is in view, the focused control is clear of the footer, Close is large enough and clear
// of the title, nothing overflows sideways.
async function dialogs(page) {
  world.session('s-long', { worktree: 'feature', title: 'A very long session title that goes on and on and on forever' });
  for (const id of [range, uncommitted]) await world.call('PATCH', `reviews/${id}`, { recipient: 's-long' });
  // Openers are clicked through the DOM: the dialog opens at the size under test, where an opener can be out of sight.
  const press = async (name) => {
    const button = page.getByRole('button', { name });
    await button.waitFor();
    await button.dispatchEvent('click');
  };
  const recap = () => page.getByRole('list', { name: 'What this round sends' }).waitFor();
  const submit = async () => { await press('Submit round'); await recap(); };
  const deliver = async (sends, button, outcome) => {
    if (sends) await stubBridge(page, sends);
    await submit();
    await press(button);
    await page.getByRole('dialog').getByText(outcome).waitFor();
  };
  const DIALOGS = {
    'new-review': [q({}), async () => {
      await press('New review');
      await page.getByRole('radiogroup', { name: 'What to review' }).waitFor();
    }],
    // With a bridge, so the footer carries the long "Send to" button.
    recap: [q({ review: range }), async () => { await stubBridge(page, 'fails'); await submit(); }],
    'recap-uncommitted': [q({ review: uncommitted }), async () => { await press('Request review'); await recap(); }],
    recipient: [q({ review: range }), async () => {
      await press(/^Recipient:/);
      await page.getByRole('dialog').getByLabel('Session').waitFor();
    }],
    'failed-send': [q({ review: range }), () => deliver('fails', /^Send to/, /busy or switching models/)],
    'manual-send': [q({ review: range }), () => deliver(null, 'Compose prompt', /No cc connection here/)],
    'timed-out-send': [q({ review: range }), () => deliver('silent', /^Send to/, /didn’t answer/)],
  };
  for (const [w, h] of MAIN_SIZES) {
    for (const [name, [url, openDialog]] of Object.entries(DIALOGS)) {
      await check(`B ${name} ${w}x${h}`, async () => {
        await page.setViewportSize({ width: w, height: h });
        await page.goto(url);
        await openDialog();
        await page.waitForTimeout(250); // the dialog's enter animation
        await shot(page, `dialog-${name}-${w}x${h}`);
        await check(`B focus ${name} ${w}x${h}`, () => assertFocusClear(page));
        await assertDialog(page);
      });
    }
  }
  // Focus that needs no help leaves the scroll alone: a click on the visible part of a control the footer overlaps, and
  // a control already clear.
  await check('B no needless scroll', async () => {
    await page.setViewportSize({ width: 390, height: 260 });
    await page.goto(DIALOGS.recap[0]);
    await DIALOGS.recap[1]();
    await page.waitForTimeout(250);
    const dialog = page.getByRole('dialog');
    const note = page.getByLabel('Overall note');
    const at = await note.evaluate((el) => {
      const d = el.closest('[role=dialog]');
      const footer = () => d.querySelector('[data-slot=dialog-footer]').getBoundingClientRect().top;
      d.scrollTop += el.getBoundingClientRect().top - (footer() - 12);
      return { x: el.getBoundingClientRect().left + 20, y: footer() - 6, scroll: d.scrollTop };
    });
    await page.mouse.click(at.x, at.y);
    assert.ok(await note.evaluate((el) => el === document.activeElement), 'the click reached the note');
    assert.equal(await dialog.evaluate((d) => d.scrollTop), at.scroll, 'a click scrolled the dialog');
    const clear = await dialog.evaluate((d) => {
      d.scrollTop = 0;
      d.querySelector(':scope > button').focus({ preventScroll: true });
      return d.scrollTop;
    });
    assert.equal(clear, 0, 'focusing a clear control scrolled the dialog');
  });
  for (const id of [range, uncommitted]) await world.call('PATCH', `reviews/${id}`, { recipient: 's-author' });
}

// C. A long thread place stays inside its card, and the thread list does not scroll sideways.
async function place(page) {
  const file = await world.longPath();
  const { thread } = await world.call('POST', `reviews/${range}/threads`, { anchor: { kind: 'lines', file, side: 'new', startLine: 1, endLine: 1 }, kind: 'comment', body: 'A thread on a long path.' });
  for (const pane of [384, 288]) {
    await check(`C place pane-${pane}`, async () => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openWithPane(page, q({ review: range, view: 'threads', file, side: 'new', thread: thread.id }), pane);
      const panel = page.getByRole('tabpanel', { name: /^Threads/ }).first();
      const link = panel.getByRole('button', { name: new RegExp(`${path.basename(file)} · L1`) });
      await link.waitFor();
      await shot(page, `place-pane-${pane}`);
      const out = await link.evaluate((el) => {
        const [a, b] = [el.getBoundingClientRect(), el.closest('article').getBoundingClientRect()];
        const bad = a.left >= b.left - 0.5 && a.right <= b.right + 0.5 ? [] : [`link ends at x=${Math.round(a.right)}, card at ${Math.round(b.right)}`];
        for (let n = el; n; n = n.parentElement) {
          if (['auto', 'scroll'].includes(getComputedStyle(n).overflowY) && n.scrollWidth > n.clientWidth) bad.push(`list scrolls sideways by ${n.scrollWidth - n.clientWidth}px`);
        }
        return bad;
      });
      assert.deepEqual(out, []);
    });
  }
}

// D. A cold link to a thread ends with its card centred, though context opens above it after the first scroll. Scroll
// anchoring can hide a miss, so every case also runs without it.
async function landing() {
  const big = await world.bigFile();
  const ids = {};
  for (const line of [900, 1005, 11005]) {
    ids[line] = (await world.call('POST', `reviews/${big}/threads`, { anchor: { kind: 'lines', file: 'big.js', side: 'new', startLine: line, endLine: line }, kind: 'comment', body: `On line ${line}.` })).thread.id;
  }
  const NO_ANCHOR = () => document.addEventListener('DOMContentLoaded', () => {
    document.head.appendChild(Object.assign(document.createElement('style'), { textContent: '* { overflow-anchor: none !important }' }));
  });
  for (const anchoring of [true, false]) {
    await run(async (page) => {
      for (const [w, h] of [[1280, 800], [1280, 340], [390, 844]]) {
        for (const line of [1005, 11005]) {
          const label = `${line}-${w}x${h}${anchoring ? '' : '-no-anchor'}`;
          await check(`D landing ${label}`, async () => {
            await page.setViewportSize({ width: w, height: h });
            await page.goto(q({ worktree: 'big', review: big, file: 'big.js', side: 'new', thread: ids[line] }));
            const card = page.getByRole('main').locator('article', { hasText: `On line ${line}.` });
            await card.waitFor();
            await page.locator('[data-cell="new:900"]').waitFor({ state: 'attached' });
            await page.waitForTimeout(1000);
            await shot(page, `landing-${label}`);
            const at = await card.evaluate((el) => {
              const main = el.closest('main');
              const [r, m] = [el.getBoundingClientRect(), main.getBoundingClientRect()];
              return {
                off: Math.round(r.top + r.height / 2 - (m.top + m.height / 2)),
                atEnd: main.scrollHeight - main.clientHeight - main.scrollTop <= 1,
                visible: r.top >= m.top && r.bottom <= m.bottom,
              };
            });
            // Line 11005 is near the end of the file: where `main` cannot scroll far enough to centre its card, the card
            // is below centre, wholly visible, with `main` at its end.
            const atLimit = line === 11005 && at.atEnd && at.off > 0 && at.visible;
            assert.ok(Math.abs(at.off) <= 2 || atLimit, `card is ${at.off}px off-centre`);
          });
        }
      }
    }, anchoring ? undefined : NO_ANCHOR);
  }
}

// E. The success badge reads at AA on a card in both themes.
async function contrast(page) {
  for (const scheme of ['light', 'dark']) {
    await check(`E badge ${scheme}`, async () => {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(q({ review: range, file: 'a.js' }));
      const badge = page.getByRole('button', { name: /^@@.*accepted$/ }).locator('[data-slot=badge]').filter({ hasText: 'accepted' });
      await badge.waitFor();
      await shot(page, `badge-${scheme}`);
      const ratio = await textContrast(badge);
      console.log(`success badge contrast (${scheme}): ${ratio}`);
      assert.ok(ratio >= 4.5, `${ratio}:1, below 4.5:1`);
    });
  }
}

try {
  await run(async (page) => {
    await tabs(page);
    await contrast(page);
  });
  await run(dialogs);
  await run(place);
  await landing();
  assert.equal(failures, 0, `${failures} layout check(s) failed`);
  console.log('layout ok');
} finally {
  await world.close();
}
