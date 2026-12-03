// Integrated terminal: lightweight UI state (no xterm import, so the drawer can show tabs and
// counts without loading the terminal code). The xterm instances live in terminal-runtime.ts,
// which is loaded on demand.
import { create } from 'zustand';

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

export const shellName = (shell: string) => (shell.split(/[\\/]/).pop() || shell).replace(/\.exe$/i, '');
