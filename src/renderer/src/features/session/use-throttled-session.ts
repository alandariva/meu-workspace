// Like useSession(id), but re-renders at most once per `ms` while the session streams.
// The header, the MCP panel and the inspector don't need 60 renders per second: legacy
// throttled the inspector to ~4/s and that's plenty for counters and charts.
import { useEffect, useReducer } from 'react';
import { sessions, useApp } from '@/store/app-store';
import type { SessionState } from '@/store/types';

export function useThrottledSession(id: string | null | undefined, ms = 250): SessionState | null {
  const [, force] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    if (!id) return;
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const fire = () => { timer = null; last = Date.now(); force(); };
    const unsub = useApp.subscribe((st, prev) => {
      if (st.ticks[id] === prev.ticks[id]) return;
      const wait = ms - (Date.now() - last);
      if (wait <= 0) fire();
      else if (!timer) timer = setTimeout(fire, wait);
    });
    return () => { unsub(); if (timer) clearTimeout(timer); };
  }, [id, ms]);
  return id ? sessions.get(id) || null : null;
}

/** The active session, throttled. */
export function useThrottledActiveSession(ms = 250): SessionState | null {
  const id = useApp((st) => st.activeId);
  return useThrottledSession(id, ms);
}
