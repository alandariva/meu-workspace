// The app-wide shortcuts (scope 'global' in lib/keybindings.ts): one window listener that finds the
// command whose chord was pressed and runs it. A handler returning false declines (not its context,
// e.g. Ctrl+F outside the chat), and the key goes on to the focused element untouched.
import { useEffect } from 'react';
import { COMMANDS, chordFromEvent } from '@/lib/keybindings';
import { currentBindings, getApp, type AppState } from '@/store/app-store';
import * as A from '@/store/actions';
import { openSearch, useSearch } from '@/features/search/search-store';
import { shortcutsSuspended } from './keymap';

type Handler = (st: AppState) => boolean | void;

// Dialogs, menus and the open list of a select: Esc closes them and must not stop the agent.
const overlayOpen = () => !!document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"][data-state="open"]');
// Taken before anything reacts to the key: by the time it gets to the window, they have closed.
let overlayAtKeydown = false;
const noteOverlay = () => { overlayAtKeydown = overlayOpen(); };

export const GLOBAL_HANDLERS: Record<string, Handler> = {
  'palette.toggle': (st) => A.setCommandOpen(!st.commandOpen),
  'settings.open': (st) => (st.settingsDialog ? A.closeSettings() : A.openSettings()),
  'session.new': () => A.openNewSession(),
  'search.all': (st) => {
    if (st.searchOpen && useSearch.getState().within === 'all') A.setSearchOpen(false);
    else openSearch('all');
  },
  // Only on the chat tab: in an open file, the key stays with the editor's own search.
  'search.here': (st) => {
    if (st.activeTab !== 'chat' || !(st.activeId || st.activeProjectId)) return false;
    openSearch(st.activeId ? 'conversation' : 'project');
  },
  'layout.sidebar': () => A.togglePanel('sidebar'),
  'layout.inspector': () => A.togglePanel('inspector'),
  'drawer.toggle': () => A.toggleDrawer(),
  'drawer.terminal': () => A.toggleTerminal(),
  'tab.close': (st) => {
    if (st.activeTab === 'chat') return false;
    A.closeTab(st.activeTab);
  },
  'turn.interrupt': (st) => {
    if (st.activeTab !== 'chat' || overlayAtKeydown || overlayOpen() || !A.active()?.turn) return false;
    A.interrupt();
  },
};

const GLOBAL_IDS = COMMANDS.filter((c) => c.scope === 'global').map((c) => c.id);

export function handleGlobalKey(e: KeyboardEvent) {
  if (e.isComposing || shortcutsSuspended()) return;
  const chord = chordFromEvent(e);
  if (!chord) return;
  const bindings = currentBindings();
  for (const id of GLOBAL_IDS) {
    if (!bindings[id]?.includes(chord)) continue;
    const run = GLOBAL_HANDLERS[id];
    if (!run || run(getApp()) === false) continue;
    e.preventDefault();
    return;
  }
}

export function useGlobalShortcuts() {
  useEffect(() => {
    window.addEventListener('keydown', noteOverlay, true);
    window.addEventListener('keydown', handleGlobalKey);
    return () => {
      window.removeEventListener('keydown', noteOverlay, true);
      window.removeEventListener('keydown', handleGlobalKey);
    };
  }, []);
}
