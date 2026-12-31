// Submodule check: a submodule's reference row sits directly above the folder of its files, which open and take a line comment and a
// verdict; without its contents the row and its diff say why. Uncommitted edits inside show as the changed files alone, and a
// comment on one follows its line.
// Own seeded world (seed.mjs). Run: CC_PROJECTS_ROOT=<root> node harness/playwright/submodules.mjs   (needs `npm install` first, for frontend/dist)
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER } from './resolve.mjs';
import { seed } from './seed.mjs';
import { lines } from '../../tests/_git.js';

const { withPage } = await import(BROWSER);
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'out');
mkdirSync(outDir, { recursive: true });
const HOST_URLS = /pluginBridge\.js|pluginTheme\.css/;
const EDITED = lines(20, 'a').replace('a3\n', 'a3 edited\n');
const ACCEPTED_SUMMARY = /^@@.*accepted$/;

const world = await seed();

function watchErrors(page) {
  const errors = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !HOST_URLS.test(m.text()) && !/^Failed to load resource/.test(m.text())) errors.push(m.text());
  });
  page.on('response', (r) => { if (r.status() >= 400 && !HOST_URLS.test(r.url())) errors.push(`${r.status()} ${r.url()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

await withPage(async (_page, { browser }) => {
  const submodules = await world.submodules();
  const submoduleUrl = (review, worktree, file) => `${world.url}/?${new URLSearchParams({ project: 'app', worktree, review, ...(file ? { file } : {}) })}`;
  for (const [vp, viewport] of Object.entries({ desktop: { width: 1280, height: 800 }, phone: { width: 390, height: 844 } })) {
    for (const scheme of ['light', 'dark']) {
      const ctx = await browser.newContext({ viewport, colorScheme: scheme });
      const page = await ctx.newPage();
      const errors = watchErrors(page);
      const label = `submodule/${vp}/${scheme}`;
      const shot = (name) => page.screenshot({ path: path.join(outDir, `submodule-${name}-${vp}-${scheme}.png`), animations: 'disabled' });
      const nav = page.locator('nav[aria-label="Files"]');

      await page.goto(submoduleUrl(submodules.moved, 'submodule'));
      await nav.locator('a[title="libs/foo/src/a.c"]').waitFor();
      const rows = await nav.locator('li > a, li > button').evaluateAll((els) => els.map((e) => e.title || e.textContent.trim()));
      console.log(`${label}: rows ${rows.join(' | ')}`);
      assert.deepEqual(rows, ['libs/', 'libs/foo', 'foo/', 'src/', 'libs/foo/src/a.c', 'libs/foo/src/new.c', 'libs/zed.txt'], `${label}: the reference row sits directly above its folder`);
      assert.equal(await nav.getByRole('img', { name: /Submodule contents not shown/ }).count(), 0, `${label}: no note on a readable submodule`);
      await shot('tree');

      await nav.locator('a[title="libs/foo/src/a.c"]').click();
      await page.getByRole('grid', { name: 'Changes in libs/foo/src/a.c' }).getByText('a3 edited').waitFor();
      const verdict = page.getByRole('group', { name: 'Hunk verdict' }).first();
      const message = `Checked on ${vp} ${scheme}`;
      await page.locator('[data-cell="new:3"]').click();
      const composer = page.getByRole('form', { name: /^Comment on/ });
      await composer.getByRole('textbox', { name: 'Message' }).fill(message);
      await composer.getByRole('button', { name: 'Post' }).click();
      await page.getByRole('article', { name: 'comment thread' }).filter({ hasText: message }).waitFor();
      await verdict.getByRole('button', { name: 'Accept', exact: true }).click();
      const summary = page.getByRole('button', { name: ACCEPTED_SUMMARY }).first(); // an accepted hunk collapses
      await summary.waitFor();
      await shot('file');
      await summary.click();
      const stored = (await world.call('GET', `reviews/${submodules.moved}`)).files.find((f) => f.path === 'libs/foo/src/a.c');
      assert.equal(stored.verdicts.accepted, 1, `${label}: the verdict was stored`);
      await verdict.getByRole('button', { name: 'Clear' }).click(); // undecided again for the next configuration
      await verdict.getByRole('button', { name: 'Accept', exact: true }).waitFor();

      submodules.editDirty('src/a.c', EDITED);
      await page.goto(submoduleUrl(submodules.dirty, 'submodule-dirty'));
      await nav.locator('a[title="libs/foo/src/new.c"]').waitFor();
      const dirtyRows = await nav.locator('li > a, li > button').evaluateAll((els) => els.map((e) => e.title || e.textContent.trim()));
      console.log(`${label}: dirty rows ${dirtyRows.join(' | ')}`);
      assert.ok(!dirtyRows.includes('libs/foo'), `${label}: no reference row for a submodule that did not move`);
      assert.deepEqual(dirtyRows.filter((r) => !r.endsWith('/')), ['libs/foo/src/a.c', 'libs/foo/src/new.c', 'libs/zed.txt']);
      await shot('dirty-tree');
      await nav.locator('a[title="libs/foo/src/a.c"]').click();
      await page.getByRole('grid', { name: 'Changes in libs/foo/src/a.c' }).getByText('a3 edited').waitFor();
      await page.locator('[data-cell="new:3"]').click();
      const dirtyMessage = `Uncommitted on ${vp} ${scheme}`;
      await composer.getByRole('textbox', { name: 'Message' }).fill(dirtyMessage);
      await composer.getByRole('button', { name: 'Post' }).click();
      await page.getByRole('article', { name: 'comment thread' }).filter({ hasText: dirtyMessage }).waitFor();
      submodules.editDirty('src/a.c', `top\n${EDITED}`);
      await page.reload();
      await page.getByRole('grid', { name: 'Changes in libs/foo/src/a.c' }).getByText('top', { exact: true }).waitFor();
      await page.getByRole('article', { name: 'comment thread' }).filter({ hasText: dirtyMessage }).waitFor();
      const followed = (await world.call('GET', `reviews/${submodules.dirty}/diff?file=libs/foo/src/a.c`)).files[0].threads.find((t) => t.messages[0].body === dirtyMessage);
      assert.equal(followed.anchor.startLine, 4, `${label}: the comment followed its line`);
      await shot('dirty-file');

      await page.goto(submoduleUrl(submodules.missing, 'submodule-missing'));
      const note = /^Submodule contents not shown: a commit the reference names is not in the local copy of the submodule$/;
      await nav.getByRole('img', { name: note }).waitFor();
      await shot('missing-tree');
      await nav.locator('a[title="libs/foo"]').click();
      await page.locator('p').filter({ hasText: note }).waitFor();
      await page.getByRole('grid', { name: 'Changes in libs/foo' }).getByText('Subproject commit bbbb').waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${label}: the page does not scroll sideways`);
      await shot('missing-file');
      assert.deepEqual(errors, [], label);
      await ctx.close();
    }
  }
}, { headless: true });
await world.close();
console.log('submodules: ok');
