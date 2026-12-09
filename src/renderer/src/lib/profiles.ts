// New-session profiles: a named set of the choices of "Nova sessão" (model, reasoning effort,
// permissions, tool execution mode, Remote Control) for one CLI or one API agent, kept in
// settings.sessionProfiles. Pure functions, imported by node tests: type-only imports.
import type { PermissionMode, ProviderId, SessionProfile, ToolModeId } from '../store/types';

const PROVIDERS: readonly string[] = ['claude', 'codex', 'gemini', 'api'];
const PERMISSIONS: readonly string[] = ['ask', 'acceptEdits', 'plan', 'auto', 'bypass'];

/** Tool execution modes a new session of this provider can ask for (none: no choice at all). */
export function toolModesFor(provider: ProviderId): ToolModeId[] {
  if (provider === 'claude') return ['auto', 'direct', 'code_only']; // Claude Code has no hybrid
  if (provider === 'codex') return ['auto', 'direct', 'hybrid', 'code_only'];
  if (provider === 'api') return ['auto', 'direct', 'hybrid', 'code_only']; // Eval REPL (read-only)
  return [];
}

export const toolModeOr = (provider: ProviderId, mode: unknown): ToolModeId =>
  (toolModesFor(provider).includes(mode as ToolModeId) ? (mode as ToolModeId) : 'auto');

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** A stored (or typed) profile in its valid shape; null when it cannot be one. */
export function cleanProfile(raw: any): SessionProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id);
  const name = text(raw.name);
  const provider = text(raw.provider) as ProviderId;
  const agentId = text(raw.agentId);
  if (!id || !name || !PROVIDERS.includes(provider) || (provider === 'api' && !agentId)) return null;
  return {
    id, name, provider,
    ...(provider === 'api' ? { agentId } : {}),
    model: text(raw.model) || 'default',
    effort: text(raw.effort) || 'default',
    permissionMode: (PERMISSIONS.includes(raw.permissionMode) ? raw.permissionMode : 'ask') as PermissionMode,
    ...(toolModesFor(provider).length ? { toolMode: toolModeOr(provider, raw.toolMode) } : {}),
    ...(provider === 'claude' ? { remoteControl: raw.remoteControl === true } : {}),
    ...(raw.isDefault === true ? { isDefault: true } : {}),
  };
}

/** What a profile belongs to: the CLI, or the one API agent. */
export const scopeOf = (provider: ProviderId, agentId?: string) => (provider === 'api' ? `api:${agentId || ''}` : provider);

/** The stored list, cleaned: invalid entries and repeated ids dropped, one default per scope. */
export function readProfiles(value: unknown): SessionProfile[] {
  const ids = new Set<string>();
  const defaults = new Set<string>();
  const out: SessionProfile[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const p = cleanProfile(raw);
    if (!p || ids.has(p.id)) continue;
    ids.add(p.id);
    if (p.isDefault) {
      const scope = scopeOf(p.provider, p.agentId);
      if (defaults.has(scope)) delete p.isDefault;
      else defaults.add(scope);
    }
    out.push(p);
  }
  return out;
}

export const profilesFor = (list: SessionProfile[], provider: ProviderId, agentId?: string) =>
  list.filter((p) => scopeOf(p.provider, p.agentId) === scopeOf(provider, agentId));

export const defaultProfile = (list: SessionProfile[], provider: ProviderId, agentId?: string) =>
  profilesFor(list, provider, agentId).find((p) => p.isDefault) || null;

/** Adds or replaces (by id, keeping its place). A default takes the flag from the others of its scope. */
export function saveProfile(list: SessionProfile[], profile: SessionProfile): SessionProfile[] {
  const p = cleanProfile(profile);
  if (!p) return list;
  const next = list.some((x) => x.id === p.id) ? list.map((x) => (x.id === p.id ? p : x)) : [...list, p];
  if (!p.isDefault) return next;
  const scope = scopeOf(p.provider, p.agentId);
  return next.map((x) => (x.id !== p.id && x.isDefault && scopeOf(x.provider, x.agentId) === scope ? { ...x, isDefault: undefined } : x));
}

export const removeProfile = (list: SessionProfile[], id: string) => list.filter((p) => p.id !== id);

/** Moves a profile one position among profiles of the same agent. */
export function moveProfile(list: SessionProfile[], id: string, step: -1 | 1): SessionProfile[] {
  const index = list.findIndex((p) => p.id === id);
  if (index < 0) return list;
  const profile = list[index];
  const scope = scopeOf(profile.provider, profile.agentId);
  for (let i = index + step; i >= 0 && i < list.length; i += step) {
    if (scopeOf(list[i].provider, list[i].agentId) !== scope) continue;
    const next = [...list];
    next[index] = list[i];
    next[i] = profile;
    return next;
  }
  return list;
}

/** The choices a profile fixes (what "Nova sessão" shows). */
export type SessionChoices = Pick<SessionProfile, 'model' | 'effort' | 'permissionMode' | 'toolMode' | 'remoteControl'>;

export function sameChoices(p: SessionProfile, c: SessionChoices) {
  return p.model === c.model && p.effort === c.effort && p.permissionMode === c.permissionMode
    && (!toolModesFor(p.provider).length || p.toolMode === c.toolMode)
    && (p.provider !== 'claude' || !!p.remoteControl === !!c.remoteControl);
}

/**
 * Whether Claude Code takes Code Mode with this model: it needs 5.5+ (Fable/Mythos 5.2+). null
 * for aliases and "default", which only the CLI resolves. Mirrors main/tool-modes/claude.js.
 */
export function claudeCodeModeModel(model: string): boolean | null {
  const m = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?![\d])/i.exec(model || '');
  if (!m) return null;
  const major = Number(m[2]);
  const minor = m[3] === undefined ? 0 : Number(m[3]);
  return major > 5 || (major === 5 && minor >= (/fable|mythos/i.test(m[1]) ? 2 : 5));
}

/** Choices that may not take effect as written. */
export function profileWarnings(p: Pick<SessionProfile, 'provider' | 'model' | 'toolMode' | 'remoteControl'>): { level: 'warn' | 'info'; text: string }[] {
  if (p.provider !== 'claude' || p.toolMode !== 'code_only') return [];
  const out: { level: 'warn' | 'info'; text: string }[] = [];
  const ok = claudeCodeModeModel(p.model);
  if (ok === false) out.push({ level: 'warn', text: `O Claude Code só aceita Code Mode a partir do Claude 5.5 (Fable/Mythos 5.2): com ${p.model} a sessão fica em chamadas diretas.` });
  else if (ok === null) out.push({ level: 'info', text: 'Code Mode exige Claude 5.5+ (Fable/Mythos 5.2+). Com um apelido ou o padrão, quem decide é o modelo que o CLI escolher; o modo efetivo aparece na aba Detalhes.' });
  if (p.remoteControl) out.push({ level: 'warn', text: 'Com o Remote Control ligado, o Claude Code pode recusar o Code Mode.' });
  return out;
}

/** Starting points offered while there is no profile yet; created only when asked for. */
export function exampleProfiles(newId: () => string): SessionProfile[] {
  const base = { provider: 'claude' as const, effort: 'medium', permissionMode: 'auto' as const, remoteControl: false };
  return [
    { ...base, id: newId(), name: 'Low', model: 'sonnet', toolMode: 'code_only' },
    { ...base, id: newId(), name: 'Médio', model: 'claude-opus-5-5', toolMode: 'auto' },
  ];
}
