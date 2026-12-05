// What a session wants from the user ("precisa de você" / "não lida") and the order of the
// sidebar's "Atividade" list. Plain functions over plain data (tested in test/attention.test.mjs).

const cut = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

/** A pending permission as a kind ('approval' | 'question') and a short call to action. */
export function permissionText(p) {
  if (p.permKind === 'question' || p.permKind === 'elicitation' || p.permKind === 'url') return { kind: 'question', text: 'responder pergunta' };
  const what = p.permKind === 'plan' ? 'plano' : p.permKind === 'command' ? 'comando' : p.permKind === 'patch' ? 'alteração' : p.permKind === 'permissions' ? 'permissões' : p.toolName || 'ferramenta';
  return { kind: 'approval', text: `aprovar ${what}` };
}

/**
 * permission: the first pending permission; ui: an interface the agent waits on; unseen: the
 * session finished or failed while the user was elsewhere. Waiting for the user wins.
 * Returns { kind: 'approval' | 'question' | 'error' | 'done', text, ts } or null.
 */
export function attentionOf({ permission, ui, unseen } = {}) {
  if (permission) return { ...permissionText(permission), ts: permission.ts || 0 };
  if (ui) return { kind: 'question', text: 'responder pergunta', ts: ui.ts || 0 };
  if (unseen?.kind === 'error') return { kind: 'error', text: unseen.detail ? `erro: ${cut(unseen.detail, 80)}` : 'erro, não visto', ts: unseen.ts || 0 };
  if (unseen) return { kind: 'done', text: 'terminou, não visto', ts: unseen.ts || 0 };
  return null;
}

/** "Precisa de você": the agent is blocked on the user (an approval or an answer). */
export const needsYou = (a) => !!a && (a.kind === 'approval' || a.kind === 'question');

/** How many need the user and how many are only unread, over a list of attentions (nulls skipped). */
export function attentionCounts(list) {
  let needs = 0;
  let unread = 0;
  for (const a of list || []) {
    if (!a) continue;
    if (needsYou(a)) needs++; else unread++;
  }
  return { needs, unread };
}

/** Ids of the sessions with the latest news, newest first, archived ones left out. */
export function activityIds(metas, { recency, limit = 10 }) {
  return (metas || [])
    .filter((m) => !m.archivedAt)
    .map((m) => ({ id: m.id, t: recency(m) }))
    .sort((a, b) => b.t - a.t)
    .slice(0, limit)
    .map((x) => x.id);
}

/**
 * A list on hold (the mouse is over it): the rows keep their places. Ids of `prev` stay in their
 * order while still `eligible` (a Set); ids of `next` not in `prev` go to the end.
 */
export function stableOrder(prev, next, eligible) {
  if (!prev) return [...next];
  const had = new Set(prev);
  return [...prev.filter((id) => eligible.has(id)), ...next.filter((id) => !had.has(id))];
}
