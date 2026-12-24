// "Skills": the skills of Claude Code, Codex and Gemini CLI, through the skills.sh CLI bundled with
// the app (src/main/skills-manager.js). Tabs: installed skills (global or of the active project),
// search in the skills.sh catalog / install from a source, and the skills library (a folder kept in
// sync with the global skills at startup). Every change asks first (store/skills.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AlertTriangle, ArrowUpCircle, ExternalLink, FolderOpen, Library, Loader2, PackagePlus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PROVIDER_META } from '@/lib/format';
import { api } from '@/store/api';
import { setApp, useActiveProject, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { runSkillsOp, syncSkillsLibrary } from '@/store/skills';
import type { CliId, SkillItem, SkillPreviewItem, SkillScope, SkillSearchResult, SkillsLibraryStatus } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

const CLIS: CliId[] = ['claude', 'codex', 'gemini'];
const fieldLabel = 'text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase';
const rowCls = 'flex items-start gap-2.5 rounded-[10px] border border-border bg-surface-2 px-3 py-2';
const emptyCls = 'rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground';
const ours = /[\\/]\.(agents|claude|gemini)[\\/]skills[\\/]/i;
const OUR_AGENTS = new Set(['Claude Code', 'Codex', 'Gemini CLI']);

/** Skills the app's agents see (ls also lists Cursor, Zed, Hermes… folders). */
const relevant = (s: SkillItem) => !s.path || ours.test(s.path) || s.agents.some((a) => OUR_AGENTS.has(a));

function Pill({ children, tone }: { children: React.ReactNode; tone?: 'ok' | 'warn' | 'err' | 'api' }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center rounded-full border px-1.5 text-[10.5px] leading-[16px]',
      tone === 'ok' ? 'border-ok/40 text-ok' : tone === 'warn' ? 'border-warn/40 text-warn' : tone === 'err' ? 'border-err/40 text-err' : tone === 'api' ? 'border-api/40 text-api' : 'border-border text-muted-foreground')}
    >{children}</span>
  );
}

function useDetectedClis(): CliId[] {
  const providers = useApp((s) => s.providers);
  return useMemo(() => CLIS.filter((id) => providers?.[id]?.installed), [providers]);
}

function AgentPicker({ value, onChange }: { value: CliId[]; onChange: (v: CliId[]) => void }) {
  const detected = useDetectedClis();
  return (
    <div className="flex flex-wrap gap-3">
      {CLIS.map((id) => (
        <label key={id} className="flex items-center gap-1.5 text-[12.5px]">
          <Checkbox checked={value.includes(id)} onCheckedChange={(c) => onChange(c ? [...value, id] : value.filter((x) => x !== id))} />
          {PROVIDER_META[id].short}
          {!detected.includes(id) && <span className="text-[11px] text-muted-foreground">(não detectado)</span>}
        </label>
      ))}
    </div>
  );
}

function ScopePicker({ scope, onChange }: { scope: SkillScope; onChange: (s: SkillScope) => void }) {
  const project = useActiveProject();
  return (
    <div className="inline-flex rounded-md border border-border p-0.5 text-[12px]">
      {(['global', 'project'] as const).map((s) => (
        <button key={s} type="button" disabled={s === 'project' && !project}
          className={cn('rounded px-2 py-0.5 disabled:opacity-40', scope === s ? 'bg-surface-3 text-foreground' : 'text-muted-foreground hover:text-foreground')}
          onClick={() => onChange(s)}
          title={s === 'project' && !project ? 'Abra um projeto para ver as skills dele' : undefined}
        >
          {s === 'global' ? 'Global' : `Projeto${project ? `: ${project.name}` : ''}`}
        </button>
      ))}
    </div>
  );
}

// ---- installed --------------------------------------------------------------------------------
function Installed() {
  const project = useActiveProject();
  const rev = useApp((s) => s.skills?.rev ?? 0);
  const [scope, setScope] = useState<SkillScope>('global');
  const cwd = scope === 'project' ? project?.path : undefined;
  const [items, setItems] = useState<SkillItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updates, setUpdates] = useState<Set<string> | null>(null);
  const [checking, setChecking] = useState(false);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => { if (scope === 'project' && !project) setScope('global'); }, [scope, project]);
  // Answers can arrive out of order: only those for the scope on screen (and the last list) count.
  const shownScope = useRef('');
  shownScope.current = `${scope}|${cwd ?? ''}`;
  const asked = useRef(0);
  const load = useCallback(() => {
    const mine = ++asked.current;
    setError(null);
    api.listSkills(scope, cwd).then(
      (list) => { if (mine === asked.current) setItems(list); },
      (e) => { if (mine === asked.current) { setItems([]); setError(e.message); } },
    );
  }, [scope, cwd]);
  useEffect(() => { setItems(null); setUpdates(null); load(); }, [load]);
  useEffect(() => { if (rev) load(); }, [rev]); // eslint-disable-line react-hooks/exhaustive-deps

  const check = async () => {
    const at = shownScope.current;
    setChecking(true);
    try {
      const found = new Set(await api.checkSkills(scope, cwd));
      if (at === shownScope.current) setUpdates(found);
    } catch (e: any) { toast.error(e.message); } finally { setChecking(false); }
  };
  const shown = (items || []).filter((s) => showAll || relevant(s));
  const hidden = (items || []).length - shown.length;
  const op = { scope, cwd };

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <ScopePicker scope={scope} onChange={setScope} />
        <div className="flex-1" />
        <Button variant="outline" size="sm" className="h-7 text-[12px]" onClick={load}><RefreshCw /> Listar de novo</Button>
        <Button variant="outline" size="sm" className="h-7 text-[12px]" disabled={checking} onClick={check}>
          {checking ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />} Verificar atualizações
        </Button>
        {updates && updates.size > 0 && (
          <Button size="sm" className="h-7 text-[12px]" onClick={() => runSkillsOp({ kind: 'update', ...op })}>Atualizar todas ({updates.size})</Button>
        )}
      </div>
      {updates && <div className="text-xs text-muted-foreground">{updates.size ? `${updates.size} com atualização: ${[...updates].join(', ')}.` : 'Nenhuma atualização. Skills de pasta local (como as da biblioteca) não são verificadas.'}</div>}
      {error && <div className="text-xs text-err">{error}</div>}
      <div className="flex min-h-0 flex-col gap-1.5 overflow-y-auto pr-1">
        {!items && <div className={emptyCls}><Loader2 className="mx-auto size-4 animate-spin" /></div>}
        {items && !shown.length && <div className={emptyCls}>Nenhuma skill {scope === 'global' ? 'global' : 'neste projeto'}. Use a aba Buscar para instalar.</div>}
        {shown.map((s) => (
          <div key={`${s.name}|${s.path}`} className={rowCls}>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-foreground">{s.name}</span>
                {s.library && <Pill tone="api">biblioteca</Pill>}
                {s.status === 'untracked' && <Pill>manual</Pill>}
                {s.status === 'modified' && <Pill tone="warn">alterada</Pill>}
                {s.status === 'missing' && <Pill tone="err">faltando</Pill>}
                {updates?.has(s.name) && <Pill tone="warn">atualização</Pill>}
              </div>
              <div className="truncate text-[11.5px] text-muted-foreground" title={s.path || undefined}>
                {s.source ? `de ${s.source}` : 'origem desconhecida (instalada fora do skills)'}{s.agents.length ? ` · ${s.agents.join(', ')}` : ''}
              </div>
            </div>
            <div className="flex shrink-0 gap-1">
              {updates?.has(s.name) && (
                <Button variant="outline" size="sm" className="h-7 text-[12px]" onClick={() => runSkillsOp({ kind: 'update', ...op, skills: [s.name] })}>Atualizar</Button>
              )}
              {s.path && <Button variant="ghost" size="icon" className="size-7" title="Mostrar a pasta" onClick={() => api.reveal(s.path!)}><FolderOpen /></Button>}
              <Button variant="ghost" size="icon" className="size-7 text-err" disabled={s.library}
                title={s.library ? 'Veio da biblioteca: apague a pasta dela na biblioteca e sincronize' : 'Remover'}
                onClick={() => runSkillsOp({ kind: 'remove', ...op, skills: [s.name] })}
              ><Trash2 /></Button>
            </div>
          </div>
        ))}
        {hidden > 0 && (
          <button type="button" className="self-start text-[11.5px] text-muted-foreground underline-offset-2 hover:underline" onClick={() => setShowAll(true)}>
            Mostrar {hidden} de outros agentes (Cursor, Zed, Hermes…)
          </button>
        )}
      </div>
    </div>
  );
}

// ---- search / install ---------------------------------------------------------------------------
function Install() {
  const project = useActiveProject();
  const detected = useDetectedClis();
  const [q, setQ] = useState('');
  const [results, setResults] = useState<SkillSearchResult[] | null>(null);
  const [busy, setBusy] = useState<'search' | 'preview' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState('');
  const [preview, setPreview] = useState<SkillPreviewItem[] | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [agents, setAgents] = useState<CliId[]>(detected.length ? detected : ['claude']);
  const [scope, setScope] = useState<SkillScope>('global');

  const search = async () => {
    if (!q.trim()) return;
    setBusy('search'); setError(null);
    try { setResults(await api.searchSkills(q.trim())); } catch (e: any) { setError(e.message); } finally { setBusy(null); }
  };
  const loadPreview = async () => {
    if (!source.trim()) return;
    setBusy('preview'); setError(null); setPreview(null);
    try { const list = await api.previewSkills(source.trim()); setPreview(list); setPicked(list.length === 1 ? [list[0].name] : []); } catch (e: any) { setError(e.message); } finally { setBusy(null); }
  };
  const install = (src: string, skills: string[]) => runSkillsOp({ kind: 'install', scope, cwd: scope === 'project' ? project?.path : undefined, source: src, skills, agents });

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex flex-col gap-2 rounded-[10px] border border-border px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex items-center gap-2"><span className={fieldLabel}>Instalar em</span><ScopePicker scope={scope} onChange={setScope} /></div>
          <div className="flex items-center gap-2"><span className={fieldLabel}>Agentes</span><AgentPicker value={agents} onChange={setAgents} /></div>
        </div>
      </div>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void search(); }}>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar no catálogo do skills.sh (ex.: typescript, pdf, testes)" className="h-8 text-[12.5px]" />
        <Button type="submit" size="sm" className="h-8" disabled={busy === 'search' || !q.trim()}>{busy === 'search' ? <Loader2 className="animate-spin" /> : <Search />} Buscar</Button>
      </form>
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void loadPreview(); }}>
        <Input value={source} onChange={(e) => setSource(e.target.value)} placeholder="Ou uma origem: dono/repo, URL do git ou pasta local" spellCheck={false} className="h-8 font-mono text-xs md:text-xs" />
        <Button type="submit" variant="outline" size="sm" className="h-8" disabled={busy === 'preview' || !source.trim()}>{busy === 'preview' ? <Loader2 className="animate-spin" /> : <PackagePlus />} Ver skills</Button>
      </form>
      {error && <div className="text-xs text-err">{error}</div>}
      <div className="flex min-h-0 flex-col gap-1.5 overflow-y-auto pr-1">
        {preview && (
          <div className="flex flex-col gap-1.5 rounded-[10px] border border-border px-3 py-2">
            <div className="text-[12px] text-muted-foreground">{preview.length ? `${preview.length} skill(s) em ${source}:` : 'Nenhuma skill encontrada nessa origem.'}</div>
            {preview.map((p) => (
              <label key={p.name} className="flex items-start gap-2 text-[12.5px]">
                <Checkbox className="mt-0.5" checked={picked.includes(p.name)} onCheckedChange={(c) => setPicked(c ? [...picked, p.name] : picked.filter((x) => x !== p.name))} />
                <span className="min-w-0"><span className="font-semibold">{p.name}</span>{p.description && <span className="block text-[11.5px] text-muted-foreground">{p.description}</span>}</span>
              </label>
            ))}
            {preview.length > 0 && (
              <Button size="sm" className="self-end text-[12px]" disabled={!picked.length || !agents.length} onClick={() => install(source.trim(), picked)}>
                Instalar {picked.length || ''} skill{picked.length === 1 ? '' : 's'}
              </Button>
            )}
          </div>
        )}
        {results && !results.length && <div className={emptyCls}>Nada encontrado para “{q}”.</div>}
        {results?.map((r) => (
          <div key={`${r.source}@${r.skill}`} className={rowCls}>
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-foreground">{r.skill}</div>
              <div className="truncate text-[11.5px] text-muted-foreground">{r.source} · {r.installs} instalações</div>
            </div>
            {r.url && <Button variant="ghost" size="icon" className="size-7" title="Abrir no skills.sh" onClick={() => api.openExternal(r.url!)}><ExternalLink /></Button>}
            <Button variant="outline" size="sm" className="h-7 text-[12px]" disabled={!agents.length} onClick={() => install(r.source, [r.skill])}>Instalar</Button>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---- library ------------------------------------------------------------------------------------
function LibraryTab() {
  const cfg = useApp((s) => s.skills?.library);
  const rev = useApp((s) => s.skills?.rev ?? 0);
  const [st, setSt] = useState<SkillsLibraryStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { setError(null); api.skillsLibrary().then(setSt, (e) => setError(e.message)); }, []);
  useEffect(() => { load(); }, [load, rev]);

  const save = async (patch: Parameters<typeof api.configureSkillsLibrary>[0]) => {
    try { await api.configureSkillsLibrary(patch); } catch (e: any) { setError(e.message); }
  };
  const pick = async () => {
    const dir = await api.pickFolder(cfg?.dir || undefined);
    if (!dir) return;
    await save({ dir });
    const ok = await A.confirm('Sincronizar a biblioteca agora?', `As skills de ${dir} serão instaladas como skills globais dos agentes escolhidos (o app roda "skills add" com essa pasta). Skills de outras origens não são alteradas; uma da biblioteca com o mesmo nome de outra já instalada é pulada.\n\nDepois disso, a biblioteca é sincronizada sempre que o app abre.`, 'Sincronizar', false);
    if (ok) void syncSkillsLibrary();
  };
  const sync = cfg?.lastSync;

  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1 text-[12.5px]">
      <div className="text-xs text-muted-foreground">
        Uma pasta com uma subpasta por skill (cada uma com um SKILL.md). Ao sincronizar, o app instala as skills dela como skills globais dos agentes escolhidos e remove as que saíram da pasta. As que você instala de outras origens continuam como estão.
      </div>
      <div className="flex flex-col gap-1.5">
        <span className={fieldLabel}>Pasta da biblioteca</span>
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded bg-surface-3 px-2 py-1 font-mono text-[11.5px] text-text-2 select-text">{cfg?.dir || 'nenhuma'}</code>
          <Button variant="outline" size="sm" className="h-7 text-[12px]" onClick={pick}><Library /> {cfg?.dir ? 'Trocar' : 'Escolher'}…</Button>
          {cfg?.dir && <Button variant="ghost" size="icon" className="size-7" title="Abrir a pasta" onClick={() => api.openPath(cfg.dir!)}><FolderOpen /></Button>}
        </div>
        {cfg?.dir && st && !st.exists && <div className="text-xs text-err">A pasta não existe: nada é sincronizado (e nada é removido) até ela voltar.</div>}
      </div>
      {cfg?.dir && st && (
        <>
          <div className="flex flex-col gap-1.5">
            <span className={fieldLabel}>Agentes</span>
            <AgentPicker value={st.agents} onChange={(agents) => { if (agents.length) void save({ agents }); }} />
          </div>
          <label className="flex items-center gap-2">
            <Switch checked={cfg.syncOnStartup} onCheckedChange={(v) => save({ syncOnStartup: v })} />
            Sincronizar ao abrir o app
          </label>
          <div className="flex items-center gap-2">
            <Button size="sm" className="text-[12px]" disabled={!!cfg.syncing || !st.exists} onClick={() => syncSkillsLibrary()}>
              {cfg.syncing ? <Loader2 className="animate-spin" /> : <RefreshCw />} Sincronizar agora
            </Button>
            {sync && (
              <span className={cn('text-xs', sync.status === 'failed' ? 'text-err' : sync.status === 'warning' ? 'text-warn' : 'text-muted-foreground')}>
                Última: {new Date(sync.at).toLocaleString('pt-BR')}{sync.reason === 'startup' ? ' (ao abrir)' : ''} · {sync.summary}
              </span>
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            <span className={fieldLabel}>Skills na pasta ({st.skills.length})</span>
            {!st.skills.length && <div className={emptyCls}>Nenhuma subpasta com SKILL.md.</div>}
            {st.skills.map((s) => (
              <div key={s.name} className={rowCls}>
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-foreground">{s.name}</div>
                  <div className="truncate text-[11.5px] text-muted-foreground" title={s.folder}>{s.folder}</div>
                  {s.conflict && <div className="text-[11.5px] text-warn">{s.conflict}: fica de fora até você renomear uma delas.</div>}
                </div>
                {s.conflict ? <Pill tone="warn">conflito</Pill> : s.installed ? <Pill tone="ok">instalada</Pill> : <Pill>nova</Pill>}
              </div>
            ))}
            {st.stale.length > 0 && <div className="text-xs text-muted-foreground">Saíram da pasta e serão removidas na próxima sincronização: {st.stale.join(', ')}.</div>}
          </div>
          <Button variant="ghost" size="sm" className="self-start text-[12px] text-muted-foreground" onClick={async () => {
            if (await A.confirm('Desligar a biblioteca?', 'O app para de sincronizar essa pasta. As skills já instaladas a partir dela continuam instaladas (remova-as na aba Instaladas, se quiser).', 'Desligar')) void save({ dir: null });
          }}>Desligar a biblioteca</Button>
        </>
      )}
      {error && <div className="text-xs text-err">{error}</div>}
    </div>
  );
}

export function SkillsDialog() {
  const d = useApp((s) => s.skillsDialog);
  const version = useApp((s) => s.skills?.version);
  const tab = d?.tab || 'installed';
  return (
    <Dialog open={!!d} onOpenChange={(o) => { if (!o) setApp({ skillsDialog: null }); }}>
      <DialogContent className="flex max-h-[85vh] flex-col gap-3 p-5 sm:max-w-[760px]" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="text-base">Skills</DialogTitle>
          <DialogDescription className="text-xs">
            Skills do Claude Code, do Codex e do Gemini CLI, gerenciadas pelo CLI do skills.sh{version ? ` (skills ${version}, embutido no app)` : ''}. Toda mudança mostra o comando antes de rodar.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[11.5px] text-warn">
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          Telemetria e auditoria de segurança do skills.sh desligadas. Skills são instruções e scripts de terceiros: confira o conteúdo antes de usar.
        </div>
        <Tabs value={tab} onValueChange={(v) => setApp({ skillsDialog: { tab: v as any } })} className="flex min-h-0 flex-1 flex-col">
          <TabsList>
            <TabsTrigger value="installed" className="text-[12.5px]">Instaladas</TabsTrigger>
            <TabsTrigger value="search" className="text-[12.5px]">Buscar e instalar</TabsTrigger>
            <TabsTrigger value="library" className="text-[12.5px]">Biblioteca</TabsTrigger>
          </TabsList>
          <TabsContent value="installed" className="flex min-h-[320px] flex-col"><Installed /></TabsContent>
          <TabsContent value="search" className="flex min-h-[320px] flex-col"><Install /></TabsContent>
          <TabsContent value="library" className="flex min-h-[320px] flex-col"><LibraryTab /></TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
