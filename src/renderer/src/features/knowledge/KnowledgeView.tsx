// Knowledge base page (center tab "Conhecimento"): navigation by type/project with search on
// the left; home (today, tasks, what the AI changed), a note, tasks or activity on the right.
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  BookOpen, Bot, CalendarDays, ChevronRight, CircleCheck, FolderCog, FolderOpen, History, Home, Loader2, Plus, Search, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { FILE_MANAGER } from '@/lib/format';
import { api } from '@/store/api';
import type { KbNote } from '@/store/types';
import { NoteView } from './NoteView';
import { TasksView, TaskRow, useTasks } from './TasksView';
import { ActivityView, CommitRow, useHistory } from './ActivityView';
import { openDiary, openKb, openNote, refreshKb, TYPE_META, useKb, type KbView } from './kb-store';

const ORDER = ['projeto', 'pessoa', 'time', 'procedimento', 'decisao', 'nota', 'referencia', 'diario'];

// ------------------------------------------------------------------ navigation

function NavItem({ icon: Icon, label, active, onClick, count }: { icon: typeof Home; label: string; active?: boolean; onClick: () => void; count?: number }) {
  return (
    <button type="button" onClick={onClick} className={cn('flex w-full items-center gap-2 rounded-md px-2 py-[5px] text-left text-[12.5px] text-text-2 hover:bg-surface-2 hover:text-foreground', active && 'bg-surface-3 text-foreground hover:bg-surface-3')}>
      <Icon className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count != null && count > 0 && <span className="rounded-full bg-surface-3 px-1.5 text-[10.5px] leading-4 text-muted-foreground">{count}</span>}
    </button>
  );
}

function NoteRow({ n, active, indent = false }: { n: KbNote; active: boolean; indent?: boolean }) {
  return (
    <button
      type="button"
      onClick={() => openNote(n.path)}
      title={`${n.titulo}${n.resumo ? `\n${n.resumo}` : ''}\n${n.path}`}
      className={cn('flex w-full items-center gap-1.5 rounded-md py-[4px] pr-2 text-left text-[12.5px] text-text-2 hover:bg-surface-2 hover:text-foreground', indent ? 'pl-7' : 'pl-5', active && 'bg-surface-3 text-foreground hover:bg-surface-3')}
    >
      <span className="min-w-0 flex-1 truncate">{n.titulo}</span>
      {n.dono === 'ia' && <Bot className="size-3 shrink-0 text-info/70" />}
    </button>
  );
}

function Group({ id, title, count, children, defaultOpen = false }: { id: string; title: string; count: number; children: React.ReactNode; defaultOpen?: boolean }) {
  const key = `mw-kb-open:${id}`;
  const [open, setOpen] = useState(() => { const v = localStorage.getItem(key); return v == null ? defaultOpen : v === '1'; });
  return (
    <div className="mb-0.5">
      <button type="button" onClick={() => { setOpen(!open); localStorage.setItem(key, open ? '0' : '1'); }} className="flex w-full items-center gap-1 rounded-md px-1.5 py-[5px] text-left text-[12.5px] font-semibold text-text-2 hover:bg-surface-2 hover:text-foreground">
        <ChevronRight className={cn('size-3 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="text-[10.5px] font-normal text-faint">{count}</span>
      </button>
      {open && children}
    </div>
  );
}

function NewNote() {
  const [open, setOpen] = useState(false);
  const [tipo, setTipo] = useState('nota');
  const [titulo, setTitulo] = useState('');
  const create = async () => {
    if (!titulo.trim()) return;
    try {
      const rel = await api.kbCreate({ tipo, titulo: titulo.trim() });
      await refreshKb();
      setOpen(false);
      setTitulo('');
      openNote(rel, true);
    } catch (e: any) { toast.error(e.message); }
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="secondary" className="h-7 flex-1"><Plus /> Nova nota</Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 space-y-2 p-3">
        <Select value={tipo} onValueChange={setTipo}>
          <SelectTrigger size="sm" className="h-8 w-full text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>{ORDER.filter((t) => t !== 'diario').map((t) => <SelectItem key={t} value={t} className="text-xs">{TYPE_META[t].label}</SelectItem>)}</SelectContent>
        </Select>
        <Input autoFocus value={titulo} onChange={(e) => setTitulo(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void create(); }} placeholder="Título" className="h-8 text-sm" />
        <Button size="sm" className="w-full" disabled={!titulo.trim()} onClick={() => void create()}>Criar</Button>
      </PopoverContent>
    </Popover>
  );
}

function Nav() {
  const notes = useKb((s) => s.notes);
  const view = useKb((s) => s.view);
  const path = useKb((s) => s.path);
  const status = useKb((s) => s.status);
  const [q, setQ] = useState('');
  const [results, setResults] = useState<KbNote[] | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    clearTimeout(timer.current);
    if (!q.trim()) { setResults(null); return; }
    timer.current = setTimeout(() => { api.kbSearch(q, { limite: 30 }).then(setResults).catch(() => setResults([])); }, 150);
  }, [q]);

  const tree = useMemo(() => {
    const byTipo = new Map<string, KbNote[]>();
    const byProject = new Map<string, KbNote[]>();
    const projects = notes.filter((n) => n.tipo === 'projeto');
    for (const n of notes) {
      if (n.path === 'KB.md') continue;
      if (n.tipo !== 'projeto' && n.projeto && projects.some((p) => p.slug === n.projeto)) {
        byProject.set(n.projeto, [...(byProject.get(n.projeto) || []), n]);
        continue;
      }
      const t = n.tipo && TYPE_META[n.tipo] ? n.tipo : 'outros';
      byTipo.set(t, [...(byTipo.get(t) || []), n]);
    }
    const sortT = (a: KbNote, b: KbNote) => a.titulo.localeCompare(b.titulo, 'pt-BR', { sensitivity: 'base' });
    for (const [t, list] of byTipo) list.sort(t === 'diario' ? (a, b) => b.slug.localeCompare(a.slug) : sortT);
    for (const list of byProject.values()) list.sort((a, b) => (a.tipo || '').localeCompare(b.tipo || '') || sortT(a, b));
    return { byTipo, byProject };
  }, [notes]);

  const isNote = (n: KbNote) => view === 'note' && path === n.path;
  const tasksOpen = status?.tarefasAbertas || 0;

  return (
    <div className="flex h-full min-h-0 flex-col border-r border-border bg-sidebar">
      <div className="shrink-0 space-y-2 p-2.5">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); if (e.key === 'Enter' && results?.[0]) openNote(results[0].path); }} placeholder="Buscar na base…" className="h-8 pr-7 pl-7 text-[12.5px]" />
          {q && <button type="button" className="absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground" onClick={() => setQ('')} aria-label="Limpar"><X className="size-3.5" /></button>}
        </div>
        <div className="flex gap-1.5">
          <Button size="sm" className="h-7 flex-1" onClick={() => void openDiary()} title="Abre (ou cria) a nota de hoje no diário"><CalendarDays /> Hoje</Button>
          <NewNote />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
        {results ? (
          <>
            <div className="px-2 pt-1 pb-1 text-[10.5px] tracking-[.6px] text-faint uppercase">Resultados ({results.length})</div>
            {results.map((n) => (
              <button key={n.path} type="button" onClick={() => openNote(n.path)} className={cn('block w-full rounded-md px-2 py-1 text-left hover:bg-surface-2', isNote(n) && 'bg-surface-3')}>
                <div className="truncate text-[12.5px]">{n.titulo} <span className="text-[10.5px] text-faint">{TYPE_META[n.tipo || '']?.label || ''}</span></div>
                {n.resumo && <div className="truncate text-[11px] text-muted-foreground">{n.resumo}</div>}
              </button>
            ))}
            {!results.length && <div className="px-2 text-xs text-muted-foreground">Nada encontrado.</div>}
          </>
        ) : (
          <>
            <NavItem icon={Home} label="Início" active={view === 'home'} onClick={() => openKb('home', null)} />
            <NavItem icon={CircleCheck} label="Tarefas" active={view === 'tasks'} count={tasksOpen} onClick={() => openKb('tasks', null)} />
            <NavItem icon={History} label="Atividade" active={view === 'activity'} onClick={() => openKb('activity', null)} />
            <div className="my-2 h-px bg-border" />
            {notes.filter((n) => n.tipo === 'projeto').length > 0 && (
              <Group id="projetos" title="Projetos" count={notes.filter((n) => n.tipo === 'projeto').length} defaultOpen>
                {notes.filter((n) => n.tipo === 'projeto').sort((a, b) => a.titulo.localeCompare(b.titulo, 'pt-BR')).map((p) => {
                  const kids = tree.byProject.get(p.slug) || [];
                  return (
                    <Group key={p.path} id={`p:${p.slug}`} title={p.titulo} count={kids.length}>
                      <NoteRow n={p} active={isNote(p)} indent />
                      {kids.map((n) => <NoteRow key={n.path} n={n} active={isNote(n)} indent />)}
                    </Group>
                  );
                })}
              </Group>
            )}
            {[...ORDER.filter((t) => t !== 'projeto'), 'outros'].map((t) => {
              const list = tree.byTipo.get(t) || [];
              if (!list.length) return null;
              return (
                <Group key={t} id={t} title={TYPE_META[t]?.plural || 'Outros arquivos'} count={list.length} defaultOpen={t !== 'diario' && t !== 'outros'}>
                  {list.map((n) => <NoteRow key={n.path} n={n} active={isNote(n)} />)}
                </Group>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ home

function HomeView() {
  const status = useKb((s) => s.status);
  const notes = useKb((s) => s.notes);
  const today = status?.today || '';
  const { tasks, toggle } = useTasks({ abertas: true });
  const history = useHistory(8);
  const recent = useMemo(() => [...notes].filter((n) => n.path !== 'KB.md').sort((a, b) => (b.atualizado || '').localeCompare(a.atualizado || '')).slice(0, 8), [notes]);
  const soon = (tasks || []).filter((t) => t.prazo && t.prazo <= today).concat((tasks || []).filter((t) => !t.prazo || t.prazo > today)).slice(0, 8);
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[960px] px-8 py-6">
        <div className="mb-5 flex items-center gap-3">
          <BookOpen className="size-5 text-info" />
          <h2 className="text-lg font-semibold">Base de conhecimento</h2>
          <span className="text-xs text-muted-foreground">{status?.notas ?? 0} notas</span>
          <span className="flex-1" />
          <Button size="sm" onClick={() => void openDiary()}><CalendarDays /> Diário de hoje</Button>
        </div>
        <div className="grid gap-5 lg:grid-cols-2">
          <section className="rounded-xl border border-border bg-surface-1 p-3">
            <div className="mb-1.5 flex items-center gap-2 text-[11px] tracking-[.6px] text-faint uppercase">Tarefas <button type="button" className="ml-auto normal-case tracking-normal text-info hover:underline" onClick={() => openKb('tasks', null)}>ver todas</button></div>
            {!tasks ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : soon.length ? soon.map((t) => <TaskRow key={`${t.path}:${t.line}`} t={t} onToggle={toggle} />) : <div className="px-2 py-1 text-xs text-muted-foreground">Nenhuma tarefa aberta.</div>}
          </section>
          <section className="rounded-xl border border-border bg-surface-1 p-3">
            <div className="mb-1.5 flex items-center gap-2 text-[11px] tracking-[.6px] text-faint uppercase">O que mudou <button type="button" className="ml-auto normal-case tracking-normal text-info hover:underline" onClick={() => openKb('activity', null)}>atividade</button></div>
            {!history ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : history.length ? history.map((c) => <CommitRow key={c.sha} c={c} compact />) : <div className="px-2 py-1 text-xs text-muted-foreground">Nada ainda.</div>}
          </section>
          <section className="rounded-xl border border-border bg-surface-1 p-3 lg:col-span-2">
            <div className="mb-1.5 text-[11px] tracking-[.6px] text-faint uppercase">Atualizadas recentemente</div>
            {recent.length ? recent.map((n) => (
              <button key={n.path} type="button" onClick={() => openNote(n.path)} className="flex w-full items-baseline gap-2 rounded-md px-2 py-1 text-left hover:bg-surface-2">
                <span className="shrink-0 text-[10.5px] text-faint">{TYPE_META[n.tipo || '']?.label || 'arquivo'}</span>
                <span className="shrink-0 text-[13px]">{n.titulo}</span>
                {n.resumo && <span className="min-w-0 truncate text-[12px] text-muted-foreground">— {n.resumo}</span>}
                <span className="ml-auto shrink-0 text-[10.5px] text-faint">{(n.atualizado || '').replace('T', ' ')}</span>
              </button>
            )) : (
              <div className="px-2 py-1 text-[12.5px] leading-relaxed text-muted-foreground">
                A base está vazia. Escreva no <b>diário de hoje</b> e use <b>Organizar com IA</b>, ou trabalhe normalmente: as sessões do Claude e do Codex consultam e registram notas sozinhas (ferramentas <code>kb</code>). Nas sessões, o botão <b>Registrar na base</b> pede um resumo do que valeu.
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ settings / page

function VaultBar() {
  const status = useKb((s) => s.status);
  const change = async () => {
    const dir = await api.pickFolder(status?.dir || undefined);
    if (!dir) return;
    try { await api.kbConfigure({ dir }); await refreshKb(); useKb.setState({ view: 'home', path: null }); toast.success('Pasta da base alterada'); } catch (e: any) { toast.error(e.message); }
  };
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-1 px-3 py-1.5 text-[11.5px] text-muted-foreground">
      <BookOpen className="size-3.5 text-info" />
      <span className="truncate font-mono" title={status?.dir}>{status?.dir}</span>
      {status?.git === false && <span className="text-warn">sem git</span>}
      <span className="flex-1" />
      <Button size="xs" variant="ghost" onClick={() => void api.kbOpenFolder().catch((e) => toast.error(e.message))} title={`Abrir no ${FILE_MANAGER}`}><FolderOpen /></Button>
      <Button size="xs" variant="ghost" onClick={() => void change()} title="Usar outra pasta como base (um vault do Obsidian serve)"><FolderCog /> Trocar pasta</Button>
    </div>
  );
}

function Disabled() {
  const status = useKb((s) => s.status);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-10 text-center text-muted-foreground">
      <BookOpen className="size-8 text-faint" />
      {status?.error ? <div className="max-w-xl text-sm text-err">Não foi possível abrir a base: {status.error}</div> : <div className="max-w-xl text-sm">A base de conhecimento está desativada.</div>}
      <Button size="sm" onClick={async () => { await api.kbConfigure({ enabled: true, ...(status?.error ? { dir: null } : {}) }); await refreshKb(); }}>
        {status?.error ? 'Voltar à pasta padrão' : 'Ativar'}
      </Button>
    </div>
  );
}

export function KnowledgeView() {
  const status = useKb((s) => s.status);
  const view = useKb((s) => s.view);
  const path = useKb((s) => s.path);
  useEffect(() => { void refreshKb(); }, []);
  if (!status) return <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Abrindo a base…</div>;
  if (!status.enabled || status.error) return <Disabled />;
  const main: Record<KbView, React.ReactNode> = {
    home: <HomeView />,
    note: path ? <NoteView key={`${status.dir}|${path}`} dir={status.dir} path={path} /> : <HomeView />,
    tasks: <TasksView />,
    activity: <ActivityView />,
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <VaultBar />
      <div className="grid min-h-0 flex-1 grid-cols-[250px_minmax(0,1fr)]">
        <Nav />
        <div className="min-h-0 bg-background">{main[view]}</div>
      </div>
    </div>
  );
}

