// Shared types for the renderer. Session state objects are MUTABLE on purpose (streaming
// performance): every change bumps a version number (`version` on the session, `v` on items and
// parts). Components re-render by selecting those numbers — see store/app-store.ts.

import type { ThemePreference } from '@/theme/preference';
import type { MessageStyle } from '@/lib/message-style';

export type ProviderId = 'claude' | 'codex' | 'gemini' | 'api' | 'manual';
/** The official CLIs (subscriptions); 'api' sessions use an API agent instead. */
export type CliId = 'claude' | 'codex' | 'gemini';
export type PermissionMode = 'ask' | 'acceptEdits' | 'plan' | 'auto' | 'bypass';

export interface PlanningNote { id: string; text: string }
export interface PlanningTarget { kind: 'project' | 'session'; id: string }
export type PlanningNoteChange = { text: string } | { id: string; text: string | null };

/** input excludes the cache; output includes reasoning. partial: older turns may be missing something. */
export interface TokenTotal { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number; partial?: boolean }

export interface SessionMeta {
  id: string;
  provider: ProviderId;
  cwd: string;
  /** Created without a folder: cwd is one the app made for it (src/main/no-project.js). */
  noProject?: boolean;
  title: string;
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  nativeId: string | null;
  resolvedModel?: string;
  remoteControl?: boolean;
  createdAt: number;
  updatedAt: number;
  turns?: number;
  costUsd?: number;
  /** Tokens spent, subagents included (src/main/token-ledger.js; claude / codex). */
  tokenTotal?: TokenTotal;
  running?: boolean;
  imported?: { from: ProviderId; nativeId: string; at: number; messages: number | null; fork: boolean; transferredFrom?: ProviderId };
  forkOnResume?: boolean;
  forkedFrom?: string;
  /** Archived: out of the sidebar, listed under "Arquivadas" on the project page (null: not archived). */
  archivedAt?: number | null;
  /** Stopped by the usage limit, to continue on its own ("Continuar quando o limite reiniciar"). */
  limitResume?: boolean;
  logFile?: string;
  planningNotes?: PlanningNote[];
  // provider 'api': the API agent this session uses (name/kind copied for display)
  agentId?: string;
  agentName?: string;
  agentKind?: ApiKind;
  // Tool Execution Mode (claude / codex): requested at creation (per-provider preference),
  // effective as observed, and the per-mode metrics kept by the main process.
  toolMode?: ToolModeId;
  toolModeEffective?: ToolModeId;
  toolModeStats?: Partial<Record<ToolModeId | 'unknown', ToolModeBucket>>;
  // A git worktree made for this session: cwd is inside `path`; `from` is the folder the session
  // was asked in (it decides the project), `repo` the repository's main folder.
  worktree?: SessionWorktree;
  /** A worker started by another agent (src/main/orchestrator.js): its link to the coordinator. */
  delegation?: Delegation;
  delegationTargets?: DelegationTargets;
  connectedSessionIds?: string[];
  /** provider 'manual': the message waiting for the user's answer (src/main/providers/manual.js). */
  manualPending?: ManualPending;
}

/** A manual session's message waiting for the user, who relays it and brings the answer back. */
export interface ManualPending { requestId: string; text: string; attachments: Attachment[]; at: number }

/**
 * 'waiting': a permission or a question to the user is pending; 'interrupted': the app closed
 * while it ran; 'limit': the turn was refused by the subscription limit (resumeAt: it resumes on its own then).
 */
export type DelegationStatus = 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'interrupted' | 'limit';
export interface Delegation {
  /** The coordinator session (null: it was deleted). */
  parentId: string | null;
  /** First 8 characters of the worker's session id: what the agents call it. */
  taskId: string;
  targetName?: string;
  readOnly?: boolean;
  status: DelegationStatus;
  workspace: 'shared' | 'worktree';
  createdAt: number;
  updatedAt: number;
  /** Turns asked by the coordinator (the task and each message). */
  runs: number;
  /** When the current (or last) run was asked for. */
  startedAt?: number;
  /** The worker's last report, in full. */
  result?: { text: string; isError: boolean; at: number };
  /** null: a report not handed to the coordinator yet. */
  deliveredAt?: number | null;
  note?: string;
  /** Stopped by a usage limit: when it resumes on its own (stop cancels it). */
  resumeAt?: number;
  /** Automatic resumes in a row after a usage limit. */
  autoResumes?: number;
}

/** The agent behind a message it sent to another agent (UserItem.from). */
export interface AgentRef { sessionId: string | null; title: string; provider?: string | null }

export interface SessionWorktree {
  path: string;
  branch: string;
  /** what the new branch was made from (null: an existing branch was checked out) */
  base: string | null;
  newBranch: boolean;
  repo: string;
  from: string;
  createdAt: number;
}

export type ToolModeId = 'auto' | 'direct' | 'hybrid' | 'code_only';
/** Metrics of one session in one effective mode (src/main/tool-modes/stats.js). */
export interface ToolModeBucket {
  turns: number; durationMs: number; requests: number; inputNew: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number;
  direct: number; programmatic: number; programs: number; programsLive: number; programMs: number; quota: Record<string, number>;
}
/** What the provider reports about the Tool Execution Mode (event `toolmode`). */
export interface ToolModeState {
  provider: string; requested: ToolModeId; supported: { id: ToolModeId; note?: string }[];
  predicted: ToolModeId | null; predictedReason: string | null;
  effective: ToolModeId | null; effectiveSource: string | null;
  overriddenBy: 'model' | 'cli' | 'session' | null; notes: string[]; locked: string | null;
  grouping: 'live' | 'exact' | 'unavailable'; groupingNote: string | null;
  mechanism: string | null; cliVersion: string | null; model: string | null; validation?: VersionCheck | null; ts?: number;
}

// ---- API agents (OpenAI / Anthropic / Ollama with an API key) ------------------------------
export type ApiKind = 'openai' | 'anthropic' | 'ollama';
/** An API agent as the main process shows it: the key itself never reaches the renderer. */
export interface ApiAgent {
  id: string; name: string; kind: ApiKind; baseUrl: string; model: string; systemPrompt: string;
  /** Manually declared context window (tokens) for this agent's models; null = auto-detect. */
  contextWindow?: number | null;
  /** Manually declared output limit (max tokens per response); null = pi's catalog or 32k. */
  maxOutput?: number | null;
  hasKey: boolean; keyHint?: string; keyEncrypted?: boolean; createdAt: number; updatedAt: number;
}
/** Form data sent to save: apiKey undefined keeps the saved key, '' removes it. */
export interface ApiAgentDraft { id?: string; name: string; kind: ApiKind; baseUrl?: string; model?: string; systemPrompt?: string; apiKey?: string | null; contextWindow?: number | null; maxOutput?: number | null }
export interface ApiKindInfo { label: string; defaultBaseUrl: string; needsKey: boolean }
export interface ApiModel { id: string; label: string; contextWindow?: number | null; maxOutput?: number | null; description?: string }
export interface ProviderModel { id: string; label?: string; resolved?: string; isDefault?: boolean; efforts: string[] }

export interface Project {
  id: string; name: string; path: string; createdAt: number; pinned?: boolean;
  planningNotes?: PlanningNote[];
  /** Where the folder was before it moved (newest first): the CLIs' history still records them. */
  previousPaths?: string[];
}

/** What renaming/moving a project's folder will do (src/main/project-move.js plan). */
export interface ProjectMovePlan {
  mode: 'move' | 'relink'; from: string; to: string | null;
  /** The form is not done (no path yet, or the current one): nothing to do, but not an error. */
  hint: string | null;
  sourceExists: boolean; targetExists: boolean; caseOnly: boolean; sameParent: boolean; sameVolume: boolean | null;
  projects: { id: string; name: string; from: string; to: string | null }[];
  /** owned: the CLI conversation (nativeId) was created by the app, so it moves in the CLI's storage too. */
  sessions: { id: string; title: string; provider: string; cwd: string; to: string | null; process: boolean; busy: boolean; nativeId: string | null; owned: boolean }[];
  terminals: { id: string; cwd: string; pid: number; shell: string }[];
  errors: string[]; warnings: string[];
}
export interface ProjectMoveResult {
  project: Project; from: string; to: string; method: 'rename' | 'copy' | 'relink'; leftover: string | null;
  projects: number; sessions: number; stopped: number; terminals: number; warnings: string[];
  /** CLI conversations moved in the CLIs' own storage. */
  cli: { claude: number; codex: number };
}

/** Installed CLI version vs the one this app was validated with (src/main/validated-versions.js). */
export interface VersionCheck {
  cli: string; name: string; validated: string | null; validatedAt: string | null; installed: string | null; covers: string[];
  status: 'validated' | 'newer' | 'older' | 'unvalidated' | 'unknown'; message: string;
}

export interface ProviderInfo {
  id: CliId; name: string; vendor: string; installed: boolean; path: string | null; version: string | null; validation?: VersionCheck;
  auth: { loggedIn: boolean | null; method?: string | null; plan?: string; tier?: string; email?: string; expiresAt?: string; detail?: string; error?: string } | null;
  installHint: string; loginHint: string;
}
export type Providers = Partial<Record<CliId, ProviderInfo>>;

// ---- app tasks (bottom drawer "Tarefas": src/main/app-tasks.js) and CLI updates (src/main/cli-updates.js)
export type AppTaskStatus = 'running' | 'completed' | 'failed' | 'canceled';
export interface AppTaskMeta {
  id: string; kind: 'updates-check' | 'cli-update' | string; title: string; detail: string | null; status: AppTaskStatus;
  startedAt: number; endedAt: number | null; progress: string | null; summary: string | null;
  rev: number; cancelable: boolean; canceling: boolean; outputSeq: number; outputDropped: number;
}
export interface AppTask extends AppTaskMeta { output: string }
export interface CliUpdateItem {
  id: CliId; name: string; installed: boolean; path: string | null; version: string | null; latest: string | null;
  channel: string | null; source: string | null; updateAvailable: boolean; command: string | null; manual: string | null;
  installKind: 'npm' | 'brew' | 'native' | null; validation: VersionCheck | null; error: string | null; checkedAt: number | null;
  updatingTaskId: string | null;
}
export interface UpdatesState {
  checking: boolean; taskId: string | null; checkedAt: number | null; reason: 'startup' | 'manual' | null;
  items: Partial<Record<CliId, CliUpdateItem>>;
}
export interface UpdatePreflight {
  cli: CliId; name: string; command: string | null; manual: string | null; exe: string | null;
  version: string | null; latest: string | null; channel: string | null; validation: VersionCheck | null;
  liveSessions: { id: string; title: string; busy: boolean }[]; running: string | null;
}

// ---- skills (src/main/skills-manager.js): the skills.sh CLI, bundled with the app ---------------
export type SkillScope = 'global' | 'project';
export interface SkillItem {
  name: string; path: string | null; scope: string; agents: string[]; source: string | null; sourceUrl: string | null;
  sourceType: string | null; status: 'tracked' | 'modified' | 'untracked' | 'missing' | null;
  library: boolean; // installed from the skills library folder
}
export interface SkillSearchResult { source: string; skill: string; installs: string; url: string | null }
export interface SkillPreviewItem { name: string; description: string }
export type SkillOp =
  | { kind: 'install'; scope: SkillScope; cwd?: string; source: string; skills?: string[]; agents: CliId[] }
  | { kind: 'update'; scope: SkillScope; cwd?: string; skills?: string[] }
  | { kind: 'remove'; scope: SkillScope; cwd?: string; skills: string[] };
export interface SkillsPreflight {
  command: string; cwd: string; scope: SkillScope; folders: string[];
  liveSessions: { id: string; title: string; busy: boolean; provider: CliId }[];
}
export interface SkillsLibrarySync {
  at: number; status: 'completed' | 'warning' | 'failed'; summary: string; reason: string;
  added: string[]; removed: string[]; conflicts: string[];
}
export interface SkillsLibraryConfig { dir: string | null; agents: CliId[] | null; syncOnStartup: boolean; syncing: string | null; lastSync: SkillsLibrarySync | null }
export interface SkillsLibraryStatus extends Omit<SkillsLibraryConfig, 'agents'> {
  agents: CliId[]; exists: boolean; stale: string[];
  skills: { name: string; folder: string; installed: boolean; conflict: string | null }[];
}
export interface SkillsState {
  version: string | null; rev: number; library: SkillsLibraryConfig;
  running: { taskId: string; title: string; scope: SkillScope; cwd: string }[];
}

// ---- git (src/main/git-service.js): what is not committed, read only ------------------------
export type GitFileStatus = 'modified' | 'new' | 'deleted' | 'renamed' | 'conflict';
/** `path` and `from` are relative to the repository root, with '/'. */
/** untracked: a new file git does not know yet (not in the index). */
export interface GitFile { path: string; from?: string; status: GitFileStatus; added: number; deleted: number; binary: boolean; untracked?: boolean }
export type GitStatus =
  | { repo: false }
  | { repo: true; root: string; prefix: string; worktree: { name: string; main: string } | null; branch: string | null; detached: boolean; unborn: boolean; files: GitFile[]; omitted: number };
/** What the "Nova sessão" dialog offers for a worktree (git-worktree.js info()). */
export type GitWorktreeInfo =
  | { repo: false }
  | { repo: true; root: string; prefix: string; main: string; home: string; branch: string | null; detached: boolean; unborn: boolean; linked: boolean; branches: { name: string; inUse: boolean }[] };
export interface GitDiff { path: string; absPath: string; exists: boolean; original: string; modified: string; eolOnly?: boolean; unavailable?: 'binary' | 'tooLarge' | 'directory' }

// ---- right panel ----------------------------------------------------------------------------
export type InspectorTab = 'work' | 'files' | 'details';
/** A session that finished (or failed) while the user was looking elsewhere. */
export interface Unseen { kind: 'done' | 'error'; ts: number; detail?: string }

// ---- transcript -------------------------------------------------------------------------
export interface TextPart { type: 'text'; blockId: string; text: string; label?: string | null; startedAt: number; endedAt?: number; done: boolean; v: number; parent?: string }
export interface ThinkingPart { type: 'thinking'; blockId: string; text: string; startedAt: number; endedAt?: number; durationMs?: number; estTokens?: number; redacted?: boolean; done: boolean; interrupted?: boolean; v: number; parent?: string }
/** An image the model read through a tool, as stored (path/url to load on demand, thumb for the card). */
export interface StoredImage { kind: 'path' | 'data' | 'url'; path?: string; url?: string; mime?: string; thumb?: string; original?: string }
export interface ToolPart {
  type: 'tool'; toolId: string; name: string; input?: any; partial?: string; title?: string; category?: string;
  liveOutput?: string; output?: string; isError?: boolean; exitCode?: number | null; structured?: any; images?: StoredImage[];
  outputLength?: number; detailId?: string; detailsRemoved?: boolean;
  startedAt: number; endedAt?: number; durationMs?: number; done: boolean; interrupted?: boolean; v: number;
  children?: Part[]; parent?: string;
  bgTaskId?: string; bgStatus?: BgStatus;   // the call left a background task running
  programPending?: boolean;                 // category 'program': live grouping, not linked to the exact execution yet
}

// ---- background tasks (Claude: Bash run_in_background, background agents) ------------------
// 'lost': the CLI process ended (or the app restarted) while the task was still running.
export type BgStatus = 'running' | 'completed' | 'failed' | 'killed' | 'stopped' | 'lost' | string;
export interface BgTask {
  id: string; toolId?: string; type?: string; description: string; command?: string;
  status: BgStatus; startedAt: number; endedAt?: number; summary?: string; progress?: string; outputFile?: string;
  stats?: { cpuPercent: number | null; rssKb: number | null; osPid: number | null };
}
export type SubagentStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'stopped' | 'lost';
export interface SubagentActivity {
  id: string;
  ts: number;
  label: string;
  detail?: string;
  status?: 'running' | 'completed' | 'failed' | 'stopped';
}
export interface Subagent {
  id: string;
  toolId?: string;
  parentId?: string;
  name?: string;
  description?: string;
  prompt?: string;
  model?: string;
  effort?: string;
  status: SubagentStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  durationMs?: number;
  contextUsed?: number;
  contextWindow?: number;
  contextIsInput?: boolean;
  totalTokens?: number;
  observedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  toolUses?: number;
  lastTool?: string;
  progress?: string;
  summary?: string;
  observationError?: boolean;
  activity: SubagentActivity[];
}
export type Part = TextPart | ThinkingPart | ToolPart;

export interface SnapshotPatch {
  length: number;
  changed: [number, Item][];
  fields: Record<string, unknown>;
}
export interface CompactedResult { itemId: string; toolId: string; version?: number; detailId: string; output: string; outputLength: number; images?: StoredImage[] }
export type StorageKind = 'logs' | 'details' | 'search';
export type LogRetentionDays = 0 | 7 | 30 | 90;
export interface StorageUsage {
  path: string;
  totals: { transcripts: number; logs: number; details: number; search: number; attachments: number };
  sessions: { id: string; title: string; transcript: number; logs: number; details: number; busy: boolean }[];
}
export interface StoragePlan { token: string; bytes: number; count: number; skipped: number; items: { id: string; title: string; bytes: number }[] }
export interface StorageCleanup { bytes: number; count: number; skipped: number; details: Record<string, string[]>; errors: string[] }

export interface TurnStats {
  durationMs?: number | null; apiMs?: number; ttftMs?: number | null; costUsd?: number | null; numTurns?: number;
  stopReason?: string; isError?: boolean; error?: string | null; tools?: number; thinkingMs?: number;
  wallMs?: number; prepMs?: number; timeToRequestMs?: number; usage?: any; denials?: number;
}

/** A file attached to a prompt (thumb: small data-URL preview for images, made by the main process). */
export interface Attachment { path: string; name: string; mime: string; size: number; isImage: boolean; thumb?: string }
export interface ConnectionMessage {
  id: string;
  direction: 'incoming' | 'outgoing';
  type: 'question' | 'reply' | 'message';
  status: 'queued' | 'delivered' | 'canceled' | 'failed';
  replyTo?: string | null;
  epoch: string;
  detail?: string;
}
/** via: 'steer' = sent with Ctrl+Enter into a running turn; 'queue' = sent from the queue. */
export interface UserItem {
  type: 'user'; id: string; text: string; ts: number; v: number; origin?: 'remote' | 'cli' | 'auto-resume' | 'agent' | 'connection' | 'permission-change';
  /** The sending agent or the other participant in a connected-session exchange. */
  from?: AgentRef;
  connection?: ConnectionMessage;
  attachments?: Attachment[]; via?: 'steer' | 'queue';
  delivery?: 'sending' | 'waiting' | 'delivered' | 'new-turn' | 'unconfirmed';
  deliveredAt?: number;
}

/** A message waiting for the running turn to end (Enter while the agent works). */
export interface QueuedMessage { id: string; text: string; attachments?: Attachment[]; ts: number }
export interface AssistantItem { type: 'assistant'; id: string; ts: number; parts: Part[]; v: number; turnId?: string; stats?: TurnStats }
export interface NoticeItem { type: 'notice'; id: string; level: 'info' | 'warn' | 'error'; text: string; ts: number; v: number }
export type UiStatus = 'pending' | 'submitted' | 'dismissed' | 'timeout' | 'cancelled' | 'expired' | 'error';
export interface UiItem {
  type: 'ui'; id: string; requestId: string; title: string | null;
  questions: any[]; status: UiStatus; answer?: string; ts: number; v: number;
}
export type Item = UserItem | AssistantItem | NoticeItem | UiItem;

// ---- telemetry ---------------------------------------------------------------------------
export interface Permission {
  requestId: string; permKind: 'tool' | 'command' | 'patch' | 'question' | 'plan' | 'permissions' | 'elicitation' | 'url';
  toolName: string; toolId?: string; title?: string; input?: any; reason?: any; options: { id: string; label: string; style?: string }[];
  questions?: any[]; schema?: any; suggestions?: any; ts: number;
}
export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: object;
  outputSchema?: object;
  annotations?: object;
}

export interface McpServer {
  name: string;
  status: string;
  rawStatus?: string | null;
  scope?: string;
  transport?: string;
  tools?: number;
  auth?: string;
  error?: string | null;
  title?: string | null;
  description?: string | null;
  version?: string | null;
  toolDetails?: McpTool[] | null;
}
export interface LimitWindow { id: string; label: string; usedPercent: number; resetsAt: number | null; windowMs?: number | null; severity?: string; active?: boolean }
/** One reading of a quota window, kept to estimate its pace (lib/quota.ts). */
export interface LimitSample { ts: number; pct: number; resetsAt?: number | null }
export interface Limits { plan?: string; windows: LimitWindow[]; status?: string; note?: string; credits?: any; extraUsage?: any; reached?: string | null; updatedAt?: number }
export interface ContextInfo { total: number; max: number; percent?: number; model?: string; autocompactSource?: string; categories: { id?: string; name: string; tokens: number; kind?: string; deferred?: boolean }[]; details?: any; ts: number }
export interface Usage { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number; costUsd?: number | null; model?: string; contextUsed?: number; contextWindow?: number; modelUsage?: any; ts?: number; [k: string]: any }

/** The text streaming right now: when it started, its last delta, its size. */
export interface OutputBurst { startedAt: number; lastAt: number; chars: number }

export interface LimitWait { resetsAt: number | null; since: number; text: string; kind: string | null }

export interface SessionState {
  meta: SessionMeta;
  status: { state: string; detail: string; since: number };
  info: { tools: string[]; mcpServers: McpServer[]; models: { id: string; label: string; description?: string; efforts?: string[] }[]; commands: { name: string; description?: string; argumentHint?: string }[]; mcpUpdatedAt?: number; [k: string]: any };
  items: Item[];
  blocks: Map<string, TextPart | ThinkingPart>;
  tools: Map<string, ToolPart>;
  current: AssistantItem | null;
  turn: { id: string; startedAt: number; firstTokenAt: number | null; outChars: number; thinkingMs: number; tools: number; burst?: OutputBurst | null; permissionMode?: SessionMeta['permissionMode'] } | null;
  usage: { request: Usage | null; lastTurn: Usage | null; session: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; costUsd: number | null; turns: number }; providerSession: Usage | null };
  context: ContextInfo | null;
  contextLive: { used: number; window?: number; ts: number; approximate?: boolean } | null;
  limits: Limits | null;
  plan: { steps: { text: string; status: string }[]; explanation?: string; ts: number } | null;
  diff: string | null;
  permissions: Permission[];
  timeline: { ts: number; icon: string; label: string; durationMs?: number }[];
  raw: { ts: number; dir: 'in' | 'out' | 'err'; line: string }[];
  logs: { ts: number; level: string; source?: string; text: string }[];
  suggestion: string | null;
  bgTasks: BgTask[];        // oldest first; finished ones are kept (capped) for reference
  subagents: Subagent[];
  // Messages to send after the running turn, in order (one turn each); see store/queue.ts.
  queue: QueuedMessage[];
  toolMode: ToolModeState | null;
  queuePaused: boolean;     // set by an interruption / failed turn: the queue waits for the user
  awaitingTurn: boolean;    // a message was sent and its turn has not started yet
  /** "Continuar quando o limite reiniciar" for this session (off by default); see store/limit-resume.ts. */
  autoResume: boolean;
  autoResumeText: string;
  /** The last turn was refused by the subscription usage limit: waiting for it to reset. */
  limitWait: LimitWait | null;
  limitResumes: number;     // automatic continuations in a row that hit the limit again
  /** provider 'manual': the message waiting for the user's answer (null: none). */
  manual: ManualPending | null;
  remote?: { available?: boolean; autoEnable?: boolean; enabled?: boolean; state?: string; url?: string | null; bridgeSessionId?: string | null; ts?: number };
  startup?: { phases: Record<string, number>; readyMs?: number; mcpWaitMs?: number; prepMs?: number; pendingAtStart?: string[] };
  // series for charts
  contextHistory: { ts: number; used: number; window?: number }[];
  /** readings of each quota window (by window id), newest last */
  limitHistory: Record<string, LimitSample[]>;
  turnHistory: { ts: number; durationMs?: number | null; input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; costUsd?: number | null; perTurn?: boolean }[];
  turnAcc?: Usage | null;   // Codex: usage summed over the running turn's requests
  lastEventAt?: number;
  version: number;
  rawVersion: number;
  logVersion: number;
}

// Normalized event coming from the main process (see src/main/providers/base.js).
export interface WsEvent { sessionId: string; kind: string; ts: number; [k: string]: any }

export interface ExternalSession {
  provider: 'claude' | 'codex'; nativeId: string; cwd: string; title: string; createdAt: number; updatedAt: number;
  messageCount: number | null; model: string | null; gitBranch: string | null; source: string | null; inUse: boolean;
  sizeBytes: number | null; extra?: any; importedId?: string | null;
  maxItems?: number;        // import at least this many items (to include a search result)
}
export interface ExternalState { loading: boolean; sessions: ExternalSession[]; errors?: Record<string, string>; scannedAt?: number }

// ---- search over every conversation (src/main/search) ----------------------------------
export type SearchScope = 'all' | 'msg' | 'cmd' | 'out' | 'file' | 'think';
export type SearchColumn = Exclude<SearchScope, 'all'>;
export interface SearchTerm { tokens: string[]; exact: boolean }
export interface SearchQuery {
  q: string; scope?: SearchScope; provider?: string; origin?: 'app' | 'cli'; sort?: 'relevance' | 'recent';
  limit?: number; perConversation?: number; key?: string;
  folder?: string | string[]; exclude?: string[]; // only conversations in this folder (any of them), minus these inside it
  titles?: boolean;                      // false: matches in conversation titles are left out
}
export interface SearchHit {
  item: string; part: string | null; parents: string[]; ord: number; ts: number; error: boolean;
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'notice' | 'ui' | 'title'; label: string | null;
  column: SearchColumn; snippet: string;
}
/** A conversation with matches. origin 'cli': it only exists in the CLI's history (opening imports it). */
export interface SearchGroup {
  key: string; origin: 'app' | 'cli'; provider: ProviderId; sessionId: string | null; nativeId: string | null;
  cwd: string | null; title: string; updatedAt: number; items: number; agentName: string | null; count: number; hits: SearchHit[];
}
export interface SearchResults { groups: SearchGroup[]; hits: number; conversations: number; terms: SearchTerm[]; tooShort?: boolean }
export interface SearchStatus {
  running: boolean; done: number; total: number; finishedAt?: number | null; conversations?: number; docs?: number;
  errors: { app?: string; claude?: string; codex?: string; failed?: number; lastFailure?: string };
}
/** A search result being shown in the chat (features/search/open-hit.ts). */
export interface JumpTarget { sessionId: string; itemId: string; partKey: string | null; parents: string[]; column: SearchColumn; terms: SearchTerm[]; nonce: number }

// ---- knowledge base (src/main/kb) ----------------------------------------------------
export interface KbStatus {
  enabled: boolean; dir: string; defaultDir: string; error: string | null; today: string;
  ready?: boolean; git?: boolean; notas?: number; porTipo?: Record<string, number>; tarefasAbertas?: number;
}
export interface KbNote {
  path: string; slug: string; tipo: string | null; titulo: string; resumo: string | null; projeto: string | null;
  dono: 'ia' | 'humano'; status: string | null; tags: string[]; fields: Record<string, any>; atualizado: string | null; mtime: number;
}
export interface KbTask { path: string; line: number; id: string | null; texto: string; feito: boolean; prazo: string | null; slug: string; titulo: string; projeto: string | null }
export interface KbCommit { sha: string; autor: string; ia: boolean; ts: number; assunto: string; arquivos: string[] }

/** A saved set of new-session choices, for one CLI or one API agent (lib/profiles.ts). */
export interface SessionProfile {
  id: string; name: string; provider: ProviderId; agentId?: string;
  model: string; effort: string; permissionMode: PermissionMode;
  toolMode?: ToolModeId; remoteControl?: boolean;
  isDefault?: boolean; // applied when "Nova sessão" opens on its provider
}

export interface AgentPersona {
  id: string; name: string; description: string; instructions?: string;
  target: string; model?: string; effort?: string; readOnly: boolean;
}

export interface DelegationTargets {
  personas: 'all' | string[];
  agents: string[];
}

/** What "Nova sessão" opens with. */
export interface NewSessionPreset {
  /** `cwd` is the app's folder of a "Sem projeto" session. */
  noProject?: boolean;
  provider?: ProviderId; cwd?: string; agentId?: string; profileId?: string;
  continuation?: { source: Pick<SessionMeta, 'id' | 'provider' | 'agentId' | 'title' | 'nativeId' | 'cwd'>; draft: string | null };
}

export interface Settings {
  logRetentionDays?: LogRetentionDays;
  paths?: Partial<Record<CliId, string>>; defaultCwd?: string | null; recentFolders?: string[];
  expandedProjects?: string[]; collapsedProjects?: string[]; expandedSessions?: string[]; collapsedSessions?: string[]; lastSessionId?: string | null; lastProjectId?: string | null;
  projectSort?: 'activity' | 'name'; claudeMcpStartupWaitMs?: number; layout?: Record<string, number>;
  transcriptMode?: 'full' | 'compact' | 'minimal'; // how the chat shows the agent's activity
  sidebarTab?: 'activity' | 'tasks'; // left sidebar, under the projects: "Atividade" (default) or "Tarefas"
  inspectorTab?: InspectorTab; // right panel: 'work' (default), 'files' or 'details'
  diffLayout?: 'split' | 'unified'; // the diff tab
  toolModes?: Partial<Record<ProviderId, ToolModeId>>; // Tool Execution Mode preference, per provider
  theme?: ThemePreference; // light, dark (default) or the operating system's (theme/)
  sessionProfiles?: SessionProfile[]; // "Nova sessão" profiles (lib/profiles.ts)
  agentPersonas?: AgentPersona[];
  messageStyle?: MessageStyle; // how the user's own messages look (lib/message-style.ts)
  keybindings?: Record<string, string[]>; // shortcuts changed by the user, by command id (lib/keybindings.ts)
  orchestration?: { enabled?: boolean; maxWorkers?: number }; // delegation between agents (Configurações → Agentes)
  [k: string]: any;
}
