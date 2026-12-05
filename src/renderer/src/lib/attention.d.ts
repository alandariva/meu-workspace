export type AttentionKind = 'approval' | 'question' | 'error' | 'done';
export interface Attention { kind: AttentionKind; text: string; ts: number }

export function permissionText(p: { permKind?: string; toolName?: string }): { kind: 'approval' | 'question'; text: string };
export function attentionOf(input?: {
  permission?: { permKind?: string; toolName?: string; ts?: number } | null;
  ui?: { ts?: number } | null;
  unseen?: { kind: 'done' | 'error'; ts: number; detail?: string } | null;
}): Attention | null;
export function needsYou(a: Attention | null | undefined): boolean;
export function attentionCounts(list: Iterable<Attention | null | undefined>): { needs: number; unread: number };
export function activityIds<T extends { id: string; archivedAt?: number | null }>(metas: T[], opts: { recency: (m: T) => number; limit?: number }): string[];
export function stableOrder(prev: string[] | null | undefined, next: string[], eligible: ReadonlySet<string>): string[];
