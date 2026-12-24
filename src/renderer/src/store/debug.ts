// Debug handle for scripted UI checks (electron . --script=<file>): window.__ws exposes the
// store and every action; window.__capture(png) screenshots the window.
import * as actions from './actions';
import { getApp, sessions, setApp } from './app-store';
import { api } from './api';
import { basename } from '@/lib/format';
import { useTerms } from '@/features/terminal/term-store';
import * as kb from '@/features/knowledge/kb-store';

export function installDebugHandle() {
  window.__ws = {
    ...actions,
    getApp,
    setApp,
    sessions,
    /** Names of what closing the window would lose: files and notes with unsaved edits. */
    unsaved: () => [...getApp().dirtyFiles.map(basename), ...Object.values(kb.useKb.getState().drafts).map((d) => basename(d.path))],
    terms: () => useTerms.getState(),
    kb,
    get app() {
      const st = getApp();
      return { ...st, states: sessions };
    },
  };
  window.__capture = (file: string) => api.debugCapture(file);
}
