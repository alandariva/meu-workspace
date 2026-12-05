// Command palette (Ctrl+K, toggled by App through `commandOpen`): actions, sessions, projects
// and open files. Search ignores accents and case; the palette closes after running an item.
//
// Filtering and ranking are done here (cmdk's shouldFilter is off): every typed word must appear
// in the entry's text; label matches and prefixes rank first, and groups are ordered by their
// best match. (cmdk's own group sorting does not find groups under React 19 ids.)
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Keyboard, Settings, ArrowDownAZ, ArrowUpCircle, ListChecks, Bot, Clock, FileCode2, FolderOpen, FolderPlus, ListTree, MessageSquare, PanelLeft, PanelRight, Pin, Plus, Power, SlidersHorizontal, Radio, RefreshCw, ScrollText, Server, Sparkles, Library, Square, SquareTerminal, BookOpen, CalendarDays, CircleCheck, Eye, Search } from 'lucide-react';
import { cn } from '@/lib/utils';
import { NO_MCP, PROVIDER_META, basename, fmtRelative, sessionAgentLabel } from '@/lib/format';
import { homeOf, projectFor } from '@/lib/projects.js';
import { projectActivity, sortProjects } from '@/lib/project-sort.js';
import { getApp, sessions, setApp, useActiveProject, useActiveSession, useApp, useBindings, useMessageStyle, useThemePreference, useTranscriptMode } from '@/store/app-store';
import { MESSAGE_STYLES } from '@/lib/message-style';
import { shortcutLabel } from '@/features/shortcuts/keymap';
import { TRANSCRIPT_MODES } from '@/lib/activity';
import { THEME_OPTIONS } from '@/theme/preference';
import { THEME_ICONS } from '@/features/theme/icons';
import * as A from '@/store/actions';
import * as T from '@/store/tasks';
import { openSkills, syncSkillsLibrary } from '@/store/skills';
import { readProfiles } from '@/lib/profiles';
import { describeProfile } from '@/features/dialogs/profile-fields';
import { openSearch, searchFor } from '@/features/search/search-store';
import { openDiary, openKb } from '@/features/knowledge/kb-store';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator, CommandShortcut } from '@/components/ui/command';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { PROVIDERS, ProviderDot, fold } from '@/features/project/shared';

type GroupId = 'actions' | 'sessions' | 'projects' | 'files';
const GROUPS: { id: GroupId; heading: string }[] = [
  { id: 'actions', heading: 'Ações' },
  { id: 'sessions', heading: 'Sessões' },
  { id: 'projects', heading: 'Projetos' },
  { id: 'files', heading: 'Arquivos abertos' },
];

interface Entry {
  id: string;
  group: GroupId;
  label: string;                         // main text (ranks higher when it matches)
  words: (string | null | undefined)[];  // extra searchable text
  body: ReactNode;
  shortcut?: string;
  run: () => unknown;
}

function score(e: Entry, words: string[]) {
  const label = fold(e.label);
  const hay = `${label} ${fold(e.words.filter(Boolean).join(' '))}`;
  if (!words.every((w) => hay.includes(w))) return 0;
  let s = 1;
  if (words.every((w) => label.includes(w))) s += 2;
  if (label.startsWith(words[0])) s += 2;
  else if (new RegExp(`[\\s\\-_./\\\\]${words[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(label)) s += 1;
  return s + 1 / (1 + label.length / 40); // shorter labels win ties
}

function useEntries(): Entry[] {
  const metas = useApp((s) => s.metas);
  const projects = useApp((s) => s.projects);
  const tabs = useApp((s) => s.tabs);
  const dirty = useApp((s) => s.dirtyFiles);
  const activeId = useApp((s) => s.activeId);
  const mcpOpen = useApp((s) => s.mcpOpen);
  const panels = useApp((s) => s.panels);
  const sortMode = useApp((s) => s.projectSort);
  const transcriptMode = useTranscriptMode();
  const theme = useThemePreference();
  const apiAgents = useApp((s) => s.apiAgents);
  const savedProfiles = useApp((s) => s.settings.sessionProfiles);
  const updates = useApp((s) => s.updates);
  const session = useActiveSession();
  const activeProj = useActiveProject();
  const proj = activeProj || (session ? projectFor(homeOf(session.meta), projects) : null);

  const orderedProjects = useMemo(() => sortProjects(projects, sortMode, projectActivity(projects, metas, sessions)), [projects, metas, sortMode]);
  const orderedSessions = useMemo(() => {
    const at = (id: string, u: number) => Math.max(u || 0, sessions.get(id)?.lastEventAt || 0);
    return [...metas].sort((a, b) => at(b.id, b.updatedAt) - at(a.id, a.updatedAt));
  }, [metas]);

  useBindings(); // shortcut labels follow the user's changes
  const messageStyleNow = useMessageStyle();
  const sc = (id: string) => shortcutLabel(id) || undefined;
  const s = session;
  const prov = s?.meta.provider;
  const out: Entry[] = [];
  const act = (id: string, label: string, icon: ReactNode, run: () => unknown, words: (string | null | undefined)[] = [], shortcut?: string, body?: ReactNode) =>
    out.push({ id: `act:${id}`, group: 'actions', label, words, run, shortcut, body: body || <>{icon}{label}</> });

  // ---- actions
  act('new', 'Nova sessão', <Plus />, () => A.openNewSession(), ['criar', 'new session'], sc('session.new'));
  for (const id of PROVIDERS) {
    act(`new-${id}`, `Nova sessão ${PROVIDER_META[id].short}`, null,
      () => A.openNewSession(proj ? { provider: id, cwd: proj.path } : { provider: id }),
      [PROVIDER_META[id].name, proj?.name, 'projeto atual'], undefined,
      <><ProviderDot provider={id} className="mx-[3px]" />Nova sessão {PROVIDER_META[id].short}{proj && <span className="text-muted-foreground">em {proj.name}</span>}</>);
  }
  for (const a of apiAgents) {
    act(`new-api-${a.id}`, `Nova sessão ${a.name}`, null,
      () => A.openNewSession({ provider: 'api', agentId: a.id, ...(proj ? { cwd: proj.path } : {}) }),
      ['agente de api', a.kind, a.model, proj?.name], undefined,
      <><ProviderDot provider="api" className="mx-[3px]" />Nova sessão {a.name}<span className="text-muted-foreground">API{proj ? ` · em ${proj.name}` : ''}</span></>);
  }
  for (const p of readProfiles(savedProfiles)) {
    const agent = p.provider === 'api' ? apiAgents.find((a) => a.id === p.agentId) : null;
    if (p.provider === 'api' && !agent) continue; // its agent was removed
    const who = agent ? agent.name : PROVIDER_META[p.provider].short;
    act(`profile-${p.id}`, `Nova sessão: ${p.name}`, null,
      () => A.openNewSession({ profileId: p.id, ...(proj ? { cwd: proj.path } : {}) }),
      ['perfil', who, p.model, describeProfile(p), proj?.name], undefined,
      <><ProviderDot provider={p.provider} className="mx-[3px]" />Nova sessão: {p.name}<span className="min-w-0 truncate text-muted-foreground">{who} · {describeProfile(p)}</span></>);
  }
  act('profiles', 'Perfis de sessão', <SlidersHorizontal />, () => A.openProfiles(), ['perfil', 'modelo', 'esforço', 'permissões', 'code mode', 'padrão', 'configurar']);
  if (session) act('search-here', 'Buscar nesta conversa', <Search />, () => openSearch('conversation'), ['pesquisar', 'procurar', 'localizar', 'find'], sc('search.here'));
  if (proj) act('search-project', `Buscar no projeto ${proj.name}`, <Search />, () => openSearch('project'), ['pesquisar', 'procurar', 'conversas']);
  act('search', 'Buscar em todas as conversas', <Search />, () => openSearch(), ['pesquisar', 'procurar', 'historico', 'mensagens', 'comandos', 'erro'], sc('search.all'));
  act('api-agents', 'Agentes de API', <Bot />, () => setApp({ apiAgentDialog: { mode: 'list' } }), ['openai', 'anthropic', 'ollama', 'chave', 'api key', 'adicionar agente']);
  act('skills', 'Skills dos agentes', <Sparkles />, () => openSkills('installed'), ['skills.sh', 'instalar skill', 'claude codex gemini', 'remover skill', 'atualizar skill']);
  act('skills-search', 'Buscar e instalar skills', <Search />, () => openSkills('search'), ['skills.sh', 'catálogo', 'instalar skill']);
  act('skills-library', 'Biblioteca de skills', <Library />, () => openSkills('library'), ['pasta compartilhada', 'sincronizar skills']);
  if (getApp().skills?.library.dir) act('skills-sync', 'Sincronizar a biblioteca de skills', <RefreshCw />, () => syncSkillsLibrary(), ['skills', 'biblioteca', 'pasta']);
  act('open-folder', 'Abrir pasta como projeto', <FolderPlus />, () => A.addProjectFromFolder(), ['adicionar projeto', 'folder']);
  act('sort', `Ordenar projetos ${sortMode === 'activity' ? 'por nome' : 'por atividade recente'}`, sortMode === 'activity' ? <ArrowDownAZ /> : <Clock />,
    () => A.setProjectSort(sortMode === 'activity' ? 'name' : 'activity'));
  act('sidebar', `${panels.sidebar ? 'Esconder' : 'Mostrar'} barra lateral`, <PanelLeft />, () => A.togglePanel('sidebar'), ['alternar', 'sidebar'], sc('layout.sidebar'));
  act('inspector', `${panels.inspector ? 'Esconder' : 'Mostrar'} inspetor`, <PanelRight />, () => A.togglePanel('inspector'), ['alternar', 'inspector'], sc('layout.inspector'));
  act('raw', 'Eventos brutos', <ListTree />, () => A.toggleDrawer('raw'), ['gaveta', 'protocolo', 'raw events'], sc('drawer.toggle'));
  act('logs', 'Logs', <ScrollText />, () => A.toggleDrawer('logs'), ['gaveta', 'registro']);
  act('terminal', 'Terminal', <SquareTerminal />, () => A.toggleDrawer('terminal'), ['shell', 'console', 'gaveta'], sc('drawer.terminal'));
  act('kb', 'Base de conhecimento', <BookOpen />, () => openKb(), ['notas', 'obsidian', 'conhecimento', 'kb', 'vault']);
  act('kb-today', 'Diário de hoje', <CalendarDays />, () => openDiary(), ['diario', 'nota do dia', 'daily', 'base de conhecimento']);
  act('kb-tasks', 'Tarefas da base', <CircleCheck />, () => openKb('tasks', null), ['pendencias', 'todo', 'a fazer', 'base de conhecimento']);
  for (const o of THEME_OPTIONS) {
    if (o.id === theme) continue;
    const Icon = THEME_ICONS[o.id];
    act(`theme-${o.id}`, `Tema: ${o.label}`, <Icon />, () => A.setThemePreference(o.id), ['aparencia', 'modo claro', 'modo escuro', 'theme', 'cores', o.hint]);
  }
  act('settings', 'Configurações', <Settings />, () => A.openSettings('appearance'), ['preferências', 'opções', 'aparência', 'settings', 'preferences'], sc('settings.open'));
  act('settings-shortcuts', 'Atalhos de teclado', <Keyboard />, () => A.openSettings('shortcuts'), ['teclas', 'keybindings', 'configurar atalhos', 'shortcuts', 'configurações']);
  for (const m of MESSAGE_STYLES) {
    if (m.id === messageStyleNow) continue;
    act(`message-style-${m.id}`, `Suas mensagens: ${m.label}`, <MessageSquare />, () => A.setMessageStyle(m.id), ['estilo', 'aparência', 'balão', 'destaque', 'visualização', m.hint]);
  }
  act('detect', 'Verificar CLIs de novo', <RefreshCw />, () => A.detectProviders(true), ['detectar', 'claude codex gemini']);
  act('updates', 'Verificar atualizações dos CLIs', <ArrowUpCircle />, () => T.checkUpdates(true), ['nova versão', 'update', 'atualizar', 'claude codex gemini']);
  for (const it of Object.values(updates?.items || {})) {
    if (it?.updateAvailable && it.command) act(`update-${it.id}`, `Atualizar ${it.name} para ${it.latest}`, <ArrowUpCircle className="text-warn" />, () => T.runUpdate(it.id), ['update', 'nova versão', it.command]);
  }
  act('app-tasks', 'Tarefas do app (gaveta)', <ListChecks />, () => A.openDrawer('tasks'), ['gaveta', 'atualizações', 'progresso', 'em execução']);
  if (s) {
    act('refresh', 'Atualizar contexto e limites', <RefreshCw />, () => A.refreshSession(), ['refresh', 'uso', 'tokens', 'plano']);
    if (!NO_MCP.has(prov || '')) {
      act('mcp', `${mcpOpen ? 'Fechar' : 'Mostrar'} servidores MCP`, <Server />, () => A.toggleMcp(), ['mcp', 'ferramentas', 'conectores']);
    }
    if (prov === 'claude') {
      const on = !!s.remote?.enabled;
      act('remote', `${on ? 'Desligar' : 'Ligar'} Remote Control`, <Radio className={on ? 'text-ok' : undefined} />, () => A.toggleRemote(), ['celular', 'claude.ai', 'remoto']);
    }
    for (const m of TRANSCRIPT_MODES) {
      if (m.id === transcriptMode) continue;
      act(`view-${m.id}`, `Visualização: ${m.label}`, <Eye />, () => A.setTranscriptMode(m.id), ['modo', 'atividades', 'ferramentas', 'agrupar', 'esconder', m.hint]);
    }
    act('stop', 'Parar CLI desta sessão', <Power />, () => A.stopSession(), ['encerrar processo', 'stop']);
    if (s.turn) act('interrupt', 'Interromper turno', <Square />, () => A.interrupt(), ['cancelar', 'parar resposta', 'esc'], sc('turn.interrupt'));
  }

  // ---- sessions
  for (const m of orderedSessions) {
    const p = projectFor(homeOf(m), projects);
    const where = p ? p.name : basename(m.cwd);
    out.push({
      id: `ses:${m.id}`,
      group: 'sessions',
      label: m.title,
      words: [sessionAgentLabel(m), PROVIDER_META[m.provider]?.name, where, m.model, 'sessão'],
      run: () => A.selectSession(m.id),
      body: (
        <>
          <MessageSquare className={cn(m.id === activeId && 'text-info')} />
          <span className="min-w-0 flex-1 truncate">{m.title}</span>
          <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
            <ProviderDot provider={m.provider} className="size-1.5" />
            {sessionAgentLabel(m)}
            <span className="max-w-[160px] truncate">· {where}</span>
            <span className="w-14 text-right">{fmtRelative(Math.max(m.updatedAt || 0, sessions.get(m.id)?.lastEventAt || 0))}</span>
          </span>
        </>
      ),
    });
  }

  // ---- projects
  for (const p of orderedProjects) {
    out.push({
      id: `prj:${p.id}`,
      group: 'projects',
      label: p.name,
      words: [p.path, 'projeto'],
      run: () => A.selectProject(p.id),
      body: (
        <>
          {p.pinned ? <Pin className="text-info" /> : <FolderOpen className="text-warn/80" />}
          <span className="shrink-0 font-medium">{p.name}</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{p.path}</span>
        </>
      ),
    });
  }

  // ---- open files
  for (const t of tabs) {
    out.push({
      id: `tab:${t}`,
      group: 'files',
      label: basename(t),
      words: [t, 'arquivo'],
      run: () => A.switchTab(t),
      body: (
        <>
          <FileCode2 />
          <span className="shrink-0">{basename(t)}</span>
          {dirty.includes(t) && <span className="text-warn">●</span>}
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">{t}</span>
        </>
      ),
    });
  }
  return out;
}

function PaletteBody({ run }: { run: (fn: () => unknown) => void }) {
  const entries = useEntries();
  const [search, setSearch] = useState('');

  const groups = useMemo(() => {
    const words = fold(search).split(/\s+/).filter(Boolean);
    const byGroup = new Map<GroupId, { e: Entry; s: number }[]>();
    for (const e of entries) {
      const s = words.length ? score(e, words) : 1;
      if (!s) continue;
      if (!byGroup.has(e.group)) byGroup.set(e.group, []);
      byGroup.get(e.group)!.push({ e, s });
    }
    const list = GROUPS.filter((g) => byGroup.has(g.id)).map((g) => {
      const items = byGroup.get(g.id)!;
      if (words.length) items.sort((a, b) => b.s - a.s); // stable: ties keep the default order
      return { ...g, items, best: Math.max(...items.map((x) => x.s)) };
    });
    if (words.length) list.sort((a, b) => b.best - a.best);
    return list;
  }, [entries, search]);

  return (
    <Command shouldFilter={false} loop className="rounded-none bg-popover">
      <CommandInput value={search} onValueChange={setSearch} placeholder="Buscar ações, sessões, projetos e arquivos…" className="h-11 text-[13px]" />
      <CommandList className="max-h-[min(460px,60vh)] px-1 pb-1">
        <CommandEmpty className="py-6 text-center text-[12.5px] text-muted-foreground">Nada encontrado.</CommandEmpty>
        {groups.map((g, i) => (
          <div key={g.id}>
            {i > 0 && <CommandSeparator className="my-1" />}
            <CommandGroup heading={g.heading} value={g.id}>
              {g.items.map(({ e }) => (
                <CommandItem key={e.id} value={e.id} onSelect={() => run(e.run)} className="gap-2.5 py-1.5 text-[12.5px] [&_svg]:size-3.5">
                  {e.body}
                  {e.shortcut && <CommandShortcut className="text-[11px] tracking-normal">{e.shortcut}</CommandShortcut>}
                </CommandItem>
              ))}
            </CommandGroup>
          </div>
        ))}
        {search.trim().length >= 2 && (
          <CommandItem value="search-everywhere" onSelect={() => run(() => searchFor(search.trim()))} className="gap-2.5 py-1.5 text-[12.5px] [&_svg]:size-3.5">
            <Search />
            <span className="min-w-0 truncate">Buscar “{search.trim()}” no conteúdo das conversas</span>
            <CommandShortcut className="text-[11px] tracking-normal">{shortcutLabel('search.all')}</CommandShortcut>
          </CommandItem>
        )}
      </CommandList>
      <div className="flex items-center gap-3 border-t border-border px-3 py-1.5 text-[11px] text-faint">
        <span>↑↓ navegar</span><span>Enter executar</span><span>Esc fechar</span>
      </div>
    </Command>
  );
}

export function CommandPalette() {
  const open = useApp((s) => s.commandOpen);
  const ran = useRef(false);
  const run = (fn: () => unknown) => {
    ran.current = true;
    A.setCommandOpen(false);
    // Let the palette close first (dialogs opened by the action get the focus).
    setTimeout(() => { Promise.resolve().then(fn).catch((e) => console.error(e)); }, 0);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => A.setCommandOpen(o)}>
      <DialogContent
        showCloseButton={false}
        className="top-[14%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-[640px]"
        onCloseAutoFocus={(e) => { if (ran.current) { e.preventDefault(); ran.current = false; } }}
      >
        <DialogTitle className="sr-only">Paleta de comandos</DialogTitle>
        <DialogDescription className="sr-only">Busque ações, sessões, projetos e arquivos abertos.</DialogDescription>
        <PaletteBody run={run} />
      </DialogContent>
    </Dialog>
  );
}
