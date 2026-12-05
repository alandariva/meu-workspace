// What git reports for the folders on screen. Refreshed only at known moments (a session is
// opened, a turn ends, the window gets the focus, the user asks): no file watching.
import { useEffect } from 'react';
import { create } from 'zustand';
import { api } from './api';
import { useApp } from './app-store';
import type { GitStatus } from './types';

export interface GitEntry { data: GitStatus | null; error: string | null; loading: boolean; at: number }
interface GitState {
  folders: Record<string, GitEntry>;
  /** Folders showing the whole repository instead of just themselves. */
  wholeRepo: Record<string, boolean>;
}

export const useGit = create<GitState>(() => ({ folders: {}, wholeRepo: {} }));

const EMPTY: GitEntry = { data: null, error: null, loading: false, at: 0 };
const put = (cwd: string, patch: Partial<GitEntry>) => useGit.setState((st) => ({ folders: { ...st.folders, [cwd]: { ...(st.folders[cwd] || EMPTY), ...patch } } }));

// One read per folder at a time; a request made meanwhile runs once more afterwards.
const running = new Map<string, Promise<void>>();
const again = new Set<string>();

export function refreshGit(cwd: string): Promise<void> {
  const current = running.get(cwd);
  if (current) { again.add(cwd); return current; }
  const p = (async () => {
    put(cwd, { loading: true });
    do {
      again.delete(cwd);
      try { put(cwd, { data: await api.gitStatus(cwd), error: null, at: Date.now() }); } catch (e: any) { put(cwd, { error: e.message, at: Date.now() }); }
    } while (again.has(cwd));
    put(cwd, { loading: false });
    running.delete(cwd);
  })();
  running.set(cwd, p);
  return p;
}

export const setWholeRepo = (cwd: string, value: boolean) => useGit.setState((st) => ({ wholeRepo: { ...st.wholeRepo, [cwd]: value } }));

/** The folder's changes, kept up to date while the caller is on screen. */
export function useGitFolder(cwd: string): GitEntry {
  const tick = useApp((s) => s.gitTick);
  useEffect(() => { void refreshGit(cwd); }, [cwd, tick]);
  useEffect(() => {
    const onFocus = () => { void refreshGit(cwd); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [cwd]);
  return useGit((st) => st.folders[cwd]) || EMPTY;
}
