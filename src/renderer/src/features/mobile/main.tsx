import { Fragment, StrictMode, useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, ArrowUp, ChevronRight, LogOut, Send, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { TooltipProvider } from '@/components/ui/tooltip';
import { PermissionArea } from '@/features/chat/AgentSurfaces';
import { partKey } from '@/features/chat/context';
import { Markdown } from '@/features/chat/markdown';
import { ThinkingCard } from '@/features/chat/parts';
import { Pill } from '@/features/chat/pills';
import { ToolCard, ToolResultLoader } from '@/features/chat/ToolCard';
import { AttachmentImages, ChatImages } from '@/features/chat/ImageViewer';
import { CONNECTION_MESSAGE_LABEL, CONNECTION_STATUS_LABEL, exchangeReference } from '@/lib/connection-message';
import { PROVIDER_SHORT } from '@/store/actions';
import type { WorkspaceApi } from '@/store/api';
import type { Item } from '@/store/types';
import type { MobileSession, MobileSessionRow } from './session-bridge';
import '@/globals.css';
import '@/theme/theme';
import '@/features/chat/chat.css';

const CODE = 'mw-mobile-code';
const PAGE_SIZE = 40;

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function mobileFetch(code: string, path: string, options?: { signal?: AbortSignal; body?: object }): Promise<Response> {
  const headers: Record<string, string> = { Authorization: `Bearer ${code}` };
  if (options?.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`./api/${path}`, {
    method: options?.body ? 'POST' : 'GET', headers, signal: options?.signal,
    body: options?.body ? JSON.stringify(options.body) : undefined,
    redirect: 'error',
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new HttpError(response.status, result?.error || 'O computador está indisponível.');
  }
  return response;
}

async function request<T>(code: string, path: string, options?: { signal?: AbortSignal; body?: object }): Promise<T> {
  return (await mobileFetch(code, path, options)).json();
}

const provider = (s: MobileSessionRow) => s.agentName || PROVIDER_SHORT[s.provider] || s.provider;

function Status({ session }: { session: MobileSessionRow }) {
  return session.pending ? <Pill tone="warn">{session.pending === 1 ? 'Aprovação pendente' : `${session.pending} aprovações`}</Pill>
    : session.busy ? <Pill tone="info">Em andamento</Pill> : <Pill>Em espera</Pill>;
}

function Pairing({ connect, message }: { connect: (code: string) => void; message: string }) {
  const [input, setInput] = useState(() => new URLSearchParams(location.hash.slice(1)).get('pair') ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const code = input.trim();
      await request(code, 'sessions', { signal: AbortSignal.timeout(10000) });
      connect(code);
    } catch (e) { setError(e instanceof HttpError ? e.message : 'Não foi possível conectar ao computador.'); }
    finally { setBusy(false); }
  };
  return <main className="mx-auto grid h-[var(--mobile-height,100dvh)] max-w-md place-content-center overflow-auto p-5">
    <form onSubmit={(e) => void submit(e)} className="space-y-4 rounded-xl border bg-card p-5">
      <p className="text-sm font-semibold"><span className="text-info" aria-hidden="true">◆</span> Meu Workspace</p>
      <h1 className="text-2xl font-semibold">Conectar celular</h1>
      <label className="block space-y-2 text-sm">
        <span>Código de pareamento do computador</span>
        <Input value={input} onChange={(e) => setInput(e.target.value)} type="password" autoCapitalize="none"
          autoCorrect="off" spellCheck={false} autoComplete="off" required className="h-11 text-base" />
      </label>
      {(error || message) && <p role="alert" className="text-sm text-err">{error || message}</p>}
      <Button type="submit" className="h-11 w-full" disabled={busy || !input.trim()}>{busy ? 'Conectando…' : 'Conectar'}</Button>
    </form>
  </main>;
}

function TranscriptItem({ item, loadMarkdownImage }: {
  item: Item; loadMarkdownImage: (id: string, source: string, signal: AbortSignal) => Promise<Blob>;
}) {
  const loadImage = useCallback((source: string, signal: AbortSignal) => loadMarkdownImage(item.id, source, signal), [item.id, loadMarkdownImage]);
  if (item.type === 'assistant') return <article className="min-w-0">
    {item.parts.map((part) => <Fragment key={partKey(part)}>
      {part.type === 'text' && <Markdown text={part.text} imageLoader={loadImage} />}
      {part.type === 'tool' && <ToolCard part={part} v={part.v} />}
      {part.type === 'thinking' && <ThinkingCard part={part} text={part.text} v={part.v} />}
    </Fragment>)}
  </article>;
  if (item.type === 'user' && item.connection) {
    const message = item.connection;
    const outgoing = message.direction === 'outgoing';
    return <article className="rounded-xl border border-l-2 border-l-info bg-surface-2 px-3 py-2">
      <p className="text-xs font-medium text-muted-foreground">
        {CONNECTION_MESSAGE_LABEL[message.type]} {outgoing ? 'para' : 'de'} {item.from?.title || 'Sessão'} · {exchangeReference(message)}
        {(outgoing || message.status === 'failed') && ` · ${CONNECTION_STATUS_LABEL[message.status]}`}
      </p>
      <Markdown text={item.text} allowImages={false} />
      {message.detail && <p className="text-xs text-muted-foreground">{message.detail}</p>}
    </article>;
  }
  if (item.type === 'user') return <article className="ml-auto max-w-[92%] rounded-xl border bg-surface-2 px-3 py-2">
    <p className="text-xs font-medium text-muted-foreground">{item.from?.title || 'Você'}</p>
    <p className="text-sm break-words whitespace-pre-wrap">{item.text}</p>
    <AttachmentImages itemId={item.id} />
    {item.attachments?.filter((file) => !file.isImage).map((file) => <Pill key={file.path}>{file.name}</Pill>)}
  </article>;
  if (item.type === 'notice') return <p className="rounded-lg border bg-surface-1 px-3 py-2 text-sm">{item.text}</p>;
  return <p className="text-sm text-muted-foreground">{item.title || 'Solicitação do agente'}{item.answer && ` · ${item.answer}`}</p>;
}

function SessionDetails({ session }: { session: MobileSession }) {
  return <details className="border-b bg-surface-1 px-4 text-sm">
    <summary className="cursor-pointer py-2.5 font-medium">Detalhes da sessão</summary>
    <div className="max-h-[36dvh] space-y-3 overflow-auto pb-3">
      {session.status.detail && <p>{session.status.detail}</p>}
      {session.context && <p>Contexto <b>{session.context.used.toLocaleString('pt-BR')}</b>
        {session.context.max ? ` / ${session.context.max.toLocaleString('pt-BR')}` : ''} tokens</p>}
      {session.diff && <details><summary className="cursor-pointer">Alterações</summary><pre className="mw-codebox">{session.diff}</pre></details>}
      {session.logs.length > 0 && <details><summary className="cursor-pointer">Logs recentes</summary>
        <pre className="mw-codebox">{session.logs.map((log) => `[${log.level}] ${log.text}`).join('\n')}</pre>
      </details>}
    </div>
  </details>;
}

function Conversation({ session, code, limit, older, back, signOut }: {
  session: MobileSession; code: string; limit: number; older: () => void; back: () => void; signOut: () => void;
}) {
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [activeAction, setActiveAction] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const previousHeight = useRef(0);
  const [atEnd, setAtEnd] = useState(true);
  const path = `sessions/${session.id}`;
  const loadResult = useCallback((ref: string) => request<Awaited<ReturnType<WorkspaceApi['toolResult']>>>(code, `results/${session.id}/${ref}`), [code, session.id]);
  const loadImage = useCallback(async (kind: 'tool' | 'attachment', ref: string, index: number, signal: AbortSignal) => {
    const query = new URLSearchParams({ kind, ref, index: String(index) });
    return (await mobileFetch(code, `images/${session.id}?${query}`, { signal })).blob();
  }, [code, session.id]);
  const loadMarkdownImage = useCallback(async (ref: string, source: string, signal: AbortSignal) => {
    const query = new URLSearchParams({ kind: 'markdown', ref, source });
    return (await mobileFetch(code, `images/${session.id}?${query}`, { signal })).blob();
  }, [code, session.id]);
  const act = async (body: object) => {
    try { await request(code, path, { body }); }
    catch (e) {
      if (e instanceof HttpError && e.status === 401) signOut();
      throw e;
    }
  };
  const submit = async (action: 'send' | 'interrupt' | 'resumeQueue') => {
    setActiveAction(action);
    setError('');
    try {
      await act(action === 'send' ? { action, text } : { action });
      if (action === 'send') setText('');
    } catch (e) { setError(e instanceof Error ? e.message : 'A ação falhou.'); }
    finally { setActiveAction(''); }
  };
  const end = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
    follow.current = true;
    setAtEnd(true);
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (previousHeight.current && session.items.length >= Math.min(limit, session.total)) {
      el.scrollTop += el.scrollHeight - previousHeight.current;
      previousHeight.current = 0;
    } else if (follow.current) end();
  }, [session.items, session.total, limit]);

  return <>
    <header className="flex min-h-16 shrink-0 items-center gap-2 border-b bg-card px-3">
      <Button variant="ghost" size="icon" aria-label="Voltar para sessões" onClick={back}><ArrowLeft /></Button>
      <div className="min-w-0 flex-1">
        <h1 className="truncate font-semibold">{session.title}</h1>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">{provider(session)} <Status session={session} /></div>
      </div>
      {session.busy && <Button variant="outline" size="icon" aria-label="Interromper turno" disabled={!!activeAction} onClick={() => void submit('interrupt')}><Square /></Button>}
    </header>
    <SessionDetails session={session} />
    <div className="relative min-h-0 flex-1">
      <div ref={scroller} className="h-full overflow-y-auto overscroll-contain px-4 py-4" onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        setAtEnd(follow.current);
      }}>
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          {session.total > session.items.length && limit < 5000 && <Button variant="outline" className="self-center"
            onClick={() => { previousHeight.current = scroller.current?.scrollHeight || 0; older(); }}>
            <ArrowUp /> Mensagens anteriores
          </Button>}
          {session.items.length === 0 && <p className="py-8 text-center text-sm text-muted-foreground">Ainda não há mensagens nesta sessão.</p>}
          <ToolResultLoader.Provider value={loadResult}>
            <ChatImages sessionId={session.id} items={session.items} loadImage={loadImage}>
              {session.items.map((item) => <TranscriptItem key={item.id} item={item} loadMarkdownImage={loadMarkdownImage} />)}
            </ChatImages>
          </ToolResultLoader.Provider>
        </div>
      </div>
      {!atEnd && <Button variant="secondary" size="sm" className="absolute right-4 bottom-3 shadow" onClick={end}>Ir para o fim</Button>}
    </div>
    <PermissionArea permissions={session.permissions} onResponse={async (p, choice) => {
      if (p.permKind === 'url' && choice.name === 'allow' && typeof p.input?.url === 'string' && /^https?:\/\//i.test(p.input.url)) {
        window.open(p.input.url, '_blank', 'noopener,noreferrer');
      }
      await act({ action: 'permission', requestId: p.requestId, choice });
    }} />
    <form className="shrink-0 border-t bg-card px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]" onSubmit={(e) => { e.preventDefault(); void submit('send'); }}>
      {session.queued > 0 && <div className="mx-auto mb-1 flex max-w-3xl items-center justify-between text-xs text-muted-foreground">
        <span>{session.queued} na fila{session.queuePaused && ' · pausada'}</span>
        {session.queuePaused && <Button type="button" size="sm" variant="ghost" disabled={!!activeAction} onClick={() => void submit('resumeQueue')}>Retomar fila</Button>}
      </div>}
      {error && <p role="alert" className="mb-2 text-sm text-err">{error}</p>}
      <div className="mx-auto flex max-w-3xl items-end gap-2">
        <Textarea rows={2} maxLength={20000} aria-label="Mensagem" placeholder="Enviar mensagem…" value={text}
          className="min-h-12 resize-none text-base" onChange={(e) => setText(e.target.value)} />
        <Button type="submit" className="size-12" aria-label="Enviar mensagem" disabled={!!activeAction || !text.trim()}><Send /></Button>
      </div>
    </form>
  </>;
}

function Connected({ code, disconnect }: { code: string; disconnect: (message?: string) => void }) {
  const [rows, setRows] = useState<MobileSessionRow[]>();
  const [id, setId] = useState<string>();
  const [session, setSession] = useState<MobileSession>();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [error, setError] = useState('');

  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let revision = '';
    const poll = async () => {
      try {
        const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]);
        if (id) {
          const query = new URLSearchParams({ limit: String(limit), revision });
          const result = await request<MobileSession | null>(code, `sessions/${id}?${query}`, { signal });
          if (abort.signal.aborted) return;
          if (result) { revision = result.revision; setSession(result); }
        } else {
          const result = await request<MobileSessionRow[]>(code, 'sessions', { signal });
          if (abort.signal.aborted) return;
          setRows(result);
        }
        setError('');
      } catch (e) {
        if (abort.signal.aborted) return;
        if (e instanceof HttpError && e.status === 401) { disconnect('O pareamento expirou. Use o código atual do computador.'); return; }
        setError(e instanceof HttpError && e.status === 409 ? e.message : 'Conexão interrompida. Tentando reconectar…');
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, document.hidden ? 5000 : id ? 650 : 1800);
    };
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [code, id, limit, disconnect]);

  const back = () => { setId(undefined); setSession(undefined); setLimit(PAGE_SIZE); setError(''); };
  return <main className="mx-auto flex h-[var(--mobile-height,100dvh)] max-w-4xl flex-col border-x bg-background">
    {error && <p role="status" className="shrink-0 border-b bg-attention px-4 py-2 text-sm text-attention-foreground">{error}</p>}
    {id ? (session?.id === id
      ? <Conversation key={id} session={session} code={code} limit={limit} older={() => setLimit((n) => Math.min(5000, n + PAGE_SIZE))} back={back}
        signOut={() => disconnect('O pareamento expirou. Use o código atual do computador.')} />
      : <div className="p-4"><Button variant="ghost" onClick={back}><ArrowLeft /> Sessões</Button>{!error && <p role="status" className="p-4 text-sm text-muted-foreground">Carregando sessão…</p>}</div>)
      : <>
        <header className="flex items-center justify-between border-b bg-card px-4 py-3">
          <div>
            <p className="text-xs font-semibold text-muted-foreground"><span className="text-info" aria-hidden="true">◆</span> Meu Workspace</p>
            <h1 className="text-xl font-semibold">Sessões</h1>
          </div>
          <Button variant="ghost" size="icon" aria-label="Desconectar" onClick={() => disconnect()}><LogOut /></Button>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {!rows && !error && <p role="status" className="p-4 text-sm text-muted-foreground">Carregando sessões…</p>}
          {rows?.length === 0 && <p className="p-4 text-sm text-muted-foreground">Nenhuma sessão disponível.</p>}
          {rows?.map((row) => <button type="button" key={row.id}
            className="flex min-h-16 w-full items-center gap-3 border-b px-4 py-2 text-left hover:bg-surface-hover"
            onClick={() => { setError(''); setId(row.id); }}>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{row.title}</span>
              <span className="mt-0.5 flex items-center gap-2 text-xs text-muted-foreground">{provider(row)} <Status session={row} /></span>
            </span>
            <ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
          </button>)}
        </div>
      </>}
  </main>;
}

function MobileApp() {
  const [code, setCode] = useState(() => location.hash.startsWith('#pair=') ? '' : sessionStorage.getItem(CODE) ?? '');
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (location.hash.startsWith('#pair=')) {
      history.replaceState(null, '', location.pathname + location.search);
      sessionStorage.removeItem(CODE);
    }
  }, []);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const resize = () => {
      if (viewport.scale === 1) root.style.setProperty('--mobile-height', `${Math.round(viewport.height)}px`);
    };
    resize();
    viewport.addEventListener('resize', resize);
    return () => { viewport.removeEventListener('resize', resize); root.style.removeProperty('--mobile-height'); };
  }, []);
  const disconnect = useCallback((notice = '') => {
    sessionStorage.removeItem(CODE);
    setCode('');
    setMessage(notice);
  }, []);
  return <TooltipProvider>{code ? <Connected code={code} disconnect={disconnect} /> : <Pairing message={message} connect={(secret) => {
    sessionStorage.setItem(CODE, secret);
    setCode(secret);
  }} />}</TooltipProvider>;
}

createRoot(document.getElementById('root')!).render(<StrictMode><MobileApp /></StrictMode>);
