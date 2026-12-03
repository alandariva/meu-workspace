// Debug handle for scripted UI checks (electron . --script=<file>): window.__ws exposes the
// store and every action; window.__capture(png) screenshots the window.
import * as actions from './actions';
import { getApp, sessions, setApp } from './app-store';
import { api } from './api';
import { useTerms } from '@/features/terminal/term-store';

export function installDebugHandle() {
  window.__ws = {
    ...actions,
    getApp,
    setApp,
    sessions,
    terms: () => useTerms.getState(),
    get app() {
      const st = getApp();
      return { ...st, states: sessions };
    },
  };
  window.__capture = (file: string) => api.debugCapture(file);
}
