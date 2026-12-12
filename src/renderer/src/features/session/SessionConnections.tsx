import { useId, useState } from 'react';
import { ArrowUpRight, Copy, Link2, Unlink } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Section } from '@/features/inspector/Section';
import { sessionAgentLabel } from '@/lib/format';
import { homeOf, projectFor } from '@/lib/projects.js';
import { cn } from '@/lib/utils';
import { refreshMetas, selectSession } from '@/store/actions';
import { api } from '@/store/api';
import { sessions, useApp } from '@/store/app-store';
import type { SessionMeta } from '@/store/types';

export const canConnect = (m: SessionMeta) => !m.archivedAt && !m.delegation && ['claude', 'codex', 'api', 'manual'].includes(m.provider);

export function connectionTarget(from: SessionMeta, to: SessionMeta) {
  if (from.id === to.id || !canConnect(from) || !canConnect(to)) return null;
  return from.connectedSessionIds?.includes(to.id) || to.connectedSessionIds?.includes(from.id) ? 'linked' : 'available';
}

export async function connectSessions(from: string, to: string) {
  await api.connectSessions(from, to);
  await refreshMetas();
  toast.success('Sessões conectadas.');
}

function peerStatus(meta: SessionMeta) {
  if (meta.archivedAt) return 'Arquivada';
  const state = sessions.get(meta.id);
  if (state?.permissions.length || state?.status.state === 'waiting') return 'Aguardando você';
  return meta.running || state?.turn ? 'Em andamento' : 'Disponível';
}

const normalize = (text: string) => text.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu, '');

export function ConnectSessionDialog({ meta, close }: { meta: SessionMeta; close: () => void }) {
  const metas = useApp((s) => s.metas);
  const projects = useApp((s) => s.projects);
  useApp((s) => s.listTick);
  const heading = useId();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const source = metas.find((m) => m.id === meta.id) || meta;
  const origin = projectFor(homeOf(meta), projects)?.id;
  const query = normalize(search.trim());
  const candidates = metas.filter((m) => connectionTarget(source, m) === 'available')
    .map((m) => ({ m, project: projectFor(homeOf(m), projects) }))
    .sort((a, b) => Number(b.project?.id === origin) - Number(a.project?.id === origin));
  const choices = candidates.filter(({ m, project }) => normalize(`${m.title} ${project?.name || ''} ${m.cwd} ${sessionAgentLabel(m)}`).includes(query));
  const valid = choices.some(({ m }) => m.id === selected);

  async function connect() {
    if (!valid || busy) return;
    setBusy(true);
    try {
      await connectSessions(meta.id, selected);
      close();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>Conectar sessão</DialogTitle>
          <DialogDescription>Escolha uma conversa para trocar mensagens com <strong>{meta.title}</strong>. Os dois agentes poderão iniciar uma troca.</DialogDescription>
        </DialogHeader>
        <form className="grid min-w-0 gap-3" onSubmit={(event) => { event.preventDefault(); void connect(); }}>
          <Input aria-label="Buscar sessões" placeholder="Buscar por título, projeto ou agente…" value={search} onChange={(event) => setSearch(event.target.value)} disabled={busy} />
          <fieldset aria-labelledby={heading} disabled={busy} className="min-w-0">
            <legend id={heading} className="sr-only">Sessões disponíveis</legend>
            <div className="max-h-[min(45vh,24rem)] space-y-1 overflow-y-auto p-1">
              {choices.map(({ m, project }) => (
                <label key={m.id} className={cn('flex cursor-pointer items-center gap-3 rounded-md border px-3 py-2 focus-within:ring-2 focus-within:ring-ring', selected === m.id ? 'border-primary/60 bg-primary/5' : 'border-border hover:bg-surface-hover')}>
                  <input type="radio" name={heading} value={m.id} checked={selected === m.id} onChange={() => setSelected(m.id)} className="accent-primary" />
                  <span className="grid min-w-0 flex-1 gap-0.5">
                    <span className="truncate text-sm font-medium" title={m.title}>{m.title}</span>
                    <span className="truncate text-xs text-muted-foreground" title={m.cwd}>{project?.name || m.cwd} · {sessionAgentLabel(m)}</span>
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">{peerStatus(m)}</span>
                </label>
              ))}
              {!choices.length && <p className="py-2 text-sm text-muted-foreground">{candidates.length ? 'Nenhuma sessão corresponde à busca.' : 'Nenhuma outra sessão disponível para conectar.'}</p>}
            </div>
          </fieldset>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={busy}>Cancelar</Button>
            <Button type="submit" disabled={!valid || busy}><Link2 />{busy ? 'Conectando…' : 'Conectar'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ConnectedPeer({ id, peer }: { id: string; peer: SessionMeta }) {
  const [busy, setBusy] = useState(false);

  async function copyReference() {
    try {
      await navigator.clipboard.writeText(`sessão “${peer.title}” (ID ${peer.id})`);
      toast.success('Referência da sessão copiada.');
    } catch {
      toast.error('Não foi possível copiar a referência da sessão.');
    }
  }

  async function disconnect() {
    setBusy(true);
    try {
      await api.disconnectSessions(id, peer.id);
      await refreshMetas();
      toast.success('Sessões desconectadas.');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-w-0 items-center gap-2 rounded-md border border-border p-2">
      <Link2 className="size-3.5 shrink-0 text-info" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-medium" title={peer.title}>{peer.title}</div>
        <div className="truncate text-[11px] text-muted-foreground">{sessionAgentLabel(peer)} · {peerStatus(peer)}</div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button type="button" size="icon-sm" variant="ghost" title="Copiar referência da sessão" aria-label={`Copiar referência de ${peer.title}`} onClick={() => void copyReference()}><Copy /></Button>
        <Button size="icon-sm" variant="ghost" title="Abrir sessão" aria-label={`Abrir ${peer.title}`} onClick={() => void selectSession(peer.id)}><ArrowUpRight /></Button>
        <Button size="icon-sm" variant="ghost" title="Desconectar sessão" aria-label={`Desconectar ${peer.title}`} onClick={() => void disconnect()} disabled={busy}><Unlink /></Button>
      </div>
    </div>
  );
}

export function ConnectedSessionsSection({ id }: { id: string }) {
  const metas = useApp((s) => s.metas);
  useApp((s) => s.listTick);
  const linked = metas.find((m) => m.id === id)?.connectedSessionIds;
  const peers = linked?.length ? metas.filter((m) => linked.includes(m.id)) : [];
  if (!peers.length) return null;
  return (
    <Section id="connections" title={`Sessões conectadas (${peers.length})`}>
      <div className="space-y-1.5">
        {peers.map((peer) => <ConnectedPeer key={peer.id} id={id} peer={peer} />)}
      </div>
    </Section>
  );
}
