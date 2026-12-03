import type { Project, SessionMeta, SessionState } from '@/store/types';

export function projectActivity(projects: Project[], metas: SessionMeta[], states?: Map<string, Pick<SessionState, 'lastEventAt'>> | null): Map<string, number>;
export function sortProjects(projects: Project[], mode: 'activity' | 'name', activity: Map<string, number>): Project[];
