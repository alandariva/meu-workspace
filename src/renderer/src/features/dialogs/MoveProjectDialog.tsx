// "Renomear ou mover pasta" of a project: the app renames/moves the folder on disk (or, when it was
// already moved outside the app, just points the project at the new place) and updates the
// project, its sessions and the open files. Before doing it, the main process plans the change
// (src/main/project-move.js) and the dialog shows exactly what will happen.
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Check, FolderInput, FolderPen, Info, Loader2, XCircle } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { PROVIDER_META } from '@/lib/format';
import { inFolder } from '@/lib/projects.js';
import { api } from '@/store/api';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { Project, ProjectMovePlan } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type Mode = 'move' | 'relink';

// While the folder is being moved the dialog stays open (its result or error shows there).
let moving = false;

const WIN = navigator.userAgent.includes('Windows');
const SEP = WIN ? '\\' : '/';
const fieldLabel = 'text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase';
const trimSep = (p: string) => (/^[a-z]:[\\/]?$/i.test(p) || p === '/' ? p : p.replace(/[\\/]+$/, ''));
const baseOf = (p: string) => trimSep(p).split(/[\\/]/).pop() || '';
const parentOf = (p: string) => {
  const t = trimSep(p);
  const i = Math.max(t.lastIndexOf('\\'), t.lastIndexOf('/'));
  if (i < 0) return '';
  const head = t.slice(0, i);
  return /^[a-z]:$/i.test(head) ? head + SEP : head || SEP;
};
const joinPath = (dir: string, name: string) => {
  const d = dir.trim();
  const n = name.trim();
  if (!d || !n) return '';
  return /[\\/]$/.test(d) ? d + n : d + SEP + n;
};
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function Line({ icon, tone = 'default', children }: { icon?: React.ReactNode; tone?: 'default' | 'warn' | 'err' | 'ok'; children: React.ReactNode }) {
  return (
    <li className={cn('flex items-start gap-2 text-xs leading-relaxed',
      tone === 'warn' && 'text-warn', tone === 'err' && 'text-err', tone === 'ok' && 'text-text-2', tone === 'default' && 'text-text-2')}
    >
      <span className="mt-[3px] shrink-0 [&_svg]:size-3.5">{icon || <Check className="text-ok" />}</span>
      <span className="min-w-0 break-words [&_code]:rounded [&_code]:bg-surface-3 [&_code]:px-1 [&_code]:font-mono [&_code]:text-[11px]">{children}</span>
    </li>
  );
}

function PlanView({ plan, project, dirty, loading }: { plan: ProjectMovePlan | null; project: Project; dirty: string[]; loading: boolean }) {
  if (!plan) {
    return <div className="flex items-center gap-2 text-xs text-muted-foreground">{loading ? <><Loader2 className="size-3.5 animate-spin" /> Verificando…</> : 'Informe o caminho novo.'}</div>;
  }
  const running = plan.sessions.filter((s) => s.process && !s.busy);
  const nested = plan.projects.filter((p) => p.id !== project.id);
  const to = plan.to || '';
  let folderLine: React.ReactNode;
  if (plan.mode === 'relink') folderLine = <>Nenhum arquivo é movido: o projeto passa a apontar para <code>{to}</code>.</>;
  else if (plan.caseOnly) folderLine = <>Trocar maiúsculas e minúsculas do nome: <code>{baseOf(plan.from)}</code> → <code>{baseOf(to)}</code>.</>;
  else if (plan.sameParent) folderLine = <>Renomear a pasta <code>{baseOf(plan.from)}</code> para <code>{baseOf(to)}</code>.</>;
  else if (plan.sameVolume === false) folderLine = <>Copiar a pasta para <code>{to}</code> e, depois da cópia, apagar a original.</>;
  else folderLine = <>Mover a pasta para <code>{to}</code>.</>;
  const providers = [...new Set(plan.sessions.map((s) => PROVIDER_META[s.provider]?.short || s.provider))].join(', ');
  const owned = (p: string) => plan.sessions.filter((s) => s.owned && s.nativeId && s.provider === p).length;
  const movedCli = [
    owned('claude') && `${owned('claude')} no Claude Code`,
    owned('codex') && `${owned('codex')} no Codex`,
  ].filter(Boolean) as string[];
  return (
    <ul className="flex flex-col gap-1.5">
      {plan.hint && <li className="text-xs text-muted-foreground">{plan.hint}</li>}
      {plan.errors.map((e) => <Line key={e} tone="err" icon={<XCircle />}>{e}</Line>)}
      {dirty.length > 0 && (
        <Line tone="err" icon={<XCircle />}>Há arquivos com alterações não salvas nesta pasta ({dirty.map(baseOf).join(', ')}). Salve ou descarte antes.</Line>
      )}
      {plan.to && !plan.hint && !plan.errors.length && <Line>{folderLine}</Line>}
      {nested.length > 0 && <Line>{count(nested.length, 'projeto aninhado acompanha', 'projetos aninhados acompanham')} a pasta: {nested.map((p) => p.name).join(', ')}.</Line>}
      <Line>
        {plan.sessions.length
          ? <>{count(plan.sessions.length, 'sessão do app passa', 'sessões do app passam')} a usar o caminho novo ({providers}).</>
          : 'Nenhuma sessão do app trabalha nesta pasta.'}
      </Line>
      {running.length > 0 && (
        <Line icon={<Info className="text-info" />}>
          {count(running.length, 'processo de CLI aberto vai ser parado', 'processos de CLI abertos vão ser parados')}. A conversa continua na próxima mensagem (<code>--resume</code>).
        </Line>
      )}
      {plan.terminals.length > 0 && (
        <Line tone="warn" icon={<AlertTriangle />}>{count(plan.terminals.length, 'terminal aberto nesta pasta vai ser fechado', 'terminais abertos nesta pasta vão ser fechados')}.</Line>
      )}
      {movedCli.length > 0 && (
        <Line>
          As conversas criadas pelo app vão junto também no histórico dos CLIs ({movedCli.join(', ')}): lá elas passam a aparecer na pasta nova.
        </Line>
      )}
      <Line icon={<Info className="text-info" />}>
        Conversas criadas fora do app ficam onde estão no histórico dos CLIs. O projeto guarda o caminho antigo para continuar listando essas conversas, e elas retomam no caminho novo.
      </Line>
      {plan.warnings.map((w) => <Line key={w} tone="warn" icon={<AlertTriangle />}>{w}</Line>)}
    </ul>
  );
}

function MoveForm({ project }: { project: Project }) {
  const dirtyFiles = useApp((s) => s.dirtyFiles);
  const [mode, setMode] = useState<Mode>('move');
  const [name, setName] = useState(baseOf(project.path));
  const [parent, setParent] = useState(parentOf(project.path));
  const [relinkTo, setRelinkTo] = useState('');
  const [renameProject, setRenameProject] = useState(project.name === baseOf(project.path));
  const [plan, setPlan] = useState<ProjectMovePlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);

  const target = mode === 'move' ? joinPath(parent, name) : relinkTo.trim();
  const dirty = useMemo(() => dirtyFiles.filter((f) => inFolder(project.path, f)), [dirtyFiles, project.path]);

  // The first plan says whether the folder still exists: a missing one starts in "already moved".
  const first = useRef(true);
  useEffect(() => {
    let live = true;
    setPlanning(true);
    const t = setTimeout(() => {
      api.planProjectMove(project.id, target, mode)
        .then((p) => {
          if (!live) return;
          if (first.current && !p.sourceExists && mode === 'move') { first.current = false; setMode('relink'); return; }
          first.current = false;
          setPlan(p);
        })
        .catch((e) => { if (live) { setPlan(null); setError(e?.message || String(e)); } })
        .finally(() => { if (live) setPlanning(false); });
    }, 200);
    return () => { live = false; clearTimeout(t); };
  }, [project.id, target, mode]);

  useEffect(() => { if (mode === 'move') setTimeout(() => nameRef.current?.select(), 0); }, [mode]);

  const choose = async (forRelink: boolean) => {
    const f = await api.pickFolder((forRelink ? relinkTo : parent) || parentOf(project.path) || undefined);
    if (!f) return;
    if (forRelink) setRelinkTo(f); else setParent(f);
  };

  const blocked = !plan || !!plan.errors.length || !!plan.hint || dirty.length > 0 || !target;
  const newBase = baseOf(target);
  const verb = mode === 'relink' ? 'Atualizar caminho' : plan?.sameParent || plan?.caseOnly ? 'Renomear pasta' : 'Mover pasta';

  const run = async () => {
    if (blocked || busy) return;
    setBusy(true);
    setError(null);
    moving = true;
    try {
      const r = await A.moveProjectFolder(project.id, target, mode, renameProject && !!newBase && newBase !== project.name);
      setApp({ moveProject: null });
      const renamed = parentOf(r.from).toLowerCase() === parentOf(r.to).toLowerCase();
      const what = r.method === 'relink' ? 'Caminho do projeto atualizado' : r.method === 'copy' ? 'Pasta movida para a outra unidade' : renamed ? 'Pasta renomeada' : 'Pasta movida';
      toast.success(`${what}: ${r.to}`, { description: `${count(r.sessions, 'sessão atualizada', 'sessões atualizadas')}${r.cli.claude + r.cli.codex ? ` · ${count(r.cli.claude + r.cli.codex, 'conversa movida', 'conversas movidas')} no histórico dos CLIs` : ''}${r.stopped ? ` · ${count(r.stopped, 'processo parado', 'processos parados')}` : ''}${r.terminals ? ` · ${count(r.terminals, 'terminal fechado', 'terminais fechados')}` : ''}` });
      for (const w of r.warnings) toast.warning(w, { duration: 12000 });
    } catch (e: any) {
      setError(e?.message || String(e));
      setBusy(false);
    } finally {
      moving = false;
    }
  };
  const onEnter = (e: React.KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); run(); } };

  const modeCard = (id: Mode, icon: React.ReactNode, title: string, text: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={mode === id}
      disabled={busy}
      onClick={() => { setMode(id); setError(null); }}
      className={cn(
        'flex min-w-0 flex-col rounded-[10px] border border-border bg-surface-2 px-3 py-2.5 text-left transition-colors outline-none hover:border-border-strong focus-visible:border-ring',
        mode === id && 'border-info shadow-[inset_0_0_0_1px_var(--info)] hover:border-info',
      )}
    >
      <span className="flex items-center gap-1.5 font-semibold text-foreground [&_svg]:size-4 [&_svg]:text-warn/80">{icon}{title}</span>
      <span className="mt-1 text-[11.5px] leading-snug text-muted-foreground">{text}</span>
    </button>
  );

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">Renomear ou mover a pasta do projeto</DialogTitle>
        <DialogDescription className="text-xs text-muted-foreground">
          <span className="font-medium text-text-2">{project.name}</span> · <span className="font-mono break-all">{project.path}</span>
          {plan && !plan.sourceExists && <span className="text-warn"> (pasta não encontrada)</span>}
        </DialogDescription>
      </DialogHeader>

      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto pr-1">
        <div role="radiogroup" aria-label="O que fazer" className="grid grid-cols-2 gap-2.5">
          {modeCard('move', <FolderPen />, 'Renomear ou mover', 'O app move a pasta no disco e atualiza o projeto e as sessões.')}
          {modeCard('relink', <FolderInput />, 'A pasta já foi movida', 'Você já moveu ou renomeou fora do app: só atualizar o caminho.')}
        </div>

        {mode === 'move' ? (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mv-name" className={fieldLabel}>Nome da pasta</Label>
              <Input id="mv-name" ref={nameRef} value={name} spellCheck={false} disabled={busy} onChange={(e) => setName(e.target.value)} onKeyDown={onEnter} className="h-8 font-mono text-xs md:text-xs" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mv-parent" className={fieldLabel}>Dentro de</Label>
              <div className="flex gap-2">
                <Input id="mv-parent" value={parent} spellCheck={false} disabled={busy} onChange={(e) => setParent(e.target.value)} onKeyDown={onEnter} className="h-8 font-mono text-xs md:text-xs" />
                <Button type="button" size="sm" variant="outline" className="h-8 text-[12.5px]" disabled={busy} onClick={() => choose(false)}>Escolher…</Button>
              </div>
            </div>
            {target && (
              <div className="flex min-w-0 items-start gap-1.5 text-[11.5px] text-muted-foreground">
                <ArrowRight className="mt-[2px] size-3 shrink-0" />
                <span>Caminho novo: <span className="font-mono break-all text-foreground">{target}</span></span>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="mv-relink" className={fieldLabel}>Onde a pasta está agora</Label>
            <div className="flex gap-2">
              <Input id="mv-relink" autoFocus value={relinkTo} spellCheck={false} disabled={busy} placeholder="Caminho completo da pasta" onChange={(e) => setRelinkTo(e.target.value)} onKeyDown={onEnter} className="h-8 font-mono text-xs md:text-xs" />
              <Button type="button" size="sm" variant="outline" className="h-8 text-[12.5px]" disabled={busy} onClick={() => choose(true)}>Escolher…</Button>
            </div>
          </div>
        )}

        {newBase && newBase !== project.name && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={renameProject} disabled={busy} onCheckedChange={(v) => setRenameProject(v === true)} />
            Renomear também o projeto no app: "{project.name}" → "{newBase}"
          </label>
        )}

        <div className="flex flex-col gap-2 rounded-md border border-border bg-surface-1 px-3 py-2.5">
          <div className={cn(fieldLabel, 'flex items-center gap-1.5')}>O que vai acontecer {planning && plan && <Loader2 className="size-3 animate-spin" />}</div>
          <PlanView plan={plan} project={project} dirty={dirty} loading={planning} />
        </div>
        {error && <div className="rounded-md border border-err/40 bg-err/10 px-2.5 py-2 text-xs break-words whitespace-pre-line text-err">{error}</div>}
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" className="text-[12.5px]" disabled={busy} onClick={() => setApp({ moveProject: null })}>Cancelar</Button>
        <Button size="sm" className="text-[12.5px]" disabled={blocked || busy || planning} onClick={run}>
          {busy && <Loader2 className="animate-spin" />} {busy ? (mode === 'relink' ? 'Atualizando…' : 'Movendo…') : verb}
        </Button>
      </DialogFooter>
    </>
  );
}

export function MoveProjectDialog() {
  const req = useApp((s) => s.moveProject);
  const project = useApp((s) => (s.moveProject ? s.projects.find((p) => p.id === s.moveProject!.id) || null : null));
  // Keep the last project while the close animation runs; a new request starts a fresh form.
  const last = useRef<Project | null>(null);
  if (project) last.current = project;
  const shown = project || last.current;
  const seq = useRef(0);
  const prev = useRef<typeof req>(null);
  if (req && req !== prev.current) seq.current++;
  prev.current = req;
  return (
    <Dialog open={!!req && !!project} onOpenChange={(o) => { if (!o && !moving) setApp({ moveProject: null }); }}>
      <DialogContent className="flex max-h-[calc(100vh-48px)] flex-col gap-4 p-5 text-[13px] sm:max-w-[600px]">
        {shown && <MoveForm key={seq.current} project={shown} />}
      </DialogContent>
    </Dialog>
  );
}
