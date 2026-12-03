// Global app state (Zustand) + the mutable per-session state map.
//
// Pattern: session objects (SessionState) live in `sessions`, outside React state, and are
// mutated by applyEvent(). After each batch the store bumps `ticks[sessionId]`; components
// subscribe to that number (useSession) and read the mutable object. Inside the transcript,
// memoized components also compare each item/part `v` to skip work.
import { create } from 'zustand';
import { isTranscriptMode, type TranscriptMode } from '@/lib/activity';
import type { ApiAgent, ApiKind, ApiKindInfo, CliId, ExternalState, JumpTarget, Project, ProviderId, Providers, SessionMeta, SessionState, Settings } from './types';

export const sessions = new Map<string, SessionState>();

export type DrawerTab = 'raw' | 'logs' | 'terminal';

export interface ConfirmRequest { title: string; text: string; okLabel: string; danger?: boolean; resolve: (ok: boolean) => void }

export interface AppState {
  ready: boolean;
  providers: Providers | null;
  settings: Settings;
  metas: SessionMeta[];
  projects: Project[];
  activeId: string | null;
  activeProjectId: string | null;
  expanded: string[];
  projectSort: 'activity' | 'name';
  external: Record<string, ExternalState>;
  tabs: string[];                 // open file paths
  activeTab: string;              // 'chat', 'kb' (knowledge base page) or a file path
  kbOpen: boolean;                // the knowledge base tab is open
  dirtyFiles: string[];
  mcpOpen: boolean;
  drawer: { open: boolean; tab: DrawerTab };
  panels: { sidebar: boolean; inspector: boolean };
  commandOpen: boolean;
  searchOpen: boolean;            // search over every conversation (Ctrl+Shift+F)
  jump: JumpTarget | null;        // search result shown in the chat
  newSession: null | { provider?: ProviderId; cwd?: string; agentId?: string };
  providerDialog: CliId | null;
  apiAgents: ApiAgent[];
  apiKinds: Partial<Record<ApiKind, ApiKindInfo>>;
  keychain: boolean;              // API keys encrypted by the OS keychain
  /** API agents dialog: the list, or the form for a new (no id) / existing agent. */
  apiAgentDialog: null | { mode: 'list' } | { mode: 'edit'; id?: string; kind?: ApiKind; back?: 'list' | 'newSession'; cwd?: string };
  confirm: ConfirmRequest | null;
  /** "Renomear ou mover pasta" dialog for this project. */
  moveProject: null | { id: string };
  ticks: Record<string, number>;  // per-session change counter
  listTick: number;               // sidebar / project page relevant changes
  fileTreeTick: number;           // the agent changed files
  externalChanges: { path: string; at: number }[]; // files to reload in the editor
  clock: number;                  // bumps every 500 ms while something runs (live timers)
}

export const useApp = create<AppState>(() => ({
  ready: false,
  providers: null,
  settings: {},
  metas: [],
  projects: [],
  activeId: null,
  activeProjectId: null,
  expanded: [],
  projectSort: 'activity',
  external: {},
  tabs: [],
  activeTab: 'chat',
  kbOpen: false,
  dirtyFiles: [],
  mcpOpen: false,
  drawer: { open: false, tab: 'raw' },
  panels: { sidebar: true, inspector: true },
  commandOpen: false,
  searchOpen: false,
  jump: null,
  newSession: null,
  providerDialog: null,
  apiAgents: [],
  apiKinds: {},
  keychain: true,
  apiAgentDialog: null,
  confirm: null,
  moveProject: null,
  ticks: {},
  listTick: 0,
  fileTreeTick: 0,
  externalChanges: [],
  clock: 0,
}));

export const getApp = () => useApp.getState();
export const setApp = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch as any);

export function bumpSessions(ids: Iterable<string>) {
  useApp.setState((st) => {
    const ticks = { ...st.ticks };
    for (const id of ids) ticks[id] = (ticks[id] || 0) + 1;
    return { ticks };
  });
}

/** Re-renders when the session changes; returns the mutable session state (or null). */
export function useSession(id: string | null | undefined): SessionState | null {
  useApp((st) => (id ? st.ticks[id] || 0 : -1));
  return id ? sessions.get(id) || null : null;
}

export function useActiveSession(): SessionState | null {
  const id = useApp((st) => st.activeId);
  return useSession(id);
}

export function useActiveProject(): Project | null {
  return useApp((st) => st.projects.find((p) => p.id === st.activeProjectId) || null);
}

/** The transcript's view mode (saved in the settings; 'full' until the user picks another). */
export function useTranscriptMode(): TranscriptMode {
  return useApp((st) => (isTranscriptMode(st.settings.transcriptMode) ? st.settings.transcriptMode : 'full'));
}

/** Re-renders every 500 ms while a session runs (for elapsed timers). */
export function useClock(): number {
  return useApp((st) => st.clock);
}
