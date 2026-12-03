// Typed access to the preload bridge (src/main/preload.js). Every call rejects with the main
// process error message on failure.
import type { ExternalSession, ExternalState, Project, Providers, SessionMeta, Settings, WsEvent } from './types';

export interface WorkspaceApi {
  appInfo(): Promise<{ version: string; userData: string; platform: string; electron: string; node: string; home: string; cwd: string; osRelease?: string }>;
  getSettings(): Promise<Settings>;
  setSettings(patch: Partial<Settings>): Promise<Settings>;
  detectProviders(force?: boolean): Promise<Providers>;

  listSessions(): Promise<SessionMeta[]>;
  createSession(opts: { provider: string; cwd: string; model?: string; effort?: string; permissionMode?: string; title?: string; remoteControl?: boolean; addProject?: boolean }): Promise<SessionMeta>;
  loadSession(id: string): Promise<{ meta: SessionMeta; snapshot: any }>;
  startSession(id: string): Promise<boolean>;
  send(id: string, text: string): Promise<SessionMeta>;
  interrupt(id: string): Promise<void>;
  respondPermission(id: string, requestId: string, response: any): Promise<void>;
  updateSession(id: string, patch: Partial<SessionMeta>): Promise<SessionMeta>;
  saveSnapshot(id: string, snapshot: any): Promise<void>;
  refreshSession(id: string): Promise<void>;
  sessionAction(id: string, name: string, arg?: any): Promise<any>;
  stopSession(id: string): Promise<void>;
  removeSession(id: string): Promise<void>;
  openLog(id: string): Promise<void>;
  resolveUi(requestId: string, result: any): Promise<boolean>;

  listProjects(): Promise<Project[]>;
  addProject(folder: string, name?: string): Promise<Project>;
  updateProject(id: string, patch: Partial<Project>): Promise<Project>;
  removeProject(id: string): Promise<boolean>;
  listHistory(projectId: string, force?: boolean): Promise<ExternalState>;
  importHistory(desc: ExternalSession & { fork?: boolean }): Promise<SessionMeta>;

  pickFolder(defaultPath?: string): Promise<string | null>;
  listDir(dir: string): Promise<{ name: string; path: string; dir: boolean; heavy: boolean; hidden: boolean }[]>;
  readFile(file: string): Promise<{ path: string; size: number; mtime?: number; content: string | null; binary?: boolean; tooLarge?: boolean }>;
  writeFile(file: string, content: string): Promise<{ path: string; size: number; mtime: number }>;
  stat(file: string): Promise<{ path: string; size: number; mtime: number; dir: boolean }>;
  reveal(p: string): Promise<void>;
  openPath(p: string): Promise<string>;
  openExternal(url: string): Promise<void>;

  // integrated terminal (node-pty in the main process)
  termCreate(opts: { cwd: string; cols: number; rows: number; shell?: string }): Promise<{ id: string; shell: string; pid: number }>;
  termWrite(id: string, data: string): Promise<void>;
  termResize(id: string, cols: number, rows: number): Promise<void>;
  termKill(id: string): Promise<void>;
  onTermData(cb: (msg: { id: string; data: string }) => void): () => void;
  onTermExit(cb: (msg: { id: string; exitCode: number; signal?: number }) => void): () => void;

  debugCapture(file: string): Promise<string>;
  onEvents(cb: (batch: WsEvent[]) => void): () => void;
}

declare global {
  interface Window { api: WorkspaceApi; __ws?: any; __capture?: (file: string) => Promise<string> }
}

export const api: WorkspaceApi = window.api;
