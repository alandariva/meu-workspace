// Project membership in the renderer (same rule as src/main/projects.js): a session
// belongs to the deepest project folder that contains its working directory.

const WIN = navigator.userAgent.includes('Windows');

export function folderKey(p) {
  if (!p) return '';
  let k = String(p).replace(/[\\/]+$/, '');
  if (WIN) k = k.replace(/\//g, '\\').toLowerCase();
  return k || (WIN ? '\\' : '/'); // the POSIX root '/' would otherwise become ''
}

export function inFolder(folder, cwd) {
  const a = folderKey(folder);
  const b = folderKey(cwd);
  const sep = WIN ? '\\' : '/';
  return !!a && !!b && (b === a || b.startsWith(a.endsWith(sep) ? a : a + sep));
}

// The folder a session belongs to: where it was asked for. A session in a git worktree works in a
// folder beside the repository, but belongs to the repository folder it was started from.
export function homeOf(meta) {
  return meta?.worktree?.from || meta?.cwd || '';
}

export function projectFor(cwd, projects) {
  let best = null;
  for (const p of projects || []) if (inFolder(p.path, cwd) && (!best || folderKey(p.path).length > folderKey(best.path).length)) best = p;
  return best;
}

// { byProject: Map<projectId, meta[]>, orphans: meta[] } — sessions sorted by recent activity.
export function groupSessions(projects, metas) {
  const byProject = new Map((projects || []).map((p) => [p.id, []]));
  const orphans = [];
  for (const m of metas || []) {
    const p = projectFor(homeOf(m), projects);
    if (p) byProject.get(p.id).push(m); else orphans.push(m);
  }
  const recent = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0);
  for (const list of byProject.values()) list.sort(recent);
  orphans.sort(recent);
  return { byProject, orphans };
}

// `p` after the folder `from` moved to `to` (same rule as src/main/projects.js); null when not inside it.
export function remapPath(p, from, to) {
  if (!p || !from || !to || !inFolder(from, p)) return null;
  const rest = String(p).slice(String(from).replace(/[\\/]+$/, '').length).replace(/^[\\/]+/, '');
  const base = String(to).replace(/[\\/]+$/, '');
  return rest ? base + (WIN ? '\\' : '/') + (WIN ? rest.replace(/\//g, '\\') : rest) : base;
}

// A sidebar group shows by default the sessions active in the last 24 h, or the 3 most recent when
// there are fewer; keep(meta) is shown anyway (the open session, one at work). The rest stays behind
// the group's "+". list: newest first. { shown, hidden }, both in the order of the list.
export const RECENT_MS = 24 * 60 * 60 * 1000;
export const MIN_SHOWN = 3;
export function recentSplit(list, { now, recency, keep = () => false, windowMs = RECENT_MS, min = MIN_SHOWN }) {
  const shown = [];
  const hidden = [];
  (list || []).forEach((m, i) => {
    if (i < min || now - recency(m) <= windowMs || keep(m)) shown.push(m);
    else hidden.push(m);
  });
  return { shown, hidden };
}

// Path of a session folder relative to its project ("" when it is the project folder).
export function relativeTo(folder, cwd) {
  if (!inFolder(folder, cwd)) return cwd || '';
  const rest = String(cwd).slice(String(folder).replace(/[\\/]+$/, '').length).replace(/^[\\/]+/, '');
  return rest.replace(/\\/g, '/');
}
