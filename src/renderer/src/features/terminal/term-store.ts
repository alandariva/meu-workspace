// Integrated terminal: lightweight UI state (no xterm import, so the drawer can show tabs and
// counts without loading the terminal code). The xterm instances live in terminal-runtime.ts,
// which is loaded on demand.
import { create } from 'zustand';
import { useMemo } from 'react';
import { getApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { activeTerminalKey, terminalProject, terminalsInProject } from './term-scope';

export { terminalProject } from './term-scope';

export type TermStatus = 'starting' | 'running' | 'exited' | 'error';

export interface TermMeta {
  key: string;            // local id (exists before the pty does)
  n: number;              // display number
  id: string | null;      // pty id in the main process (null until started / after exit)
  shell: string;          // executable (full path once started)
  cwd: string;
  projectId: string | null; // selected project when the shell was created, independent of cwd
  pid?: number;
  status: TermStatus;
  exitCode?: number | null;
  error?: string;
}

export const useTerms = create<{ list: TermMeta[]; activeByProject: ReadonlyMap<string | null, string> }>(() => ({
  list: [], activeByProject: new Map(),
}));

export function useProjectTerminals() {
  const projects = useApp((s) => s.projects);
  const projectId = useApp((s) => s.activeProjectId);
  const terminals = useTerms((s) => s.list);
  const selection = useTerms((s) => s.activeByProject.get(projectId));
  const list = useMemo(() => terminalsInProject(terminals, projectId, projects), [terminals, projectId, projects]);
  return { list, active: activeTerminalKey(list, selection) };
}

/** Capture the context before loading xterm, since the user can switch projects while it loads. */
export function currentTerminalContext() {
  return { projectId: getApp().activeProjectId, cwd: A.currentFolder() || '' };
}

export function selectTerminal(key: string) {
  const terminal = useTerms.getState().list.find((t) => t.key === key);
  if (!terminal) return;
  const projectId = terminalProject(terminal, getApp().projects)?.id ?? null;
  useTerms.setState((s) => ({ activeByProject: new Map(s.activeByProject).set(projectId, key) }));
}

export function forgetTerminal(key: string) {
  const projects = getApp().projects;
  useTerms.setState((s) => {
    const activeByProject = new Map(s.activeByProject);
    for (const [projectId, active] of activeByProject) {
      if (active !== key) continue;
      const group = terminalsInProject(s.list, projectId, projects);
      const index = group.findIndex((t) => t.key === key);
      const next = index < 0 ? null : group[index + 1] || group[index - 1];
      if (next) activeByProject.set(projectId, next.key);
      else activeByProject.delete(projectId);
    }
    return { list: s.list.filter((t) => t.key !== key), activeByProject };
  });
}

export function patchTerm(key: string, patch: Partial<TermMeta>) {
  useTerms.setState((s) => ({ list: s.list.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));
}

export const loadTerminalRuntime = () => import('./terminal-runtime');

/**
 * Brings a terminal into view: its project selected (unless the open session already works there),
 * the drawer on "Terminal" and this terminal active.
 */
export function showTerminal(key: string) {
  const t = useTerms.getState().list.find((x) => x.key === key);
  if (!t) return;
  const st = getApp();
  const projectId = terminalProject(t, st.projects)?.id ?? null;
  if (projectId !== st.activeProjectId) A.selectProject(projectId);
  selectTerminal(key);
  A.openDrawer('terminal');
}

export const shellName = (shell: string) => (shell.split(/[\\/]/).pop() || shell).replace(/\.exe$/i, '');
