// Unsent composer text per session, kept in localStorage so it survives closing the app.
const PREFIX = 'mw-draft:';
const memory = new Map<string, string>();

function storage(): Storage | null {
  try { return globalThis.localStorage || null; } catch { return null; }
}

export const drafts = {
  get(id: string): string | undefined {
    if (memory.has(id)) return memory.get(id);
    try { return storage()?.getItem(PREFIX + id) || undefined; } catch { return undefined; }
  },
  set(id: string, text: string) {
    if (!text) { this.delete(id); return; }
    memory.set(id, text);
    // Storage full: the draft lasts for this run, and no stale one comes back later.
    try { storage()?.setItem(PREFIX + id, text); } catch { try { storage()?.removeItem(PREFIX + id); } catch { /* unavailable */ } }
  },
  delete(id: string) {
    memory.delete(id);
    try { storage()?.removeItem(PREFIX + id); } catch { /* unavailable */ }
  },
};
