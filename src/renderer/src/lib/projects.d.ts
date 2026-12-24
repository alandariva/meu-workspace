import type { Project, SessionMeta } from '@/store/types';

export function folderKey(p: string | null | undefined): string;
export function inFolder(folder: string, cwd: string): boolean;
export function homeOf(meta: Pick<SessionMeta, 'cwd' | 'worktree'> | null | undefined): string;
export function projectFor(cwd: string | null | undefined, projects: Project[]): Project | null;
export function projectOf(meta: Pick<SessionMeta, 'cwd' | 'worktree' | 'noProject'> | null | undefined, projects: Project[]): Project | null;
export function groupSessions(projects: Project[], metas: SessionMeta[]): { byProject: Map<string, SessionMeta[]>; orphans: SessionMeta[] };
export function relativeTo(folder: string, cwd: string): string;
export const RECENT_MS: number;
export const MIN_SHOWN: number;
export function recentSplit<T>(list: T[], opts: { now: number; recency: (m: T) => number; keep?: (m: T) => boolean; windowMs?: number; min?: number }): { shown: T[]; hidden: T[] };
export function remapPath(p: string | null | undefined, from: string, to: string): string | null;

export interface SubagentCounts {
  running: number; total: number;
  delegatedRunning: number; delegatedTotal: number;
  nativeRunning: number; nativeTotal: number;
}
export const DELEGATION_ACTIVE_STATUSES: Set<string>;
export const NATIVE_SUBAGENT_ACTIVE_STATUSES: Set<string>;
export function sessionSubagentCounts(metas: SessionMeta[], states?: Map<string, { subagents?: { status: string }[] } | undefined> | Record<string, { subagents?: { status: string }[] } | undefined>): Map<string, SubagentCounts>;
export function subagentCountsByProject(projects: Project[], metas: SessionMeta[], states?: Map<string, { subagents?: { status: string }[] } | undefined> | Record<string, { subagents?: { status: string }[] } | undefined>): Map<string, SubagentCounts>;
export function delegatedChildCounts(metas: SessionMeta[]): Map<string, SubagentCounts>;
export function resolveProjectOpen(id: string, counts: SubagentCounts | undefined, expanded: string[], collapsed: string[]): boolean;
export function initialTreeLists(settings: { expandedProjects?: string[]; collapsedProjects?: string[] } | null | undefined, projects: Project[]): { expanded: string[]; collapsed: string[] };
export function resolveSessionOpen(id: string, total: number, expanded: string[], collapsed: string[]): boolean;
export function initialSessionTreeLists(settings: { expandedSessions?: string[]; collapsedSessions?: string[] } | null | undefined): { expandedSessions: string[]; collapsedSessions: string[] };
export interface SessionTreeRow { m: SessionMeta; nested: boolean; open?: boolean; collapsible: boolean; kidCount: number; hiddenKids: number }
export function sessionsTreeRows(list: SessionMeta[], opts?: { expanded?: string[]; collapsed?: string[]; counts?: Map<string, SubagentCounts>; keepIds?: ReadonlySet<string>; shownIds?: ReadonlySet<string> }): SessionTreeRow[];
