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

// The project of a session; one created without a folder has none, wherever the app keeps its folder.
export function projectOf(meta, projects) {
  return meta?.noProject ? null : projectFor(homeOf(meta), projects);
}

// { byProject: Map<projectId, meta[]>, orphans: meta[] } — sessions sorted by recent activity.
export function groupSessions(projects, metas) {
  const byProject = new Map((projects || []).map((p) => [p.id, []]));
  const orphans = [];
  for (const m of metas || []) {
    const p = projectOf(m, projects);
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

// Subagents of a project, for the sidebar tree: delegated agents are sessions of their own
// (meta.delegation, wherever their folder belongs), native CLI subagents live inside the
// session that spawned them (states: the loaded session states, a Map or a plain record).
// running counts what is working now (delegated: starting/running/waiting; native: pending/
// running/waiting); total counts everything recorded there. Archived sessions are out, like
// in the tree itself.
export const DELEGATION_ACTIVE_STATUSES = new Set(['starting', 'running', 'waiting']);
export const NATIVE_SUBAGENT_ACTIVE_STATUSES = new Set(['pending', 'running', 'waiting']);

function emptyCounts() {
  return { running: 0, total: 0, delegatedRunning: 0, delegatedTotal: 0, nativeRunning: 0, nativeTotal: 0 };
}

/** Subagents of each session itself: the native ones inside it, plus -- for a delegated
 * worker -- itself counted as one delegated subagent of its coordinator. */
export function sessionSubagentCounts(metas, states) {
  const out = new Map();
  const stateOf = (id) => (states?.get ? states.get(id) : states?.[id]);
  for (const m of metas || []) {
    const c = emptyCounts();
    if (m.delegation) {
      c.delegatedTotal++; c.total++;
      if (DELEGATION_ACTIVE_STATUSES.has(m.delegation.status)) { c.delegatedRunning++; c.running++; }
    }
    for (const a of stateOf(m.id)?.subagents || []) {
      c.nativeTotal++; c.total++;
      if (NATIVE_SUBAGENT_ACTIVE_STATUSES.has(a.status)) { c.nativeRunning++; c.running++; }
    }
    out.set(m.id, c);
  }
  return out;
}

export function subagentCountsByProject(projects, metas, states) {
  const out = new Map((projects || []).map((p) => [p.id, emptyCounts()]));
  const perSession = sessionSubagentCounts(metas, states);
  for (const m of metas || []) {
    if (m.archivedAt) continue;
    const p = projectOf(m, projects);
    if (!p) continue;
    const c = out.get(p.id);
    const s = perSession.get(m.id);
    c.running += s.running; c.total += s.total;
    c.delegatedRunning += s.delegatedRunning; c.delegatedTotal += s.delegatedTotal;
    c.nativeRunning += s.nativeRunning; c.nativeTotal += s.nativeTotal;
  }
  return out;
}

/** Delegated children per coordinator session (archived workers out): parentId -> counts. */
export function delegatedChildCounts(metas) {
  const out = new Map();
  for (const m of metas || []) {
    const parent = m.delegation?.parentId;
    if (!parent || m.archivedAt) continue;
    let c = out.get(parent);
    if (!c) out.set(parent, (c = emptyCounts()));
    c.delegatedTotal++; c.total++;
    if (DELEGATION_ACTIVE_STATUSES.has(m.delegation.status)) { c.delegatedRunning++; c.running++; }
  }
  return out;
}

// Whether a project group starts open in the tree. Closed by hand wins, then open by hand;
// otherwise a project with subagents starts collapsed and any other starts open.
export function resolveProjectOpen(id, counts, expanded, collapsed) {
  if ((collapsed || []).includes(id)) return false;
  if ((expanded || []).includes(id)) return true;
  return !(counts && counts.total > 0);
}

// The persisted-by-hand lists: expandedProjects are the projects opened by hand,
// collapsedProjects the ones closed by hand. Older settings only kept expandedProjects
// (every open project, defaults included): migrate by treating only the missing ones as
// closed by hand and letting the rest follow the default above, instead of freezing
// "everything open" forever. collapsedProjects present (even empty) means already migrated.
export function initialTreeLists(settings, projects) {
  if (settings?.collapsedProjects !== undefined) {
    return { expanded: settings.expandedProjects || [], collapsed: settings.collapsedProjects || [] };
  }
  const legacy = settings?.expandedProjects;
  if (!Array.isArray(legacy)) return { expanded: [], collapsed: [] };
  return { expanded: [], collapsed: (projects || []).filter((p) => !legacy.includes(p.id)).map((p) => p.id) };
}

// Same defaults one level down: a session with subagents starts collapsed in the tree
// (its delegated workers hide under it); the by-hand lists win over the default.
// 'total' counts every subagent recorded for the session (delegated children + native).
export function resolveSessionOpen(id, total, expanded, collapsed) {
  if ((collapsed || []).includes(id)) return false;
  if ((expanded || []).includes(id)) return true;
  return !(total > 0);
}

export function initialSessionTreeLists(settings) {
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  return { expandedSessions: list(settings?.expandedSessions), collapsedSessions: list(settings?.collapsedSessions) };
}

/**
 * Rows of one group with the delegated workers nested under their coordinator. A session
 * with subagents (by 'counts': parentId -> totals) starts collapsed; a worker that must
 * stay visible ('keepIds': the open session, one needing the user or unread) reopens its
 * coordinator instead of vanishing under it -- unless closed by hand. 'shownIds' is the
 * set the caller actually rendered (recent split per top-level); workers outside it are
 * 'hiddenKids' of their coordinator, behind its own '+' row, not the project one.
 */
export function sessionsTreeRows(list, opts = {}) {
  const { expanded = [], collapsed = [], counts, keepIds, shownIds } = opts || {};
  const hasShownIds = !!shownIds;
  const shown = new Set((list || []).map((m) => m.id));
  const byId = new Map((list || []).map((m) => [m.id, m]));
  // One level deep: only the workers of a top-level session nest under it; a worker of a
  // worker (should not happen) stays a normal top-level row instead of vanishing.
  const isNestedKid = (m) => {
    const p = m.delegation?.parentId;
    if (!p || !shown.has(p)) return false;
    const parent = byId.get(p);
    return !(parent?.delegation?.parentId && shown.has(parent.delegation.parentId));
  };
  const under = new Map();
  for (const m of list || []) {
    if (!isNestedKid(m)) continue;
    const p = m.delegation.parentId;
    under.set(p, [...(under.get(p) || []), m]);
  }
  const out = [];
  for (const m of list || []) {
    if (isNestedKid(m)) continue;
    const kids = under.get(m.id) || [];
    const c = counts?.get ? counts.get(m.id) : undefined;
    const delegatedTotal = c ? c.delegatedTotal : kids.length;
    const collapsible = delegatedTotal > 0 || kids.length > 0;
    let open;
    if (collapsible) {
      open = resolveSessionOpen(m.id, c ? c.total : kids.length, expanded, collapsed);
      // A subagent that must stay visible (open, needing the user or unread) reopens its
      // coordinator -- unless the user closed it by hand just now (collapsed wins over keep).
      const byHand = (collapsed || []).includes(m.id);
      if (!open && !byHand && keepIds && kids.some((k) => keepIds.has(k.id))) open = true;
    }
    const hiddenKids = hasShownIds ? delegatedTotal - kids.length : 0;
    out.push({ m, nested: false, open, collapsible, kidCount: kids.length, hiddenKids });
    if (open) for (const w of kids) out.push({ m: w, nested: true, open: undefined, collapsible: false, kidCount: 0, hiddenKids: 0 });
  }
  return out;
}
