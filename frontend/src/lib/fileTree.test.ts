import { expect, test } from 'vitest';
import { fileState } from '@/test/fixtures';
import { buildTree, treeOrder } from './fileTree';

test('files nest by directory, directories first, with totals rolled up', () => {
  const tree = buildTree([
    fileState({ path: 'src/b.ts', additions: 3, deletions: 1, unread: 1, threads: { open: 2, resolved: 0, outdated: 0 } }),
    fileState({ path: 'README.md', additions: 1, deletions: 0 }),
    fileState({ path: 'src/lib/c.ts', additions: 5, deletions: 5, threads: { open: 1, resolved: 1, outdated: 1 } }),
  ]);
  expect(tree.children.map((c) => c.name)).toEqual(['src', 'README.md']);
  const src = tree.children[0];
  expect(src.children.map((c) => c.name)).toEqual(['lib', 'b.ts']);
  expect(src.totals).toMatchObject({ files: 2, additions: 8, deletions: 6, open: 3, resolved: 1, outdated: 1, unread: 1 });
  expect(tree.totals.files).toBe(3);
  expect(src.children[1].file?.path).toBe('src/b.ts');
});

// Invariant: a submodule's reference row leads its own files, in the tree and in the order the file stepper walks; other files still follow every directory.
test('a file named like a sibling directory sits directly before it', () => {
  const files = ['libs/zoo/z.c', 'libs/foo/src/a.c', 'libs/foo', 'libs/a.txt', 'libs/bar/b.c'].map((path) => fileState({ path }));
  expect(treeOrder(files).map((f) => f.path)).toEqual(['libs/bar/b.c', 'libs/foo', 'libs/foo/src/a.c', 'libs/zoo/z.c', 'libs/a.txt']);
});
