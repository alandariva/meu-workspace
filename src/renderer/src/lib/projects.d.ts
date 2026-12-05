import type { Project, SessionMeta } from '@/store/types';

export function folderKey(p: string | null | undefined): string;
export function inFolder(folder: string, cwd: string): boolean;
export function homeOf(meta: Pick<SessionMeta, 'cwd' | 'worktree'> | null | undefined): string;
export function projectFor(cwd: string | null | undefined, projects: Project[]): Project | null;
export function groupSessions(projects: Project[], metas: SessionMeta[]): { byProject: Map<string, SessionMeta[]>; orphans: SessionMeta[] };
export function relativeTo(folder: string, cwd: string): string;
export const RECENT_MS: number;
export const MIN_SHOWN: number;
export function recentSplit<T>(list: T[], opts: { now: number; recency: (m: T) => number; keep?: (m: T) => boolean; windowMs?: number; min?: number }): { shown: T[]; hidden: T[] };
export function remapPath(p: string | null | undefined, from: string, to: string): string | null;
