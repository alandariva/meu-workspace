// "Alterações": what git reports as not committed, grouped by folder (lib/changes.ts). A click
// opens the diff tab; hovering a file offers open / copy path / cite in the chat. "Descartar
// alterações" puts them in git's stash (src/main/git-discard.js), with "Desfazer" in the toast.
import { memo, useMemo, useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, File, FileCode2, FileDiff, FileImage, FileJson, FileText, FolderGit2, GitBranch, Loader2, MessageSquarePlus, RefreshCw, SquareArrowOutUpRight, TriangleAlert, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { fmtInt } from '@/lib/format';
import { absPath, buildChanges, citePath, sizeBar, type ChangeFile, type ChangeView } from '@/lib/changes';
import { refreshGit, setWholeRepo, useGit, useGitFolder } from '@/store/git';
import * as A from '@/store/actions';
import { api } from '@/store/api';
import { sessions, setApp, useApp } from '@/store/app-store';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { GitFileStatus, GitStatus } from '@/store/types';
import { Note, Section, useCollapse } from '@/features/inspector/Section';
import { IconAction } from '@/features/inspector/RefreshButton';
import { IconButton } from '@/features/sidebar/IconButton';

type Repo = Extract<GitStatus, { repo: true }>;

const PER_GROUP = 5;
const MAX_GROUPS = 20;

export const STATUS_TAG: Record<GitFileStatus, { label: string; cls: string } | null> = {
  modified: null, // the common case needs no label
  new: { label: 'novo', cls: 'bg-ok/15 text-ok' },
  deleted: { label: 'removido', cls: 'bg-err/15 text-err' },
  renamed: { label: 'renomeado', cls: 'bg-info/15 text-info' },
  conflict: { label: 'conflito', cls: 'bg-warn/15 text-warn' },
};

function FileIcon({ name, className }: { name: string; className?: string }) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  const Icon = /^(js|jsx|mjs|cjs|ts|tsx|py|rb|go|rs|java|kt|cs|cpp|c|h|php|swift|sh|ps1|sql|html|css|scss|vue|svelte)$/.test(ext) ? FileCode2
    : /^(json|jsonl|yaml|yml|toml|xml|lock)$/.test(ext) ? FileJson
      : /^(md|mdx|txt|rst|csv|log)$/.test(ext) ? FileText
        : /^(png|jpe?g|gif|webp|svg|ico|bmp)$/.test(ext) ? FileImage : File;
  return <Icon className={className} />;
}

function Counts({ added, deleted, className }: { added: number; deleted: number; className?: string }) {
  return (
    <span className={cn('flex shrink-0 justify-end gap-1.5 font-mono text-[11px] tabular-nums', className)}>
      {added ? <span className="text-diff-add">+{fmtInt(added)}</span> : null}
      {deleted ? <span className="text-diff-del">−{fmtInt(deleted)}</span> : null}
    </span>
  );
}

function SizeBar({ added, deleted, largest }: { added: number; deleted: number; largest: number }) {
  const b = sizeBar(added, deleted, largest);
  return (
    <span aria-hidden className="flex shrink-0 gap-px">
      {Array.from({ length: 5 }, (_, i) => <i key={i} className={cn('block h-2.5 w-[5px] rounded-[1px]', i < b.add ? 'bg-ok' : i < b.add + b.del ? 'bg-err' : 'bg-surface-3')} />)}
    </span>
  );
}

async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); toast.success('Caminho copiado.'); } catch (e: any) { toast.error(`Não foi possível copiar: ${e.message}`); }
}

function FileRow({ cwd, status, file, largest, showDir }: { cwd: string; status: Repo; file: ChangeFile; largest: number; showDir?: boolean }) {
  const tag = STATUS_TAG[file.status];
  const full = absPath(status.root, file.path);
  const oldName = file.from ? file.from.slice(file.from.lastIndexOf('/') + 1) : null;
  const gone = file.status === 'deleted';
  return (
    <div className="group/file relative flex items-center rounded-md hover:bg-surface-hover focus-within:bg-surface-hover">
      <button type="button" onClick={() => A.openDiff(cwd, file.path)} className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 py-[3px] text-left text-xs" title={`${file.from ? `${file.from} → ` : ''}${file.path}\nclique para ver o diff`}>
        <FileIcon name={file.name} className={cn('size-3.5 shrink-0', file.status === 'conflict' ? 'text-warn' : file.status === 'new' ? 'text-ok' : gone ? 'text-err' : 'text-muted-foreground')} />
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className={cn('truncate', gone ? 'text-muted-foreground line-through' : 'text-foreground')}>
            {oldName && oldName !== file.name ? <><span className="text-muted-foreground">{oldName} → </span>{file.name}</> : file.name}
          </span>
          {tag && <span className={cn('shrink-0 rounded px-1 text-[10px] leading-4', tag.cls)}>{tag.label}</span>}
          {showDir && file.dir ? <span className="min-w-0 truncate text-[11px] text-faint">{file.dir}</span> : null}
        </span>
        <span className="flex shrink-0 items-center gap-1.5 group-focus-within/file:invisible group-hover/file:invisible">
          {file.binary ? <span className="text-[11px] text-faint">binário</span> : <><SizeBar added={file.added} deleted={file.deleted} largest={largest} /><Counts added={file.added} deleted={file.deleted} className="min-w-[62px]" /></>}
        </span>
      </button>
      <span className="pointer-events-none absolute right-1 flex items-center gap-0.5 opacity-0 group-focus-within/file:pointer-events-auto group-focus-within/file:opacity-100 group-hover/file:pointer-events-auto group-hover/file:opacity-100">
        <IconButton tip="Ver diff" onClick={() => A.openDiff(cwd, file.path)}><FileDiff /></IconButton>
        <IconButton tip="Abrir arquivo" disabled={gone} onClick={() => A.openFile(full)}><SquareArrowOutUpRight /></IconButton>
        <IconButton tip="Copiar caminho" onClick={() => void copy(full)}><Copy /></IconButton>
        <IconButton tip="Citar no chat" onClick={() => A.insertInComposer(`\`${citePath(status, file.path)}\``)}><MessageSquarePlus /></IconButton>
      </span>
    </div>
  );
}

function More({ open, onClick, children }: { open?: boolean; onClick: () => void; children: ReactNode }) {
  const Icon = open ? ChevronDown : ChevronRight;
  return (
    <button type="button" onClick={onClick} aria-expanded={open} className="flex items-center gap-1 self-start rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-surface-hover hover:text-foreground">
      <Icon className="size-3" />{children}
    </button>
  );
}

/** One folder: its biggest changes first, the rest behind "mais N". */
function Files({ cwd, status, files, largest, showDir }: { cwd: string; status: Repo; files: ChangeFile[]; largest: number; showDir?: boolean }) {
  const [all, setAll] = useState(false);
  // Hiding a single file behind "mais 1" would save nothing.
  const cut = !all && files.length > PER_GROUP + 1;
  const shown = cut ? files.slice(0, PER_GROUP) : files;
  return (
    <div className="flex flex-col">
      {shown.map((f) => <FileRow key={f.path} cwd={cwd} status={status} file={f} largest={largest} showDir={showDir} />)}
      {cut && <More onClick={() => setAll(true)}>mais {files.length - PER_GROUP}</More>}
    </div>
  );
}

const branchName = (status: Repo) => status.branch || '—';

function refTitle(status: Repo) {
  const branch = status.detached ? `HEAD solto em ${status.branch}` : `branch ${status.branch}`;
  return status.worktree ? `worktree ${status.worktree.name} de ${status.worktree.main}\n${status.root}\n${branch}` : `${branch}\n${status.root}`;
}

/** The branch in a section header; a linked worktree is told apart by its icon (and tooltip). */
function RefChip({ status }: { status: Repo }) {
  const Icon = status.worktree ? FolderGit2 : GitBranch;
  return (
    <span className="flex max-w-[130px] items-center gap-1 text-[11px] text-muted-foreground" title={refTitle(status)}>
      <Icon className={cn('size-3 shrink-0', status.worktree && 'text-info')} /><span className="truncate">{branchName(status)}</span>
    </span>
  );
}

function ProportionBar({ added, deleted }: { added: number; deleted: number }) {
  const sum = added + deleted;
  if (!sum) return null;
  return (
    <span aria-hidden className="ml-auto flex h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-surface-3">
      <i className="block h-full bg-ok" style={{ width: `${(added / sum) * 100}%` }} />
      <i className="block h-full flex-1 bg-err" />
    </span>
  );
}

function TotalsLine({ view }: { view: ChangeView }) {
  const { files, added, deleted } = view.totals;
  return (
    <span className="flex items-center gap-2 text-xs">
      <span className="shrink-0 text-text-2">{files} {files === 1 ? 'arquivo' : 'arquivos'}</span>
      <Counts added={added} deleted={deleted} />
      <ProportionBar added={added} deleted={deleted} />
    </span>
  );
}

const BREAKDOWN: [GitFileStatus, string, string, string?][] = [
  ['conflict', 'conflito', 'conflitos', 'text-warn'], ['modified', 'modificado', 'modificados'],
  ['new', 'novo', 'novos'], ['deleted', 'removido', 'removidos'], ['renamed', 'renomeado', 'renomeados'],
];

/** What the closed section still tells: where the work is (branch / worktree) and how much changed. */
function Summary({ status, view }: { status: Repo; view: ChangeView }) {
  const parts = BREAKDOWN.filter(([k]) => view.counts[k]).map(([k, one, many, tone]) => ({ key: k as string, text: `${view.counts[k]} ${view.counts[k] === 1 ? one : many}`, tone }));
  if (view.generated.length) parts.push({ key: 'generated', text: `${view.generated.length} ${view.generated.length === 1 ? 'gerado' : 'gerados'}`, tone: 'text-faint' });
  if (view.outside) parts.push({ key: 'outside', text: `${view.outside} fora desta pasta`, tone: 'text-faint' });
  return (
    <span className="flex flex-col gap-1" title={refTitle(status)}>
      {status.worktree && (
        <span className="flex items-center gap-1.5 text-xs">
          <FolderGit2 className="size-3.5 shrink-0 text-info" />
          <span className="shrink-0 text-muted-foreground">worktree</span>
          <span className="truncate font-medium text-foreground">{status.worktree.name}</span>
        </span>
      )}
      <span className="flex items-center gap-1.5 text-xs">
        <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
        {status.detached && <span className="shrink-0 text-warn">HEAD solto</span>}
        <span className="truncate font-medium text-foreground">{branchName(status)}</span>
      </span>
      <TotalsLine view={view} />
      <span className="flex flex-wrap gap-x-1.5 text-[11px] text-muted-foreground">
        {parts.map((p, i) => <span key={p.key} className={p.tone}>{i > 0 && <span className="mr-1.5 text-faint">·</span>}{p.text}</span>)}
      </span>
    </span>
  );
}

// ------------------------------------------------------------------ "Descartar alterações"
const MAX_LISTED = 300;
const normPath = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const nFiles = (n: number) => `${fmtInt(n)} ${n === 1 ? 'arquivo' : 'arquivos'}`;

/** Files written or removed on disk: open editors (without unsaved edits), the file tree and git read again. */
function filesChanged(paths: string[]) {
  const now = Date.now();
  setApp((st) => ({
    externalChanges: [...st.externalChanges.filter((c) => now - c.at < 10000), ...paths.map((path) => ({ path, at: now }))],
    fileTreeTick: st.fileTreeTick + 1,
    gitTick: st.gitTick + 1,
  }));
}

async function undoDiscard(cwd: string, stash: string, paths: string[]) {
  try {
    await api.gitUndoDiscard(cwd, stash);
    toast.success('Alterações de volta');
  } catch (e: any) {
    toast.error('Não foi possível trazer as alterações de volta', { description: e?.message || String(e), duration: 15000 });
  } finally {
    filesChanged(paths);
  }
}

/** Sessions whose agent is working inside the repository: it could go on changing the files. */
function workingIn(root: string) {
  const r = normPath(root);
  return [...sessions.values()]
    .filter((s) => (s.turn || s.awaitingTurn) && (normPath(s.meta.cwd) === r || normPath(s.meta.cwd).startsWith(`${r}/`)))
    .map((s) => s.meta.title || 'Uma sessão');
}

function DiscardList({ files, dim }: { files: ChangeFile[]; dim?: boolean }) {
  return (
    <div className={cn('flex flex-col rounded-md border border-border bg-surface-1 py-1', dim && 'opacity-50')}>
      {files.slice(0, MAX_LISTED).map((f) => {
        const tag = STATUS_TAG[f.status];
        return (
          <div key={f.path} className="flex items-center gap-1.5 px-2 py-px text-xs" title={f.from ? `${f.from} → ${f.path}` : f.path}>
            <span className={cn('min-w-0 flex-1 truncate font-mono text-[11.5px]', f.status === 'deleted' && 'line-through')}>{f.path}</span>
            {tag && <span className={cn('shrink-0 rounded px-1 text-[10px] leading-4', tag.cls)}>{tag.label}</span>}
            {f.binary ? <span className="shrink-0 text-[11px] text-faint">binário</span> : <Counts added={f.added} deleted={f.deleted} />}
          </div>
        );
      })}
      {files.length > MAX_LISTED && <div className="px-2 pt-0.5 text-[11px] text-muted-foreground">e mais {fmtInt(files.length - MAX_LISTED)}</div>}
    </div>
  );
}

function Alert({ tone, children }: { tone: 'warn' | 'err'; children: ReactNode }) {
  return (
    <div className={cn('flex items-start gap-2 rounded-md border px-2.5 py-2 text-xs', tone === 'err' ? 'border-err/40 bg-err/10 text-err' : 'border-warn/40 bg-warn/10 text-warn')}>
      <TriangleAlert className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

/**
 * What goes back to the last commit (the files in scope: the session's folder, or the whole
 * repository when it is shown) and what stays. Nothing is lost: the changes go to git's stash.
 */
function DiscardDialog({ cwd, status, view, wholeRepo, onClose }: { cwd: string; status: Repo; view: ChangeView; wholeRepo: boolean; onClose: () => void }) {
  const [withNew, setWithNew] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirtyFiles = useApp((st) => st.dirtyFiles);
  const tracked = view.order.filter((f) => !f.untracked);
  const fresh = view.order.filter((f) => f.untracked);
  const chosen = withNew ? view.order : tracked;
  const folder = !wholeRepo && status.prefix ? status.prefix : '';
  const blocked = status.unborn ? 'O repositório ainda não tem nenhum commit: não há para onde voltar.'
    : status.files.some((f) => f.status === 'conflict') ? 'Há arquivos em conflito. Resolva o conflito ou cancele o merge (git merge --abort) antes de descartar.' : null;
  const working = useMemo(() => workingIn(status.root), [status.root]);
  const paths = chosen.flatMap((f) => [f.path, ...(f.from ? [f.from] : [])]).map((p) => absPath(status.root, p));
  const targets = new Set(paths.map(normPath));
  const unsaved = dirtyFiles.filter((p) => targets.has(normPath(p)));

  async function run() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.gitDiscard(cwd, { wholeRepo, untracked: withNew });
      filesChanged(paths);
      void refreshGit(cwd);
      onClose();
      const stash = r.stash;
      if (!stash) { toast.info('Nada para descartar', { description: 'O git não encontrou alterações.' }); return; }
      toast.success('Alterações descartadas', {
        description: `${nFiles(chosen.length)} ${chosen.length === 1 ? 'voltou' : 'voltaram'} ao último commit. As alterações ficaram guardadas no stash do git.`,
        action: { label: 'Desfazer', onClick: () => { void undoDiscard(cwd, stash, paths); } },
        duration: 15000,
      });
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="flex max-h-[calc(100vh-48px)] flex-col gap-4 p-5 text-[13px] sm:max-w-[560px]">
        <DialogHeader>
          <DialogTitle className="text-base">Descartar alterações</DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
            {folder ? <>Os arquivos da pasta <span className="font-mono text-foreground">{folder}</span> voltam</> : 'Os arquivos do repositório voltam'} ao último commit
            {status.branch ? <> de <span className="font-medium text-foreground">{status.branch}</span></> : null}. Nada se perde: as alterações vão para o stash do git, e "Desfazer" (ou <span className="font-mono">git stash pop</span>) as traz de volta.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1">
          {blocked && <Alert tone="err">{blocked}</Alert>}
          {working.length > 0 && <Alert tone="warn">{working.join(', ')} {working.length === 1 ? 'está' : 'estão'} trabalhando neste repositório. Interrompa antes: o agente pode continuar mudando os arquivos.</Alert>}
          {unsaved.length > 0 && <Alert tone="warn">{nFiles(unsaved.length)} com alterações não salvas no editor: o editor mantém o texto, e salvar grava por cima do arquivo descartado.</Alert>}
          {tracked.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="text-xs text-text-2">Voltam ao último commit ({fmtInt(tracked.length)})</div>
              <DiscardList files={tracked} />
            </div>
          )}
          {fresh.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <label className="flex cursor-pointer items-center gap-2 text-xs text-text-2">
                <Checkbox checked={withNew} disabled={busy} onCheckedChange={(v) => setWithNew(v === true)} />
                Descartar também os arquivos novos ({fmtInt(fresh.length)})
              </label>
              <DiscardList files={fresh} dim={!withNew} />
              {!withNew && <Note>Os arquivos novos ficam na pasta como estão.</Note>}
            </div>
          )}
          {status.omitted > 0 && <Note>O git tem mais {fmtInt(status.omitted)} alterações que não aparecem na lista; as que estiverem {folder ? 'nesta pasta' : 'no repositório'} também são descartadas.</Note>}
          {error && <div className="rounded-md border border-err/40 bg-err/10 px-2.5 py-2 text-xs break-words whitespace-pre-line text-err">{error}</div>}
        </div>
        <DialogFooter>
          <Button variant="outline" size="sm" className="text-[12.5px]" disabled={busy} onClick={onClose}>Cancelar</Button>
          <Button variant="destructive" size="sm" className="text-[12.5px]" disabled={!!blocked || busy || !chosen.length} onClick={() => void run()}>
            {busy ? <Loader2 className="animate-spin" /> : <Undo2 />} {busy ? 'Descartando…' : `Descartar ${nFiles(chosen.length)}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Changes({ cwd, status, error, loading }: { cwd: string; status: Repo; error: string | null; loading: boolean }) {
  const wholeRepo = useGit((st) => !!st.wholeRepo[cwd]);
  const view = useMemo(() => buildChanges(status, wholeRepo), [status, wholeRepo]);
  const [showGenerated, setShowGenerated] = useState(false);
  const [allGroups, setAllGroups] = useState(false);
  const { conflicts, groups, generated } = view;
  const open = !useCollapse().collapsed.has('changes');
  const clean = !view.order.length;
  const [discarding, setDiscarding] = useState(false);

  const refresh = <IconAction label="Ler o git de novo" onClick={() => void refreshGit(cwd)}><RefreshCw className={cn(loading && 'animate-spin')} /></IconAction>;
  const branch = <RefChip status={status} />;
  const scope = status.prefix ? (
    <button type="button" className="text-[11px] text-info hover:underline" onClick={() => setWholeRepo(cwd, !wholeRepo)}>
      {wholeRepo ? 'ver só esta pasta' : `ver repositório todo${view.outside ? ` (+${view.outside})` : ''}`}
    </button>
  ) : null;

  if (clean && !error) {
    return (
      <section className="flex items-center gap-2 border-b border-border px-3.5 py-2 text-xs" data-section="changes">
        <Check className="size-3.5 shrink-0 text-ok" />
        <span className="min-w-0 flex-1 text-text-2">{status.prefix && !wholeRepo ? 'Nada pendente nesta pasta' : 'Tudo commitado'}</span>
        {scope}
        {branch}
        {refresh}
      </section>
    );
  }

  const discard = <IconAction label="Descartar alterações…" onClick={() => setDiscarding(true)}><Undo2 /></IconAction>;

  return (
    <>
    {/* Closed, the branch moves from the header to the summary, which has room for it. */}
    <Section id="changes" title="Alterações" actions={<>{open && branch}{discard}{refresh}</>} summary={<Summary status={status} view={view} />}>
      {error && <div className="mb-1.5 text-xs break-words text-err">{error}</div>}
      <div className="mb-1.5"><TotalsLine view={view} /></div>
      {scope && <div className="mb-1.5">{scope}</div>}

      <div className="-mx-1.5 flex flex-col gap-1.5">
        {conflicts.length > 0 && (
          <div className="rounded-md border border-warn/40 bg-warn/5 py-1">
            <div className="flex items-center gap-1.5 px-1.5 pb-0.5 text-[11px] font-medium text-warn"><TriangleAlert className="size-3" />{conflicts.length === 1 ? 'Conflito' : `Conflitos (${conflicts.length})`}</div>
            {conflicts.map((f) => <FileRow key={f.path} cwd={cwd} status={status} file={f} largest={view.largest} showDir />)}
          </div>
        )}
        {(allGroups ? groups : groups.slice(0, MAX_GROUPS)).map((g) => (
          <div key={g.dir}>
            <div className="flex items-baseline justify-between gap-2 px-1.5 text-[11px] text-muted-foreground">
              <span className="truncate" title={g.dir || 'raiz'}>{g.dir || 'raiz'}</span>
              <span className="shrink-0 text-faint tabular-nums">{g.files.length}</span>
            </div>
            <Files cwd={cwd} status={status} files={g.files} largest={view.largest} />
          </div>
        ))}
        {!allGroups && groups.length > MAX_GROUPS && <More onClick={() => setAllGroups(true)}>mais {groups.length - MAX_GROUPS} pastas</More>}
        {generated.length > 0 && (
          <div className="flex flex-col">
            <More open={showGenerated} onClick={() => setShowGenerated((o) => !o)}>Gerados e dependências ({generated.length})</More>
            {showGenerated && <Files cwd={cwd} status={status} files={generated} largest={view.largest} showDir />}
          </div>
        )}
      </div>
      {status.omitted > 0 && <Note className="mt-1.5">{fmtInt(status.omitted)} arquivos a mais não listados.</Note>}
    </Section>
    {discarding && <DiscardDialog cwd={cwd} status={status} view={view} wholeRepo={wholeRepo} onClose={() => setDiscarding(false)} />}
    </>
  );
}

/** Nothing for folders outside git (or before the first read). */
export const ChangesSection = memo(function ChangesSection({ cwd }: { cwd: string }) {
  const { data, error, loading } = useGitFolder(cwd);
  if (data?.repo) return <Changes key={cwd} cwd={cwd} status={data} error={error} loading={loading} />;
  if (!error) return null;
  return (
    <Section id="changes" title="Alterações" actions={<IconAction label="Ler o git de novo" onClick={() => void refreshGit(cwd)}><RefreshCw /></IconAction>}>
      <div className="text-xs break-words text-err">Não foi possível ler o git: {error}</div>
    </Section>
  );
});
