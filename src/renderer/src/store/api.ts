// Typed access to the preload bridge (src/main/preload.js). Every call rejects with the main
// process error message on failure.
import type { ApiAgent, ApiAgentDraft, ApiKind, ApiKindInfo, ApiModel, AppTask, AppTaskMeta, Attachment, CliId, ExternalSession, ExternalState, GitDiff, GitStatus, GitWorktreeInfo, KbCommit, KbNote, KbStatus, KbTask, Project, ProjectMovePlan, ProjectMoveResult, Providers, SearchQuery, SearchResults, SearchStatus, SessionMeta, Settings, SkillItem, SkillOp, SkillPreviewItem, SkillScope, SkillSearchResult, SkillsLibraryConfig, SkillsLibraryStatus, SkillsPreflight, SkillsState, UpdatePreflight, UpdatesState, WsEvent } from './types';
import type { CompactedResult, PlanningNote, PlanningNoteChange, PlanningTarget, ProviderModel, SnapshotPatch, StorageCleanup, StorageKind, StoragePlan, StorageUsage } from './types';

/** Encoding of a text file in the editor (src/main/fs-service.js). */
export type FileEncoding = 'utf8' | 'utf8bom' | 'windows-1252';

export interface WorkspaceApi {
  getProviderModels(provider: 'claude' | 'codex'): Promise<ProviderModel[]>;
  appInfo(): Promise<{ version: string; userData: string; platform: string; electron: string; node: string; home: string; cwd: string; osRelease?: string }>;
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  mobileStatus(): Promise<MobileStatus>;
  enableMobile(enabled: boolean, options?: { mode: MobileMode; address?: string }): Promise<MobileStatus>;
  detectProviders(force?: boolean): Promise<Providers>;
  /** A CLI was detected again (e.g. after an update). */
  onProvidersChanged(cb: (p: Providers) => void): () => void;

  // app tasks (bottom drawer "Tarefas") and CLI updates — installs only through runUpdate
  listTasks(): Promise<AppTask[]>;
  cancelTask(id: string): Promise<boolean>;
  onTaskUpdate(cb: (msg: { task: AppTaskMeta; removed?: string[] }) => void): () => void;
  onTaskOutput(cb: (msg: { id: string; seq: number; text: string }) => void): () => void;
  getUpdates(): Promise<UpdatesState>;
  /** Starts a check (read only); returns its task id. */
  checkUpdates(): Promise<string>;
  updatePreflight(cli: CliId): Promise<UpdatePreflight>;
  /** Runs the CLI's update command as a task; returns its id. */
  runUpdate(cli: CliId): Promise<string>;
  onUpdatesState(cb: (s: UpdatesState) => void): () => void;

  // skills of the agents (skills.sh CLI) — changes only through runSkills, after a confirmation
  skillsState(): Promise<SkillsState>;
  listSkills(scope: SkillScope, cwd?: string): Promise<SkillItem[]>;
  searchSkills(q: string): Promise<SkillSearchResult[]>;
  previewSkills(source: string): Promise<SkillPreviewItem[]>;
  /** Names with an update waiting (read only). */
  checkSkills(scope: SkillScope, cwd?: string): Promise<string[]>;
  skillsPreflight(op: SkillOp): Promise<SkillsPreflight>;
  /** Runs install / update / remove as a task; returns its id. */
  runSkills(op: SkillOp): Promise<string>;
  skillsLibrary(): Promise<SkillsLibraryStatus>;
  configureSkillsLibrary(patch: { dir?: string | null; agents?: CliId[]; syncOnStartup?: boolean }): Promise<SkillsLibraryConfig>;
  /** Starts a library sync (null: no library folder); returns its task id. */
  syncSkillsLibrary(): Promise<string | null>;
  onSkillsState(cb: (s: SkillsState) => void): () => void;

  listSessions(): Promise<SessionMeta[]>;
  createSession(opts: { provider: string; cwd: string; model?: string; effort?: string; permissionMode?: string; toolMode?: string; title?: string; remoteControl?: boolean; addProject?: boolean; remember?: boolean; agentId?: string; worktree?: { branch: string; base?: string }; delegationTargets?: SessionMeta['delegationTargets'] }): Promise<SessionMeta>;
  loadSession(id: string): Promise<{ meta: SessionMeta; snapshot: any }>;
  startSession(id: string): Promise<boolean>;
  send(id: string, text: string, attachments?: Attachment[]): Promise<SessionMeta>;
  /** Message for the running turn (native steer); see SessionManager.steer. */
  steer(id: string, text: string, attachments?: Attachment[], messageId?: string): Promise<{ mode: 'steered' | 'started' | 'unsupported'; awaitingDelivery?: boolean; meta: SessionMeta }>;
  interrupt(id: string): Promise<void>;
  restartCodexTurn(id: string, turnId: string | undefined, permissionMode: SessionMeta['permissionMode']): Promise<boolean>;
  /** Stops a delegated agent (its coordinator is told it was stopped by the user); false if it was not running. */
  stopWorker(id: string): Promise<boolean>;
  connectSessions(from: string, to: string): Promise<void>;
  disconnectSessions(from: string, to: string): Promise<void>;
  respondPermission(id: string, requestId: string, response: any): Promise<void>;
  /** A manual session: the user's answer to its pending message. */
  respondManual(id: string, requestId: string, text: string, attachments?: Attachment[]): Promise<SessionMeta>;
  /** Puts an image file on the clipboard. */
  copyImage(path: string): Promise<boolean>;
  updateSession(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta>;
  saveSnapshot(id: string, patch: SnapshotPatch): Promise<CompactedResult[]>;
  toolResult(id: string, ref: string, imageIndex?: number): Promise<{ output?: string; structured?: any; images?: import('./types').StoredImage[] } | null>;
  storageUsage(): Promise<StorageUsage>;
  storagePlan(opts: { kind: StorageKind; days?: number; sessionId?: string }): Promise<StoragePlan>;
  storageClean(token: string): Promise<StorageCleanup>;
  refreshSession(id: string): Promise<void>;
  sessionAction(id: string, name: string, arg?: any): Promise<any>;
  stopSession(id: string): Promise<void>;
  removeSession(id: string): Promise<void>;
  removeSessionWithWorktree(id: string, force?: boolean): Promise<{ removed: boolean; dirty?: boolean; missing?: boolean }>;
  openLog(id: string): Promise<void>;
  resolveUi(requestId: string, result: any): Promise<boolean>;
  /** Brings the window to the front (a clicked notification). */
  focusWindow(): Promise<boolean>;
  /** Flashes the taskbar entry while the window is not focused. */
  requestAttention(): Promise<boolean>;

  // API agents (keys stay in the main process)
  listApiAgents(): Promise<{ agents: ApiAgent[]; kinds: Record<ApiKind, ApiKindInfo>; keychain: boolean }>;
  saveApiAgent(agent: ApiAgentDraft): Promise<ApiAgent>;
  removeApiAgent(id: string): Promise<boolean>;
  /** Models of a saved agent ({ id }) or of an unsaved form (kind/baseUrl/apiKey); also tests the connection. */
  apiAgentModels(draft: Partial<ApiAgentDraft>): Promise<ApiModel[]>;

  listProjects(): Promise<Project[]>;
  addProject(folder: string, name?: string): Promise<Project>;
  updateProject(id: string, patch: Partial<Project>): Promise<Project>;
  changePlanningNote(target: PlanningTarget, change: PlanningNoteChange): Promise<PlanningNote[]>;
  removeProject(id: string): Promise<boolean>;
  /** What moving/renaming the project's folder to `target` would do ('relink': it was already moved). */
  planProjectMove(id: string, target: string, mode: 'move' | 'relink'): Promise<ProjectMovePlan>;
  moveProject(id: string, target: string, mode: 'move' | 'relink', opts?: { renameProject?: boolean }): Promise<ProjectMoveResult>;
  listHistory(projectId: string, force?: boolean): Promise<ExternalState>;
  importHistory(desc: ExternalSession & { fork?: boolean }): Promise<SessionMeta>;
  transferHistory(id: string, provider: 'claude' | 'codex', options: Pick<SessionMeta, 'model' | 'effort' | 'permissionMode' | 'toolMode' | 'remoteControl' | 'delegationTargets'>): Promise<SessionMeta>;

  pickFolder(defaultPath?: string): Promise<string | null>;
  pickAttachments(defaultPath?: string): Promise<Attachment[]>;
  describeAttachments(paths: string[]): Promise<Attachment[]>;
  saveAttachment(id: string, name: string, bytes: Uint8Array): Promise<Attachment>;
  /** Real path of a dropped/pasted File ('' for clipboard data with no file behind it). */
  pathForFile(file: File): string;
  /** Everything not committed in the folder's repository (read only). */
  gitStatus(cwd: string): Promise<GitStatus>;
  /** Last commit and working tree contents of one file (`from`: its old name, if renamed). */
  gitDiff(cwd: string, file: string, from?: string): Promise<GitDiff>;
  gitWorktreeInfo(cwd: string): Promise<GitWorktreeInfo>;
  /** "Descartar alterações": back to the last commit, the changes kept in git's stash (stash: null = nothing to discard). */
  gitDiscard(cwd: string, opts: { wholeRepo?: boolean; untracked?: boolean }): Promise<{ root: string; stash: string | null }>;
  /** "Desfazer" of a discard: the stash goes back to the folder. */
  gitUndoDiscard(cwd: string, stash: string): Promise<{ root: string }>;
  listDir(dir: string): Promise<{ name: string; path: string; dir: boolean; heavy: boolean; hidden: boolean }[]>;
  readFile(file: string): Promise<{ path: string; size: number; mtime?: number; content: string | null; encoding?: FileEncoding; binary?: boolean; tooLarge?: boolean }>;
  /** Saves in `encoding`. With `mtime` (from readFile), a file changed since then is left alone: { conflict }. */
  writeFile(file: string, content: string, opts?: { encoding?: FileEncoding; mtime?: number }): Promise<{ path: string; size?: number; mtime?: number; conflict?: boolean; unencodable?: string }>;
  stat(file: string): Promise<{ path: string; size: number; mtime: number; dir: boolean }>;
  /** New empty file in dir (name may hold subfolders); fails if something is already there. */
  createFile(dir: string, name: string): Promise<{ path: string }>;
  /** Moves a file or folder to the system trash. */
  trash(p: string): Promise<{ path: string; dir: boolean }>;
  /** Files and subfolders inside a folder, at any depth (truncated: stopped counting). */
  countEntries(dir: string): Promise<{ files: number; dirs: number; truncated: boolean; link?: boolean }>;
  /** An image's bytes for the viewer (data null: too large). */
  readImage(file: string): Promise<{ path: string; size: number; mtime: number; mime: string; data: Uint8Array | null; tooLarge?: boolean }>;
  /** A path written in the chat (absolute or relative to base) that exists; null otherwise. */
  locate(base: string | null, p: string): Promise<{ path: string; dir: boolean } | null>;
  reveal(p: string): Promise<void>;
  openPath(p: string): Promise<string>;
  openExternal(url: string): Promise<void>;

  // integrated terminal (node-pty in the main process)
  termCreate(opts: { cwd: string; cols: number; rows: number; shell?: string }): Promise<{ id: string; shell: string; pid: number; cwd: string }>;
  termOpenLink(url: string): Promise<void>;
  termWrite(id: string, data: string): Promise<void>;
  termResize(id: string, cols: number, rows: number): Promise<void>;
  termKill(id: string): Promise<void>;
  onTermData(cb: (msg: { id: string; data: string }) => void): () => void;
  onTermExit(cb: (msg: { id: string; exitCode: number; signal?: number }) => void): () => void;

  // knowledge base (one vault, see src/main/kb)
  kbStatus(): Promise<KbStatus>;
  kbConfigure(patch: { enabled?: boolean; dir?: string | null }): Promise<KbStatus>;
  kbList(): Promise<KbNote[]>;
  /** dir: the vault on screen (KbStatus.dir); refused when it is no longer the open one. */
  kbRead(rel: string, dir?: string): Promise<{ path: string; text: string; doc: KbNote; backlinks: { path: string; slug: string; titulo: string; tipo: string | null }[] }>;
  /** With `base` (the text the editing started from), a note changed since then is left alone: 'conflito'. */
  kbSave(rel: string, text: string, base?: string, dir?: string): Promise<{ status: 'ok' | 'conflito'; path: string; apagada?: boolean }>;
  kbCreate(opts: { tipo: string; titulo: string; resumo?: string; projeto?: string }): Promise<string>;
  kbDiary(date?: string): Promise<string>;
  kbDelete(rel: string, dir?: string): Promise<{ status: string }>;
  kbSearch(q: string, opts?: { tipo?: string; projeto?: string; limite?: number }): Promise<KbNote[]>;
  kbTasks(filters?: { abertas?: boolean | null; ate?: string; projeto?: string }): Promise<KbTask[]>;
  kbToggleTask(rel: string, line: number, done: boolean, dir?: string): Promise<{ status: string }>;
  kbHistory(limit?: number): Promise<KbCommit[]>;
  kbShow(sha: string): Promise<string>;
  kbRevert(sha: string): Promise<string>;
  kbOpenFolder(rel?: string): Promise<string>;
  onKbChanged(cb: (c: { paths: string[]; author?: string; sessionId?: string | null; all?: boolean }) => void): () => void;

  // search over every conversation (see src/main/search)
  /** Starts bringing the index up to date; progress comes through onSearchStatus. */
  searchSync(): Promise<SearchStatus>;
  /** Indexes one app session now, without waiting for a full pass. */
  searchRefresh(sessionId: string): Promise<boolean>;
  searchQuery(opts: SearchQuery): Promise<SearchResults>;
  /** A conversation that only exists in a CLI, ready to be imported (null: gone). */
  searchDescribe(key: string): Promise<ExternalSession | null>;
  onSearchStatus(cb: (s: SearchStatus) => void): () => void;

  debugCapture(file: string): Promise<string>;
  onEvents(cb: (batch: WsEvent[]) => void): () => void;
}

declare global {
  interface Window { api: WorkspaceApi; __ws?: any; __capture?: (file: string) => Promise<string> }
}

export type MobileMode = 'lan' | 'proxy';
export interface MobileStatus {
  enabled: boolean; port: number; code: string | null;
  mode: MobileMode | null; url: string | null; networks: { name: string; address: string }[];
}
export const api: WorkspaceApi = window.api;
