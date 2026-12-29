// Visual check of the UI: seeds one world (seed.mjs), then screenshots each screen in light and dark at desktop and
// phone width, and fails on console errors other than the two host URLs that 404 outside cc.
// Run: node harness/playwright/snap.mjs   (needs `npm install` first, for frontend/dist)
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER } from './resolve.mjs';
import { overviewStates, seed } from './seed.mjs';

const { withPage } = await import(BROWSER);

const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });

const HOST_URLS = /pluginBridge\.js|pluginTheme\.css/;
const VIEWPORTS = { desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } };

const world = await seed();
const { range, uncommitted, conducted, syntax, guided } = world.ids;
const q = (o) => `${world.url}/?${new URLSearchParams({ project: 'app', worktree: 'feature', ...o })}`;
// Threads on a whole file (a text one and the binary one) and on the review itself; snap only, so golden's counts stay seed.mjs's.
await world.call('POST', `reviews/${range}/threads`, { anchor: { kind: 'file', file: 'c.js' }, kind: 'finding', severity: 'minor', body: 'This file needs a header comment explaining **why** the extra lines exist.' });
await world.call('POST', `reviews/${range}/threads`, { anchor: { kind: 'file', file: 'logo.bin' }, kind: 'question', body: 'Is this logo final?' });
await world.call('POST', `reviews/${range}/threads`, { anchor: { kind: 'review' }, kind: 'question', body: 'Is the overall split into a.js and c.js right?' });
// Every thread state on the range review (needs you, will be sent, waiting on agent, verify), for the overview and strip shots.
const { ping } = await overviewStates(world);
await world.idle(); // a 30-day-old review: the inbox lists it under Stale
await world.aged('Last week idea', 3, 'br-feature'); // a commit review 3 days old: it lands in Needs you for its undecided hunk (a REST-created review counts as seen), under an earlier date divider than the today rows; the 'at least two dividers' check below depends on that commit still having a pending hunk
// Two branches rewritten under their range reviews; the reads follow one (synced notice) and block the other (banner).
const rewritten = await world.rewrites();
for (const id of Object.values(rewritten)) await world.call('GET', `reviews/${id}`);
try {
  await withPage(async (page) => {
    const errors = [];
    let systemDown = false; // while the fake system is down, its 502 refusals are the expected answers
    // Chromium words a failed load as a generic "Failed to load resource" line with no URL, so judge failures by response URL.
    page.on('console', (m) => {
      if (m.type() === 'error' && !HOST_URLS.test(m.text()) && !/^Failed to load resource/.test(m.text())) errors.push(m.text());
    });
    page.on('response', (r) => {
      if (r.status() >= 400 && !HOST_URLS.test(r.url()) && !(systemDown && r.status() === 502)) errors.push(`${r.status()} ${r.url()}`);
    });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

    for (const scheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const [vp, size] of Object.entries(VIEWPORTS)) {
        await page.setViewportSize(size);
        const shot = async (name) => {
          const file = path.join(outDir, `${name}-${scheme}-${vp}.png`);
          await page.screenshot({ path: file, animations: 'disabled' });
          console.log(`screenshot: ${file}`);
        };
        const open = async (url, ready) => { await page.goto(url); await ready.first().waitFor(); };

        // Standalone, the page lands on the inbox (not the empty project picker).
        await open(world.url, page.getByRole('region', { name: 'Inbox' }).getByText('Feature work'));
        const dark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
        if (dark !== (scheme === 'dark')) throw new Error(`${scheme}: html.dark is ${dark}`);

        await open(q({}), page.getByText('Feature work'));
        await shot('review-list');

        await open(q({ view: 'inbox' }), page.getByRole('region', { name: 'Inbox' }).getByText('Feature work'));
        const needsRegion = page.getByRole('region', { name: 'Inbox' }).getByRole('region', { name: /^Needs you/ });
        await needsRegion.getByRole('heading', { level: 3, name: 'Today' }).waitFor(); // date dividers in Needs you
        if (await needsRegion.getByRole('heading', { level: 3 }).count() < 2) throw new Error('Needs you shows fewer than two date dividers');
        await shot('inbox'); // every open review, in triage sections: both turn states, the main checkout's row among the worktree's
        if (vp === 'desktop') {
          await page.getByText(/reviews? needs? you$/).waitFor();
          const top = await page.getByRole('region', { name: 'Inbox' }).getByRole('region', { name: /^Needs you/ }).getByRole('link').first().locator('span.truncate').first().textContent();
          await page.getByRole('link', { name: `Start with “${top}”` }).waitFor(); // Start with opens the top Needs-you row
          await shot('inbox-overview'); // the centre with no review open: what needs you, and a way in (the top Needs-you row)
        }
        const staleRows = page.getByRole('region', { name: 'Inbox' }).getByRole('region', { name: /^Stale/ });
        await staleRows.getByRole('button', { name: /^Stale/ }).click();
        await staleRows.getByText('Old idea').scrollIntoViewIfNeeded();
        if (await staleRows.getByRole('heading', { level: 3 }).count()) throw new Error('Stale shows date dividers');
        await shot('inbox-stale'); // the Stale section opened: its rows say why (idle 30 d)

        await open(q({ view: 'new' }), page.getByRole('dialog'));
        await page.getByRole('radio', { name: /main/ }).first().waitFor();
        await shot('new-review');

        // A fresh agent event just before the overview loads, so its "since you last looked" feed has one item whatever came before.
        await ping(`Looked again (${scheme} ${vp}).`);
        await open(q({ review: range }), page.getByRole('link', { name: /a\.js/ }));
        if (vp === 'desktop') await page.getByRole('heading', { name: /^What the agent did/ }).waitFor();
        await page.getByRole('region', { name: 'Review progress' }).waitFor();
        await shot('review-overview'); // desktop: the overview beside the pane; phone: the pane with the progress strip
        if (vp === 'phone') {
          await ping(`Looked again, phone overview (${scheme}).`);
          await open(q({ review: range, view: 'overview' }), page.getByRole('heading', { name: /^What the agent did/ }));
          await shot('overview');
        } else {
          await open(q({ review: uncommitted }), page.getByRole('heading', { name: /^Needs you/ }));
          await shot('overview-uncommitted');
        }
        await open(q({ review: range, view: 'threads', need: 'needs-you' }), page.getByText(/^Showing: Needs you/));
        await page.getByRole('tabpanel').getByRole('button', { name: /: .+ — / }).first().waitFor();
        await shot('threads-need-you');

        await open(q({ review: range, file: 'a.js' }), page.getByRole('grid'));
        await page.getByRole('article').first().waitFor();
        await shot('diff');

        // Hunk verdicts: the seeded rejected hunk shows its chip with Clear; expand the accepted one for its chip.
        const accepted = page.getByRole('button', { name: /^@@.*accepted$/ });
        if (await accepted.count()) await accepted.click();
        await page.getByRole('group', { name: 'Hunk verdict' }).first().waitFor();
        await shot('hunkbar-states');

        // The file tree: Needs me on and one file marked viewed (a phone shows the pane when no file is open).
        await open(q({ review: range }), page.getByRole('searchbox', { name: 'Filter files' }));
        const viewedBox = page.getByRole('checkbox', { name: 'Viewed c.js' });
        await viewedBox.check();
        await page.getByText(/^1 of \d+ viewed$/).waitFor();
        await page.getByRole('button', { name: /^Needs me/ }).click();
        await page.getByText(/^Showing \d+ of \d+ files/).waitFor();
        await shot('tree-filtered');
        await page.getByRole('button', { name: 'Clear filter' }).click();
        await viewedBox.uncheck(); // later shots keep the seeded world
        await page.getByText(/^0 of \d+ viewed$/).waitFor();

        // The Threads pane: compact rows in state sections, the routed thread opened as a card.
        const { openThreads } = await world.call('GET', `reviews/${range}`);
        // A phone shows the pane or the diff, never both: its routed card is the review's own thread, which needs no file.
        const routed = openThreads.find((t) => (vp === 'desktop' ? t.anchor.kind === 'lines' && t.anchor.file === 'a.js' : t.anchor.kind === 'review'));
        await open(q({ review: range, ...(vp === 'desktop' ? { file: 'a.js' } : {}), thread: routed.id, view: 'threads' }), page.getByRole('tabpanel', { name: /^Threads/ }).getByRole('article'));
        await shot('threads-compact');

        if (vp === 'desktop') {
          // Split needs a 36rem diff pane; at 1280px the default 384px side pane leaves room, but shoot it at 1100px,
          // the narrowest common desktop width that still gets split.
          await page.setViewportSize({ width: 1100, height: 800 });
          await open(q({ review: range, file: 'a.js' }), page.getByRole('grid'));
          await page.getByRole('group', { name: 'Diff view' }).getByRole('button', { name: 'Split' }).click();
          await page.getByRole('button', { name: /^@@.*accepted$/ }).waitFor();
          await shot('diff-split-collapsed'); // the seeded accepted hunk, collapsed
          await page.getByRole('button', { name: /^@@.*accepted$/ }).click();
          await page.locator('[data-cell="new:6"]').waitFor();
          await shot('diff-split');
          // Rounds 1 → 2 compared, in the split view just chosen: round 1's threads on the left, round 2's on the right.
          await open(q({ review: range, compare: '1..2', file: 'a.js' }), page.locator('[role=row].grid'));
          await page.locator('[role=rowgroup] article').first().waitFor();
          await shot('diff-compare');
          await page.getByRole('group', { name: 'Diff view' }).getByRole('button', { name: 'Inline' }).click();
          await page.setViewportSize(size);
          await open(q({ review: range, file: 'a.js' }), page.getByRole('grid'));
          await page.getByRole('tablist', { name: 'Review pane' }).getByRole('tab', { name: /^Threads/ }).click();
        } else {
          // A phone shows the pane or the diff: the Threads tab is the pane's, so open it without a file.
          await open(q({ review: range, view: 'threads' }), page.getByRole('tab', { name: /Outdated/ }));
        }
        await page.getByRole('tab', { name: /^All/ }).click();
        await page.getByRole('tabpanel').getByRole('button', { name: /: .+ — / }).first().waitFor();
        await shot('threads-all');
        await page.getByRole('tabpanel').getByLabel('Owner').selectOption('agents');
        await shot('threads-owner-agents');
        await page.getByRole('tabpanel').getByLabel('Owner').selectOption('all');
        await page.getByRole('tab', { name: /Outdated/ }).click();
        await page.getByRole('tabpanel').getByRole('button', { name: /^outdated: / }).first().waitFor();
        await shot('threads-outdated');
        await page.getByRole('tab', { name: /^Review/ }).click();
        await page.getByRole('tabpanel').getByRole('button', { name: /: .+ — / }).first().waitFor();
        await shot('threads-review');

        await open(q({ review: range, file: 'c.js' }), page.getByRole('region', { name: 'File threads' }).getByRole('article'));
        await shot('file-threads');

        // History: the rounds newest first, the current round's commits under it.
        await open(q({ review: range, view: 'history' }), page.getByRole('navigation', { name: 'History' }).getByRole('link', { name: /^[0-9a-f]{7} / }));
        await shot('history');

        // Round 1 of the range review, read-only: the banner, then a.js with the question that is outdated now.
        await open(q({ review: range, round: '1' }), page.getByRole('button', { name: 'Back to current round' }));
        await page.getByRole('link', { name: /a\.js/ }).first().waitFor();
        await shot('round-1-overview');
        await open(q({ review: range, round: '1', file: 'a.js' }), page.getByRole('grid'));
        await page.getByRole('article').first().waitFor();
        await shot('round-1-diff');
        if (vp === 'phone') {
          await open(q({ review: range, compare: '1..2', file: 'a.js' }), page.getByRole('grid'));
          await page.locator('[role=rowgroup] article').first().waitFor();
          await shot('diff-compare'); // inline: one combined diff
        }

        // Syntax highlighting and word emphasis (the syntax review's hl.ts); split at the 1100px desktop that still gets it.
        const syntaxFile = q({ worktree: 'syntax', review: syntax, file: 'hl.ts' });
        await open(syntaxFile, page.getByRole('grid').locator('[data-token]'));
        await shot('diff-syntax');
        if (vp === 'desktop') {
          await page.setViewportSize({ width: 1100, height: 800 });
          await open(syntaxFile, page.getByRole('grid').locator('[data-token]'));
          await page.getByRole('group', { name: 'Diff view' }).getByRole('button', { name: 'Split' }).click();
          await page.locator('[role=row].grid').first().waitFor();
          await shot('diff-syntax-split');
          await page.getByRole('group', { name: 'Diff view' }).getByRole('button', { name: 'Inline' }).click();
          await page.setViewportSize(size);
        }

        // Guided review: the pane's step list beside step 1 (a phone shows the step on its own, and its list on a screen of its own).
        const guidedStep = page.getByRole('heading', { name: 'Rename the starting values', level: 2 });
        await open(q({ worktree: 'guided', review: guided, view: 'guided', step: 'g1' }), guidedStep);
        // A step's file bars start collapsed; expand both so the screenshot shows the hunks (golden's fileBar / expandFile).
        const fileBar = (path) => page.getByRole('region', { name: path }).getByRole('button', { name: new RegExp(`^${path.replace('.', '\\.')}`) });
        for (const path of ['g1.js', 'g2.js']) {
          const bar = fileBar(path);
          assert.equal(await bar.getAttribute('aria-expanded'), 'false', `${path} starts collapsed`);
          await bar.click();
          await page.getByRole('region', { name: path }).getByRole('grid').first().waitFor();
        }
        await shot('guided');
        if (vp === 'phone') {
          await open(q({ worktree: 'guided', review: guided, view: 'guided' }), page.getByRole('navigation', { name: 'Steps' }));
          await shot('guided-steps');
        }

        if (vp === 'phone') {
          // Long lines wrap on a phone, with narrow gutters, instead of clipping.
          await open(q({ review: range, file: 'wide.js' }), page.getByRole('grid'));
          await shot('diff-phone-wrap');
        }

        await open(q({ review: range, file: 'logo.bin' }), page.getByText('Binary file changed'));
        await shot('binary-file');

        await open(q({ review: range }), page.getByRole('button', { name: 'Submit round' }));
        // The recap, with a long recipient session title (the worst case for the primary button).
        const LONG_TITLE = 'A very long session title that goes on and on and on forever';
        world.session('s-long', { worktree: 'feature', title: LONG_TITLE });
        await world.call('PATCH', `reviews/${range}`, { recipient: 's-long' });
        await open(q({ review: range }), page.getByRole('button', { name: 'Submit round' }));
        await page.getByRole('button', { name: 'Submit round' }).click();
        const dialog = page.getByRole('dialog');
        await page.getByRole('list', { name: 'What this round sends' }).waitFor();
        const note = Array.from({ length: 20 }, (_, i) => `Note line ${i + 1}`).join('\n');
        await page.getByLabel('Overall note').fill(note);
        await shot('submit-recap');
        await page.getByRole('button', { name: /Preview the prompt/ }).click();
        const preview = page.getByLabel('Prompt preview');
        await preview.waitFor();
        await page.getByText(/Reviewer note \[t\d+\]/).waitFor();
        await shot('submit-recap-preview');
        // No sideways overflow in the dialog or the preview; the note stays capped; the primary can be reached; on a wide
        // dialog the hint, Cancel and the primary share one row.
        const check = async (label) => {
          const fits = await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth);
          const previewFits = await preview.evaluate((p) => p.scrollWidth <= p.clientWidth);
          const primary = dialog.getByRole('button', { name: /^(Send to|Compose prompt)/ });
          await primary.scrollIntoViewIfNeeded();
          const noteHeight = (await page.getByLabel('Overall note').boundingBox()).height;
          if (!fits || !previewFits || !(await primary.isVisible()) || noteHeight > 200) throw new Error(`${scheme} ${label}: recap overflows (dialog ${fits}, preview ${previewFits}, note ${noteHeight}px)`);
          if (page.viewportSize().width >= 640) {
            const mid = async (loc) => { const b = await loc.boundingBox(); return b.y + b.height / 2; };
            const ys = [await mid(dialog.getByText(/^Delivery shows up/)), await mid(dialog.getByRole('button', { name: 'Cancel' })), await mid(primary)];
            const hintWidth = (await dialog.getByText(/^Delivery shows up/).boundingBox()).width;
            if (hintWidth < 150) throw new Error(`${scheme} ${label}: footer hint squeezed to ${hintWidth}px`);
            if (Math.max(...ys) - Math.min(...ys) > 24) throw new Error(`${scheme} ${label}: footer wraps (${ys.join(', ')})`);
          }
        };
        await check(`${vp} ${size.width}`);
        if (vp === 'phone') { await page.setViewportSize({ width: 320, height: 844 }); await check('320'); await shot('submit-recap-320'); }
        else { await page.setViewportSize({ width: 768, height: 800 }); await check('768'); }
        await page.setViewportSize(size);
        await page.getByRole('button', { name: 'Cancel' }).click(); // nothing composed: later shots keep the seeded world
        // With a cc bridge the primary reads "Send to <long title>": it must truncate, not overflow.
        await page.evaluate(() => { window.ccBridge = { session: undefined, onSession: () => () => {}, openSession: async () => ({ ok: true }), sendPrompt: async () => ({ ok: true }) }; });
        await page.getByRole('button', { name: 'Submit round' }).click();
        await page.getByRole('list', { name: 'What this round sends' }).waitFor();
        await dialog.getByRole('button', { name: /^Send to/ }).waitFor();
        await page.getByLabel('Overall note').fill(note);
        await page.getByRole('button', { name: /Preview the prompt/ }).click();
        await preview.waitFor();
        await check(`bridge ${vp} ${size.width}`);
        if (vp === 'phone') { await page.setViewportSize({ width: 320, height: 844 }); await check('bridge 320'); await shot('submit-recap-bridge-320'); }
        else { await page.setViewportSize({ width: 768, height: 800 }); await check('bridge 768'); await shot('submit-recap-bridge-768'); }
        await page.setViewportSize(size);
        await page.getByRole('button', { name: 'Cancel' }).click();
        await page.evaluate(() => { delete window.ccBridge; });
        await world.call('PATCH', `reviews/${range}`, { recipient: 's-author' });

        await open(q({ review: conducted }), page.getByText('Author: s-author'));
        await shot('conducted-header'); // recipient = the conductor, author = the worker

        await open(q({ review: uncommitted, file: 'a.js' }), page.getByRole('grid'));
        await page.getByRole('article').first().waitFor();
        await shot('uncommitted');

        // A rebased branch: the review followed it to round 2 and says so (counts, the remapped base).
        await open(q({ worktree: 'synced', review: rewritten.synced }), page.getByRole('alert', { name: 'Branch synced' }));
        await shot('sync-notice');
        // A rewrite whose base commit has no counterpart: the review stays on round 1 and the banner says why.
        await open(q({ worktree: 'blocked', review: rewritten.blocked }), page.getByRole('alert', { name: 'Sync not followed' }));
        await shot('sync-blocked');

        // The project's System is down: the review still opens, showing why its diff is unavailable.
        await page.goto('about:blank'); // nothing of the previous page is still loading
        world.systemDown(true);
        systemDown = true;
        try {
          await open(q({ review: range }), page.getByText(/system is unreachable/));
          await shot('system-down');
          await page.goto('about:blank');
        } finally {
          world.systemDown(false);
          systemDown = false;
        }
      }
    }
    if (errors.length) throw new Error(`unexpected console errors:\n${errors.join('\n')}`);
  }, { headless: true, viewport: VIEWPORTS.desktop });
} finally {
  await world.close();
}
