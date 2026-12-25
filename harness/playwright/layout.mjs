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
      const body = d.querySelector('[data-slot=dialog-body]') ?? d;
      body.scrollTop = at === 'top' ? 0 : body.scrollHeight;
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
      for (const n of new Set([d, body])) if (n.scrollWidth > n.clientWidth) out.push(`sideways overflow ${n.scrollWidth - n.clientWidth}px`);
      body.scrollTop = 0;
      return out;
    }, end);
    assert.deepEqual(bad, [], `scrolled to the ${end}`);
  }
  const close = await dialog.locator('button:has(> svg.lucide-x)').boundingBox();
  assert.ok(close.width >= 24 && close.height >= 24, `Close is ${close.width}×${close.height}`);
  const title = await dialog.locator('[data-slot=dialog-title]').boundingBox();
  const apart = title.x + title.width <= close.x || title.y >= close.y + close.height || title.y + title.height <= close.y;
  assert.ok(apart, 'Close is clear of the title');
}

/**
 * The focused control against what can show it: the dialog's scrolling body, or the dialog for a footer button.
 * `prevTop` is the body's scroll before the focus moved. Answers its index among the dialog's tab stops and its name,
 * `hidden` when its top and ring are not in view, and `needless` when the body scrolled although it was in view.
 */
const focusState = (page, prevTop) => page.evaluate((before) => {
  const RING = 2;
  const el = document.activeElement;
  const dialog = el?.closest('[role=dialog]');
  if (!dialog) return { index: -1, name: 'outside', hidden: 'focus is outside the dialog' };
  const body = dialog.querySelector('[data-slot=dialog-body]') ?? dialog;
  const footer = dialog.querySelector('[data-slot=dialog-footer]');
  const stops = [...dialog.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')]
    .filter((n) => n.tabIndex >= 0 && !n.disabled && n.getAttribute('role') !== 'radiogroup' && n.checkVisibility());
  const name = el.getAttribute('aria-label') || el.labels?.[0]?.textContent || el.textContent.trim() || el.tagName;
  const state = { index: stops.indexOf(el), name, scrollTop: body.scrollTop, hidden: null, needless: null };
  if (el === dialog) return state;
  const r = el.getBoundingClientRect();
  const inBody = body.contains(el) && !footer.contains(el);
  const view = (inBody ? body : dialog).getBoundingClientRect();
  const top = Math.max(0, view.top);
  const bottom = Math.min(innerHeight, view.bottom, footer.contains(el) ? Infinity : footer.getBoundingClientRect().top);
  const fits = r.height + 2 * RING <= bottom - top;
  // A control taller than the free space shows its top part.
  const lowest = fits ? r.bottom + RING : r.top + Math.min(24, r.height);
  if (r.top - RING < top - 0.5 || lowest > bottom + 0.5) state.hidden = `"${name.slice(0, 30)}" at y ${Math.round(r.top)}..${Math.round(r.bottom)}, visible ${Math.round(top)}..${Math.round(bottom)}`;
  const moved = body.scrollTop - before;
  if (inBody && moved && r.top + moved - 2 * RING >= top && r.bottom + moved + 2 * RING <= bottom) state.needless = `"${name.slice(0, 30)}" was in view, yet the dialog scrolled ${Math.round(moved)}px`;
  return state;
}, prevTop);

/** Tab stops of the open dialog, as `focusState` indexes them. */
const tabStops = (page) => page.getByRole('dialog').evaluate((d) => [...d.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')]
  .filter((n) => n.tabIndex >= 0 && !n.disabled && n.getAttribute('role') !== 'radiogroup' && n.checkVisibility())
  .map((n) => n.getAttribute('aria-label') || n.labels?.[0]?.textContent || n.textContent.trim() || n.tagName));

/**
 * The focused control is in view on open and through a full lap of Tab and of Shift+Tab, each lap reaching every tab stop
 * (`inBody` names the ones that must be among them), and the dialog never scrolls for a control already in view.
 * `noWrap`: the Shift+Tab lap runs from the last tab stop back to the first, without the wrap past it.
 */
async function assertFocusClear(page, inBody, noWrap = false) {
  const bad = new Set();
  const stops = await tabStops(page);
  for (const want of inBody) assert.ok(stops.some((n) => n.includes(want)), `no tab stop "${want}" among ${stops.join(' | ')}`);
  let at = await focusState(page, 0);
  const note = (how) => { for (const problem of [at.hidden, at.needless]) if (problem) bad.add(`${how}: ${problem}`); };
  note('on open');
  const press = async (key) => {
    await page.keyboard.press(key);
    at = await focusState(page, at.scrollTop);
    note(key);
  };
  const lap = async (key, presses, start) => {
    const visited = new Set(start);
    for (let i = 0; i < presses; i++) {
      await press(key);
      visited.add(at.index);
    }
    const missed = stops.filter((_, i) => !visited.has(i));
    if (missed.length) bad.add(`${key} lap missed ${missed.join(' | ')}`);
  };
  await lap('Tab', stops.length + 1);
  if (noWrap) {
    for (let i = 0; i < stops.length && at.index !== stops.length - 1; i++) await press('Tab');
    await lap('Shift+Tab', stops.length - 1, [at.index]);
  } else await lap('Shift+Tab', stops.length + 1);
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

// B. Every dialog footer button is in view, the focused control is in view and nothing of it behind the footer, Close is
// large enough and clear of the title, nothing overflows sideways.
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
  /** The recap with its rows arriving after the dialog has taken focus. */
  const slowRecap = async () => {
    const preview = /\/submissions\/preview/;
    await page.route(preview, async (route) => {
      await new Promise((r) => setTimeout(r, 700));
      await route.continue();
    });
    await press('Request review');
    await page.getByRole('dialog').waitFor();
    await page.waitForTimeout(250);
    const early = await focusState(page, 0);
    assert.equal(early.hidden, null, `before the recap loads: ${early.hidden}`);
    await recap();
    await page.unroute(preview);
  };
  // Each: the page, how to open it, and the body controls a Tab lap must reach.
  const DIALOGS = {
    // Its first tab stop is a radio group, which Shift+Tab does not wrap past (Radix, inside the focus trap).
    'new-review': [q({}), async () => {
      await press('New review');
      await page.getByRole('radiogroup', { name: 'What to review' }).waitFor();
    }, ['Range', 'Title', 'Recipient session'], true],
    // With a bridge, so the footer carries the long "Send to" button.
    recap: [q({ review: range }), async () => { await stubBridge(page, 'fails'); await submit(); }, ['Change recipient', 'Overall note', 'Preview the prompt']],
    'recap-uncommitted': [q({ review: uncommitted }), slowRecap, ['Change recipient', 'Overall note', 'Preview the prompt']],
    recipient: [q({ review: range }), async () => {
      await press(/^Recipient:/);
      await page.getByRole('dialog').getByLabel('Session').waitFor();
    }, ['Session']],
    'failed-send': [q({ review: range }), () => deliver('fails', /^Send to/, /busy or switching models/), ['Prompt']],
    'manual-send': [q({ review: range }), () => deliver(null, 'Compose prompt', /No cc connection here/), ['Prompt']],
    'timed-out-send': [q({ review: range }), () => deliver('silent', /^Send to/, /didn’t answer/), ['Prompt']],
  };
  const open = async (name, width, height) => {
    const [url, openDialog] = DIALOGS[name];
    await page.setViewportSize({ width, height });
    await page.goto(url);
    await openDialog();
    await page.waitForTimeout(250); // the dialog's enter animation
  };
  for (const [w, h] of MAIN_SIZES) {
    for (const [name, [, , inBody, noWrap]] of Object.entries(DIALOGS)) {
      await check(`B ${name} ${w}x${h}`, async () => {
        await open(name, w, h);
        await shot(page, `dialog-${name}-${w}x${h}`);
        await check(`B focus ${name} ${w}x${h}`, () => assertFocusClear(page, inBody, noWrap));
        await assertDialog(page);
      });
    }
  }
  // After a resize the focused control may be scrolled out of view, but is never behind the footer.
  for (const name of Object.keys(DIALOGS)) {
    await check(`B resize ${name}`, async () => {
      await open(name, 390, 844);
      await page.setViewportSize({ width: 390, height: 260 });
      await page.waitForTimeout(400); // the dialog transitions to its new size
      const behind = await page.evaluate(() => {
        const el = document.activeElement;
        const d = el.closest('[role=dialog]');
        const footer = d.querySelector('[data-slot=dialog-footer]');
        if (el === d || footer.contains(el)) return null;
        const r = el.getBoundingClientRect();
        const shownTo = Math.min(r.bottom, (d.querySelector('[data-slot=dialog-body]') ?? d).getBoundingClientRect().bottom);
        const f = footer.getBoundingClientRect();
        return shownTo > f.top + 0.5 && r.top < f.bottom ? `focused control at y ${Math.round(r.top)}..${Math.round(r.bottom)} is behind the footer at ${Math.round(f.top)}` : null;
      });
      assert.equal(behind, null);
      await assertDialog(page);
    });
  }
  // A click on a control that is only partly in view lands where it was aimed: nothing scrolls it from under the pointer.
  for (const [label, target] of [['note', () => page.getByLabel('Overall note')], ['preview button', () => page.getByRole('button', { name: /^Preview the prompt/ })]]) {
    await check(`B click on a partly visible ${label}`, async () => {
      await open('recap', 390, 260);
      const control = target();
      const at = await control.evaluate((el) => {
        const d = el.closest('[role=dialog]');
        const body = d.querySelector('[data-slot=dialog-body]') ?? d;
        const edge = () => Math.min(body.getBoundingClientRect().bottom, d.querySelector('[data-slot=dialog-footer]').getBoundingClientRect().top);
        body.scrollTop += el.getBoundingClientRect().top - (edge() - 12);
        return { x: el.getBoundingClientRect().left + 20, y: edge() - 6, scroll: body.scrollTop };
      });
      await page.mouse.click(at.x, at.y);
      assert.ok(await control.evaluate((el) => el === document.activeElement), 'the click reached the control');
      if (label === 'preview button') assert.equal(await control.getAttribute('aria-expanded'), 'true', 'the click was not lost');
      const scroll = await control.evaluate((el) => (el.closest('[data-slot=dialog-body]') ?? el.closest('[role=dialog]')).scrollTop);
      assert.equal(scroll, at.scroll, 'a click scrolled the dialog');
    });
  }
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
