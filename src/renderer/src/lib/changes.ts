// How the uncommitted changes are shown: which files count, how they group by folder and in
// what order. Pure functions over what git reports, so the node tests can run them.
import type { GitFile, GitFileStatus, GitStatus } from '../store/types';

type Repo = Extract<GitStatus, { repo: true }>;

export interface ChangeFile extends GitFile {
  name: string;
  /** Folder shown as the group header, relative to the scope ('' = the scope's own root). */
  dir: string;
}
export interface ChangeGroup { dir: string; files: ChangeFile[] }
export interface ChangeView {
  conflicts: ChangeFile[];
  groups: ChangeGroup[];
  /** Lock files, builds and dependencies: collapsed and left out of the totals. */
  generated: ChangeFile[];
  totals: { files: number; added: number; deleted: number };
  /** The files in the totals, by what happened to them. */
  counts: Record<GitFileStatus, number>;
  /** Changes of the repository outside the session's folder (0 when showing the whole repository). */
  outside: number;
  /** Files in the order shown: what the diff tab's arrows walk through. */
  order: ChangeFile[];
  /** The largest change among the listed files, for the size bars. */
  largest: number;
}

const LOCK_FILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'cargo.lock', 'poetry.lock', 'uv.lock', 'composer.lock', 'gemfile.lock', 'go.sum', 'packages-lock.json']);
const GENERATED_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', '__pycache__', '.next', '.nuxt']);

export function isGenerated(path: string): boolean {
  const parts = path.split('/');
  const name = parts[parts.length - 1].toLowerCase();
  return LOCK_FILES.has(name) || /\.min\.(js|css)$|\.(js|css)\.map$|\.tsbuildinfo$/.test(name) || parts.slice(0, -1).some((p) => GENERATED_DIRS.has(p));
}

const size = (f: GitFile) => f.added + f.deleted;
const byText = (a: string, b: string) => a.localeCompare(b, 'pt-BR');
const bySize = (a: ChangeFile, b: ChangeFile) => size(b) - size(a) || byText(a.path, b.path);

export function buildChanges(status: Repo, wholeRepo: boolean): ChangeView {
  const prefix = wholeRepo ? '' : status.prefix;
  const inScope = (f: GitFile) => !prefix || f.path.startsWith(prefix) || !!f.from?.startsWith(prefix);
  const files: ChangeFile[] = status.files.filter(inScope).map((f) => {
    // Renamed out of the folder: its new place is shown from the repository root.
    const rel = prefix && f.path.startsWith(prefix) ? f.path.slice(prefix.length) : f.path;
    const cut = rel.lastIndexOf('/');
    return { ...f, name: rel.slice(cut + 1), dir: cut < 0 ? '' : rel.slice(0, cut) };
  });
  const conflicts = files.filter((f) => f.status === 'conflict').sort(bySize);
  const rest = files.filter((f) => f.status !== 'conflict');
  const generated = rest.filter((f) => isGenerated(f.path)).sort(bySize);
  const main = rest.filter((f) => !isGenerated(f.path));
  const byDir = new Map<string, ChangeFile[]>();
  for (const f of main) {
    const list = byDir.get(f.dir);
    if (list) list.push(f); else byDir.set(f.dir, [f]);
  }
  const groups = [...byDir].map(([dir, list]) => ({ dir, files: list.sort(bySize) })).sort((a, b) => byText(a.dir, b.dir));
  const counted = [...conflicts, ...main];
  const counts: Record<GitFileStatus, number> = { conflict: 0, modified: 0, new: 0, deleted: 0, renamed: 0 };
  for (const f of counted) counts[f.status]++;
  return {
    counts,
    conflicts,
    groups,
    generated,
    totals: { files: counted.length, added: counted.reduce((n, f) => n + f.added, 0), deleted: counted.reduce((n, f) => n + f.deleted, 0) },
    outside: status.files.length - files.length,
    order: [...conflicts, ...groups.flatMap((g) => g.files), ...generated],
    largest: counted.reduce((n, f) => Math.max(n, size(f)), 0),
  };
}

/** Squares of a file's size bar: how many are added, removed and empty (of `total`). */
export function sizeBar(added: number, deleted: number, largest: number, total = 5) {
  const n = added + deleted;
  if (!n) return { add: 0, del: 0, empty: total };
  // Square root: a small change next to a huge one still gets a visible square or two.
  const filled = Math.min(total, Math.max(1, Math.round(total * Math.sqrt(n / Math.max(largest, n)))));
  let add = Math.round((filled * added) / n);
  if (added && !add) add = 1;
  if (deleted && add === filled && filled > 1) add = filled - 1;
  return { add, del: filled - add, empty: total - filled };
}

/** How a file is cited in a message: relative to the session's folder, else the full path. */
export function citePath(status: Repo, path: string): string {
  if (!status.prefix) return path;
  if (path.startsWith(status.prefix)) return path.slice(status.prefix.length);
  return `${status.root.replace(/\\/g, '/').replace(/\/$/, '')}/${path}`;
}

/** Absolute path of a repository file, with the separator the repository root uses. */
export function absPath(root: string, path: string): string {
  const sep = root.includes('\\') ? '\\' : '/';
  return `${root.replace(/[\\/]$/, '')}${sep}${path.split('/').join(sep)}`;
}
