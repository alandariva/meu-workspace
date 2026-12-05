// Ordering of projects in the sidebar: by the latest event of any of their sessions, or by name.
import { homeOf, projectFor } from './projects.js';

// Latest activity per project id: the newest of each session's last live event (when the
// session is loaded in this window) and its saved updatedAt; projects without sessions use createdAt.
export function projectActivity(projects, metas, states) {
  const at = new Map((projects || []).map((p) => [p.id, 0]));
  for (const m of metas || []) {
    const p = projectFor(homeOf(m), projects);
    if (!p) continue;
    const t = Math.max(m.updatedAt || 0, states?.get(m.id)?.lastEventAt || 0);
    if (t > at.get(p.id)) at.set(p.id, t);
  }
  for (const p of projects || []) if (!at.get(p.id)) at.set(p.id, p.createdAt || 0);
  return at;
}

// mode: 'activity' (most recent first) | 'name'. Pinned projects always come first.
export function sortProjects(projects, mode, activity) {
  const byName = (a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' });
  return [...(projects || [])].sort((a, b) => {
    if (!!b.pinned - !!a.pinned) return !!b.pinned - !!a.pinned;
    if (mode === 'activity') return (activity.get(b.id) || 0) - (activity.get(a.id) || 0) || byName(a, b);
    return byName(a, b);
  });
}
