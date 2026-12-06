// Integrated terminal: lightweight UI state (no xterm import, so the drawer can show tabs and
// counts without loading the terminal code). The xterm instances live in terminal-runtime.ts,
// which is loaded on demand.
import { create } from 'zustand';
import { projectFor } from '@/lib/projects.js';
import { getApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { Project } from '@/store/types';

export type TermStatus = 'starting' | 'running' | 'exited' | 'error';

export interface TermMeta {
  key: string;            // local id (exists before the pty does)
  n: number;              // display number
  id: string | null;      // pty id in the main process (null until started / after exit)
  shell: string;          // executable (full path once started)
  cwd: string;
  pid?: number;
  status: TermStatus;
  exitCode?: number | null;
  error?: string;
}

export const useTerms = create<{ list: TermMeta[]; active: string | null }>(() => ({ list: [], active: null }));

export function patchTerm(key: string, patch: Partial<TermMeta>) {
  useTerms.setState((s) => ({ list: s.list.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));
}

export const loadTerminalRuntime = () => import('./terminal-runtime');

/** The project a terminal works in (by its folder), or null when it is outside every project. */
export function terminalProject(t: TermMeta, projects: Project[]): Project | null {
  return t.cwd ? projectFor(t.cwd, projects) : null;
}

/**
 * Brings a terminal into view: its project selected (unless the open session already works there),
 * the drawer on "Terminal" and this terminal active.
 */
export function showTerminal(key: string) {
  const t = useTerms.getState().list.find((x) => x.key === key);
  if (!t) return;
  const st = getApp();
  const p = terminalProject(t, st.projects);
  const here = A.currentFolder();
  const hereProject = here ? projectFor(here, st.projects) : null;
  if (p && hereProject?.id !== p.id) A.selectProject(p.id);
  useTerms.setState({ active: key });
  A.openDrawer('terminal');
}

export const shellName = (shell: string) => (shell.split(/[\\/]/).pop() || shell).replace(/\.exe$/i, '');
