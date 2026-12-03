// Shared types for the renderer. Session state objects are MUTABLE on purpose (streaming
// performance): every change bumps a version number (`version` on the session, `v` on items and
// parts). Components re-render by selecting those numbers — see store/app-store.ts.

export type ProviderId = 'claude' | 'codex' | 'gemini';
export type PermissionMode = 'ask' | 'acceptEdits' | 'plan' | 'auto' | 'bypass';

export interface SessionMeta {
  id: string;
  provider: ProviderId;
  cwd: string;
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
  running?: boolean;
  imported?: { from: ProviderId; nativeId: string; at: number; messages: number | null; fork: boolean };
  forkOnResume?: boolean;
  forkedFrom?: string;
  logFile?: string;
}

export interface Project { id: string; name: string; path: string; createdAt: number; pinned?: boolean }

export interface ProviderInfo {
  id: ProviderId; name: string; vendor: string; installed: boolean; path: string | null; version: string | null;
  auth: { loggedIn: boolean | null; method?: string | null; plan?: string; tier?: string; email?: string; expiresAt?: string; detail?: string; error?: string } | null;
  installHint: string; loginHint: string;
}
export type Providers = Partial<Record<ProviderId, ProviderInfo>>;

// ---- transcript -------------------------------------------------------------------------
export interface TextPart { type: 'text'; blockId: string; text: string; label?: string | null; startedAt: number; endedAt?: number; done: boolean; v: number; parent?: string }
export interface ThinkingPart { type: 'thinking'; blockId: string; text: string; startedAt: number; endedAt?: number; durationMs?: number; estTokens?: number; redacted?: boolean; done: boolean; interrupted?: boolean; v: number; parent?: string }
export interface ToolPart {
  type: 'tool'; toolId: string; name: string; input?: any; partial?: string; title?: string; category?: string;
  liveOutput?: string; output?: string; isError?: boolean; exitCode?: number | null; structured?: any;
  startedAt: number; endedAt?: number; durationMs?: number; done: boolean; interrupted?: boolean; v: number;
  children?: Part[]; parent?: string;
}
export type Part = TextPart | ThinkingPart | ToolPart;

export interface TurnStats {
  durationMs?: number | null; apiMs?: number; ttftMs?: number | null; costUsd?: number | null; numTurns?: number;
  stopReason?: string; isError?: boolean; error?: string | null; tools?: number; thinkingMs?: number;
  wallMs?: number; prepMs?: number; timeToRequestMs?: number; usage?: any; denials?: number;
}

export interface UserItem { type: 'user'; id: string; text: string; ts: number; v: number; origin?: 'remote' | 'cli' }
export interface AssistantItem { type: 'assistant'; id: string; ts: number; parts: Part[]; v: number; turnId?: string; stats?: TurnStats }
export interface NoticeItem { type: 'notice'; id: string; level: 'info' | 'warn' | 'error'; text: string; ts: number; v: number }
export type UiStatus = 'pending' | 'shown' | 'submitted' | 'dismissed' | 'timeout' | 'cancelled' | 'expired' | 'error';
export interface UiItem {
  type: 'ui'; id: string; requestId: string; tool: 'render_ui' | 'ask_user'; title: string | null;
  messages: any[] | null; questions: any[] | null; wait: boolean; status: UiStatus; answer?: string; ts: number; v: number;
}
export type Item = UserItem | AssistantItem | NoticeItem | UiItem;

// ---- telemetry ---------------------------------------------------------------------------
export interface Permission {
  requestId: string; permKind: 'tool' | 'command' | 'patch' | 'question' | 'plan' | 'permissions' | 'elicitation' | 'url';
  toolName: string; toolId?: string; title?: string; input?: any; reason?: any; options: { id: string; label: string; style?: string }[];
  questions?: any[]; schema?: any; suggestions?: any; ts: number;
}
export interface McpServer { name: string; status: string; rawStatus?: string | null; scope?: string; transport?: string; tools?: number; auth?: string; error?: string | null }
export interface LimitWindow { id: string; label: string; usedPercent: number; resetsAt: number | null; severity?: string; active?: boolean }
export interface Limits { plan?: string; windows: LimitWindow[]; status?: string; note?: string; credits?: any; extraUsage?: any; reached?: string | null; updatedAt?: number }
export interface ContextInfo { total: number; max: number; percent?: number; model?: string; autocompactSource?: string; categories: { id?: string; name: string; tokens: number; kind?: string; deferred?: boolean }[]; details?: any; ts: number }
export interface Usage { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number; costUsd?: number | null; model?: string; contextUsed?: number; contextWindow?: number; modelUsage?: any; ts?: number; [k: string]: any }

export interface SessionState {
  meta: SessionMeta;
  status: { state: string; detail: string; since: number };
  info: { tools: string[]; mcpServers: McpServer[]; models: { id: string; label: string; description?: string; efforts?: string[] }[]; commands: { name: string; description?: string; argumentHint?: string }[]; mcpUpdatedAt?: number; [k: string]: any };
  items: Item[];
  blocks: Map<string, TextPart | ThinkingPart>;
  tools: Map<string, ToolPart>;
  current: AssistantItem | null;
  turn: { id: string; startedAt: number; firstTokenAt: number | null; outChars: number; thinkingMs: number; tools: number } | null;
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
  remote?: { available?: boolean; autoEnable?: boolean; enabled?: boolean; state?: string; url?: string | null; bridgeSessionId?: string | null; ts?: number };
  startup?: { phases: Record<string, number>; readyMs?: number; mcpWaitMs?: number; prepMs?: number; pendingAtStart?: string[] };
  // series for charts
  contextHistory: { ts: number; used: number; window?: number }[];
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
}
export interface ExternalState { loading: boolean; sessions: ExternalSession[]; errors?: Record<string, string>; scannedAt?: number }

export interface Settings {
  paths?: Partial<Record<ProviderId, string>>; defaultCwd?: string | null; recentFolders?: string[];
  expandedProjects?: string[]; lastSessionId?: string | null; lastProjectId?: string | null;
  projectSort?: 'activity' | 'name'; claudeMcpStartupWaitMs?: number; layout?: Record<string, number>; [k: string]: any;
}
