// Global app state (Zustand) + the mutable per-session state map.
//
// Pattern: session objects (SessionState) live in `sessions`, outside React state, and are
// mutated by applyEvent(). After each batch the store bumps `ticks[sessionId]`; components
// subscribe to that number (useSession) and read the mutable object. Inside the transcript,
// memoized components also compare each item/part `v` to skip work.
import { create } from 'zustand';
import { isTranscriptMode, type TranscriptMode } from '@/lib/activity';
import { themePreference, type ThemePreference } from '@/theme/preference';
import { messageStyle, type MessageStyle } from '@/lib/message-style';
import { resolveBindings, type Bindings } from '@/lib/keybindings';
import type { ApiAgent, ApiKind, ApiKindInfo, AppTask, CliId, ExternalState, InspectorTab, JumpTarget, NewSessionPreset, PlanningTarget, Project, ProviderId, Providers, SessionMeta, SessionState, Settings, SkillsState, Unseen, UpdatesState } from './types';

export const sessions = new Map<string, SessionState>();

export type DrawerTab = 'raw' | 'logs' | 'terminal';

export type SettingsSection = 'appearance' | 'conversation' | 'agents' | 'shortcuts' | 'storage';

export interface ConfirmRequest { title: string; text: string; okLabel: string; cancelLabel?: string; danger?: boolean; resolve: (ok: boolean) => void }

export interface AppState {
  ready: boolean;
  providers: Providers | null;
  settings: Settings;
  metas: SessionMeta[];
  projects: Project[];
  activeId: string | null;
  activeProjectId: string | null;
  expanded: string[];               // projects opened by hand in the tree (over the default)
  collapsed: string[];              // projects closed by hand in the tree (over the default)
  expandedSessions: string[];        // sessions whose subagents were opened by hand (over the default)
  collapsedSessions: string[];       // sessions whose subagents were closed by hand (over the default)
  projectSort: 'activity' | 'name';
  external: Record<string, ExternalState>;
  tabs: string[];                 // open file paths
  activeTab: string;              // 'chat', 'kb' (knowledge base page), 'diff' or a file path
  kbOpen: boolean;                // the knowledge base tab is open
  /** The diff tab: one file of a folder's uncommitted changes (null: closed). */
  diffView: null | { cwd: string; path: string };
  /** Right panel section to expand and scroll to (nonce: ask again for the same one). */
  reveal: null | { section: string; nonce: number };
  /** "Mostrar em Arquivos": the file tree opens the folders down to this path and selects it. */
  fileReveal: null | { path: string; nonce: number };
  /** Line to bring into view when this file comes up in the editor. */
  editorLine: null | { path: string; line: number; nonce: number };
  /** Text to append to a session's message box ("citar no chat"). */
  composerInsert: null | { sessionId: string; text: string };
  /** Sessions that finished or failed while the user was elsewhere. */
  unseen: Record<string, Unseen>;
  gitTick: number;                // a turn ended: the changes on screen are read again
  dirtyFiles: string[];
  mcpOpen: boolean;
  drawer: { open: boolean; tab: DrawerTab };
  panels: { sidebar: boolean; inspector: boolean };
  commandOpen: boolean;
  searchOpen: boolean;            // search over every conversation (Ctrl+Shift+F)
  jump: JumpTarget | null;        // search result shown in the chat
  newSession: null | NewSessionPreset;
  autoResumeDialog: string | null;
  planningTarget: PlanningTarget | null;
  /** "Perfis de sessão": the list, or one profile's form; `back` reopens "Nova sessão" on closing. */
  profilesDialog: null | { mode: 'list'; back?: NewSessionPreset } | { mode: 'edit'; id?: string; back?: NewSessionPreset };
  providerDialog: CliId | null;
  apiAgents: ApiAgent[];
  apiKinds: Partial<Record<ApiKind, ApiKindInfo>>;
  keychain: boolean;              // API keys encrypted by the OS keychain
  /** API agents dialog: the list, or the form for a new (no id) / existing agent. */
  apiAgentDialog: null | ({ mode: 'list' } | { mode: 'edit'; id?: string; kind?: ApiKind; back?: 'list' }) & { newSession?: NewSessionPreset };
  confirm: ConfirmRequest | null;
  /** "Renomear ou mover pasta" dialog for this project. */
  moveProject: null | { id: string };
  /** "Renomear sessão" dialog (session context menu). */
  renameSession: null | { id: string };
  /** "Novo arquivo" dialog: the folder the file goes in. */
  newFile: null | { dir: string };
  ticks: Record<string, number>;  // per-session change counter
  listTick: number;               // sidebar / project page relevant changes
  fileTreeTick: number;           // the agent changed files
  externalChanges: { path: string; at: number }[]; // files to reload in the editor
  clock: number;                  // bumps every 500 ms while something runs (live timers)
  tasks: AppTask[];               // app tasks (drawer "Tarefas"), oldest first
  updates: UpdatesState | null;   // last CLI update check
  skills: SkillsState | null;     // skills manager (src/main/skills-manager.js)
  /** "Skills" dialog and its tab. */
  skillsDialog: null | { tab: 'installed' | 'search' | 'library' };
  /** "Configurações" window and the section it shows. */
  settingsDialog: null | { section: SettingsSection };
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
  collapsed: [],
  expandedSessions: [],
  collapsedSessions: [],
  projectSort: 'activity',
  external: {},
  tabs: [],
  activeTab: 'chat',
  kbOpen: false,
  diffView: null,
  reveal: null,
  fileReveal: null,
  editorLine: null,
  composerInsert: null,
  unseen: {},
  gitTick: 0,
  dirtyFiles: [],
  mcpOpen: false,
  drawer: { open: false, tab: 'raw' },
  panels: { sidebar: true, inspector: true },
  commandOpen: false,
  searchOpen: false,
  jump: null,
  newSession: null,
  autoResumeDialog: null,
  planningTarget: null,
  profilesDialog: null,
  providerDialog: null,
  apiAgents: [],
  apiKinds: {},
  keychain: true,
  apiAgentDialog: null,
  confirm: null,
  moveProject: null,
  renameSession: null,
  newFile: null,
  ticks: {},
  listTick: 0,
  fileTreeTick: 0,
  externalChanges: [],
  clock: 0,
  tasks: [],
  updates: null,
  skills: null,
  skillsDialog: null,
  settingsDialog: null,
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

/** The theme the user picked (saved in the settings), not the resolved one: see theme/theme.ts. */
export function useThemePreference(): ThemePreference {
  return useApp((st) => themePreference(st.settings.theme));
}

/** How the user's own messages look in the transcript (saved in the settings). */
export function useMessageStyle(): MessageStyle {
  return useApp((st) => messageStyle(st.settings.messageStyle));
}

// Resolved once per change of settings.keybindings (the same object until the user edits a shortcut).
let bindingsCache: { from: unknown; value: Bindings } = { from: Symbol('none'), value: resolveBindings(undefined) };
/** Every command's chords: the user's changes over the defaults (lib/keybindings.ts). */
export function currentBindings(): Bindings {
  const from = getApp().settings.keybindings;
  if (bindingsCache.from !== from) bindingsCache = { from, value: resolveBindings(from) };
  return bindingsCache.value;
}
export function useBindings(): Bindings {
  useApp((st) => st.settings.keybindings);
  return currentBindings();
}

/** The right panel's tab (saved in the settings). */
export function useSidebarTab(): 'activity' | 'tasks' {
  return useApp((st) => (st.settings.sidebarTab === 'tasks' ? 'tasks' : 'activity'));
}

export function useInspectorTab(): InspectorTab {
  const t = useApp((st) => st.settings.inspectorTab);
  return t === 'details' || t === 'files' ? t : 'work';
}

/** Re-renders every 500 ms while a session runs (for elapsed timers). */
export function useClock(): number {
  return useApp((st) => st.clock);
}
