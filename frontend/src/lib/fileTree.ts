import type { FileState } from './types';

export interface Totals { files: number; additions: number; deletions: number; open: number; resolved: number; outdated: number; unread: number; hunks: number }
export interface TreeNode { name: string; path: string; file?: FileState; children: TreeNode[]; totals: Totals }

const zero = (): Totals => ({ files: 0, additions: 0, deletions: 0, open: 0, resolved: 0, outdated: 0, unread: 0, hunks: 0 });
function add(t: Totals, f: FileState): void {
  t.files++; t.additions += f.additions; t.deletions += f.deletions; t.unread += f.unread; t.hunks += f.hunks;
  t.open += f.threads.open; t.resolved += f.threads.resolved; t.outdated += f.threads.outdated;
}

/** What a submodule's reference row says when its `submoduleNote` stands in for the submodule's files. */
export const contentsNotShown = (note: string) => `Submodule contents not shown: ${note}`;

/**
 * Nested directory tree of the files, directories first then files by name, with totals rolled up. A file with the name of
 * a sibling directory (a submodule's reference row beside its files) sits directly before that directory.
 */
export function buildTree(files: FileState[]): TreeNode {
  const root: TreeNode = { name: '', path: '', children: [], totals: zero() };
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    add(node.totals, f);
    parts.forEach((name, i) => {
      const path = parts.slice(0, i + 1).join('/');
      let child = node.children.find((c) => c.name === name && (i < parts.length - 1) === !c.file);
      if (!child) {
        child = { name, path, children: [], totals: zero() };
        node.children.push(child);
      }
      if (i === parts.length - 1) child.file = f;
      add(child.totals, f);
      node = child;
    });
  }
  const sort = (n: TreeNode) => {
    const dirs = new Set(n.children.filter((c) => !c.file).map((c) => c.name));
    n.children.sort((a, b) => Number(!dirs.has(a.name)) - Number(!dirs.has(b.name)) || a.name.localeCompare(b.name) || Number(!a.file) - Number(!b.file));
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

/** The files in the order the tree shows them: depth-first, in `buildTree`'s order. */
export function treeOrder(files: FileState[]): FileState[] {
  const out: FileState[] = [];
  const walk = (n: TreeNode) => { for (const c of n.children) { if (c.file) out.push(c.file); walk(c); } };
  walk(buildTree(files));
  return out;
}
