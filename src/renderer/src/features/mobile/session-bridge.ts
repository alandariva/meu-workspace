import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import { api } from '@/store/api';
import { getApp, sessions } from '@/store/app-store';
import { ensureLoaded, interruptSession, respondPermissionForSession, resumeSessionQueue, submitToSession } from '@/store/actions';
import { isBusy } from '@/store/queue';
import type { Part, SessionMeta, SessionState, ToolPart } from '@/store/types';
import { responseFromAction } from '@/features/chat/openui-requests.js';
import { toolImageSources } from '@/features/chat/ImageViewer';

export type MobileSessionRow = ReturnType<typeof summary>;
export type MobileSession = ReturnType<typeof snapshot>;

function summary(meta: SessionMeta, state?: SessionState) {
  return {
    id: meta.id, title: meta.title, provider: meta.provider, agentName: meta.agentName,
    pending: (state?.permissions.length ?? 0) + ((state ? state.manual : meta.manualPending) ? 1 : 0),
    busy: state ? isBusy(state) : !!meta.running,
  };
}

function snapshot(s: SessionState, limit: number, revision: string) {
  return {
    ...summary(s.meta, s), revision,
    items: s.items.slice(-limit), total: s.items.length,
    queued: s.queue.length, queuePaused: s.queuePaused,
    permissions: s.permissions, status: s.status,
    logs: s.logs.slice(-80), diff: s.diff,
    context: s.contextLive
      ? { used: s.contextLive.used, max: s.contextLive.window ?? s.context?.max }
      : s.context && { used: s.context.total, max: s.context.max },
  };
}

function findTool(parts: Part[], id: string): ToolPart | undefined {
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    if (part.toolId === id) return part;
    const nested = part.children && findTool(part.children, id);
    if (nested) return nested;
  }
}

function markdownHasImage(text: string, source: string): boolean {
  const matches = (url: string) => {
    try { return decodeURI(url) === decodeURI(source); }
    catch { return url === source; }
  };
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  const pending: Nodes[] = [fromMarkdown(text)];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === 'image' && matches(node.url)) return true;
    if (node.type === 'definition' && !definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    if (node.type === 'imageReference') references.add(node.identifier);
    if ('children' in node) for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
  return [...references].some((ref) => matches(definitions.get(ref) || ''));
}

type SessionImageRequest = { ref: string } & (
  { kind: 'tool' | 'attachment'; index: number } | { kind: 'markdown'; source: string }
);

async function sessionImage(s: SessionState, request: SessionImageRequest) {
  const { ref, kind } = request;
  // Resolve only files already referenced by this session's transcript.
  if (kind === 'markdown') {
    const { source } = request;
    const item = s.items.find((item) => item.id === ref);
    if (!s.meta.cwd || !/\.(png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i.test(source)) return null;
    return item?.type === 'assistant' && item.parts.some((part) => part.type === 'text' && markdownHasImage(part.text, source))
      ? { path: source, root: s.meta.cwd } : null;
  }
  const { index } = request;
  if (kind === 'attachment') {
    const item = s.items.find((item) => item.id === ref);
    const file = item?.type === 'user' ? item.attachments?.[index] : undefined;
    return file?.isImage ? { path: file.path } : null;
  }
  let tool = s.tools.get(ref);
  if (!tool) {
    for (const item of s.items) {
      if (item.type === 'assistant') tool = findTool(item.parts, ref);
      if (tool) break;
    }
  }
  if (!tool) return null;
  const image = toolImageSources(tool)[index];
  if (image?.kind === 'data') {
    const detail = tool.detailId ? (await api.toolResult(s.meta.id, tool.detailId, index))?.images?.[index] : undefined;
    return { dataUrl: image.original || detail?.original || image.thumb || detail?.thumb };
  }
  if (image?.kind === 'path' && image.path) {
    const location = await api.locate(s.meta.cwd, image.path);
    return location && !location.dir ? { path: location.path } : null;
  }
  return null;
}

// The desktop renderer owns the live transcript and queue for both interfaces.
export function installMobileSessionBridge() {
  const generation = Date.now().toString(36);
  const run = async (action: string, id: string | null, payload: any) => {
    if (action === 'list') {
      const metas = await api.listSessions();
      return metas.filter((meta) => !meta.archivedAt || sessions.get(meta.id)?.permissions.length)
        .map((meta) => summary(meta, sessions.get(meta.id)))
        .sort((a, b) => Number(!!b.pending) - Number(!!a.pending) || Number(b.busy) - Number(a.busy));
    }
    if (!id) return null;
    if (action === 'result') {
      const result = await api.toolResult(id, payload.ref);
      return result ? { output: result.output, structured: result.structured } : null;
    }
    const s = await ensureLoaded(id);
    if (!s) throw new Error('Sessão indisponível.');
    if (action === 'image') return sessionImage(s, payload);
    if (action === 'read') {
      const revision = [generation, s.version, s.logVersion, getApp().listTick, payload.limit].join('/');
      return revision === payload.revision ? null : snapshot(s, payload.limit, revision);
    }
    if (action === 'send') {
      if (!(await submitToSession(s, payload.text, [], 'queue'))) {
        throw new Error('O envio falhou. Consulte o erro registrado na conversa.');
      }
    } else if (action === 'interrupt') {
      if (isBusy(s)) await interruptSession(s);
    } else if (action === 'resumeQueue') {
      if (s.queuePaused) resumeSessionQueue(s);
    } else if (action === 'permission') {
      const p = s.permissions.find((permission) => permission.requestId === payload.requestId);
      if (!p) throw new Error('O pedido já foi respondido ou expirou.');
      const response = responseFromAction(p, payload.choice);
      if (!response) throw new Error('Resposta inválida.');
      await respondPermissionForSession(s, p, response);
    } else {
      throw new Error('Ação desconhecida.');
    }
    return true;
  };
  window.__mobileSession = async (action, id, payload) => {
    try { return { ok: true, data: await run(action, id, payload) }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'A ação falhou.' }; }
  };
}

declare global {
  interface Window {
    __mobileSession?: (action: string, id: string | null, payload: unknown) => Promise<
      { ok: true; data: unknown } | { ok: false; error: string }>;
  }
}
