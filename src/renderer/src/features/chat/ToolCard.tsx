// Tool call card: collapsible summary (icon, name, title, sub-events, exit code, duration,
// status) and a lazily rendered body (command, file link, diff, input, live/final output,
// stderr, subagent activity, id).
import { createContext, memo, useContext, useEffect, useState, type ReactNode } from 'react';
import {
  Bot, Brain, Braces, ChevronRight, FilePen, FileText, Globe, ListChecks, Plug, Search,
  SquareTerminal, Wrench, type LucideIcon,
} from 'lucide-react';
import * as A from '@/store/actions';
import { api } from '@/store/api';
import type { Part, ToolPart } from '@/store/types';
import { fmtMs, pretty, truncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { expandedOutputs, openState, useChatSession } from './context';
import { ToolImages } from './ImageViewer';
import { Pill, Spinner } from './pills';
import { BgOutputView, bgStatus } from '@/features/session/BgTasks';
import { FileRef } from '@/features/files/file-actions';
import { sessions, useApp } from '@/store/app-store';

const OUTPUT_LIMIT = 30000;

export const CATEGORY_ICON: Record<string, LucideIcon> = {
  bash: SquareTerminal, edit: FilePen, read: FileText, search: Search, web: Globe, task: Bot, plan: ListChecks, mcp: Plug, other: Wrench, program: Braces,
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export { Pill, Spinner };

/** Diff lines for edit-like tools (Claude structuredPatch / old→new strings / Codex changes / Write). */
export function editDiff(part: ToolPart): string[] | null {
  const st = part.structured;
  if (st && Array.isArray(st.structuredPatch) && st.structuredPatch.length) {
    const lines: string[] = [];
    for (const hunk of st.structuredPatch) {
      lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
      lines.push(...(hunk.lines || []));
    }
    return lines;
  }
  const input = part.input || {};
  if (Array.isArray(input.changes) && input.changes.some((c: any) => c && c.diff)) {
    const lines: string[] = [];
    for (const c of input.changes) { lines.push(`--- ${c.path} (${c.kind?.type || c.kind || ''})`); lines.push(...String(c.diff || '').split('\n')); }
    return lines;
  }
  if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return [...input.old_string.split('\n').map((l: string) => '-' + l), ...input.new_string.split('\n').map((l: string) => '+' + l)];
  }
  if (Array.isArray(input.edits)) {
    const lines: string[] = [];
    input.edits.forEach((e: any, i: number) => {
      lines.push(`@@ edição ${i + 1} @@`);
      lines.push(...String(e?.old_string || '').split('\n').map((l) => '-' + l), ...String(e?.new_string || '').split('\n').map((l) => '+' + l));
    });
    return lines;
  }
  if (typeof input.content === 'string' && (part.name === 'Write' || part.name === 'write_file')) {
    return input.content.split('\n').slice(0, 400).map((l: string) => '+' + l);
  }
  return null;
}

function DiffBox({ lines }: { lines: string[] }) {
  return (
    <pre className="mw-codebox mw-diff">
      {lines.map((l, i) => {
        const cls = l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : '';
        return cls ? <span key={i} className={cls}>{l}</span> : <span key={i}>{l}{'\n'}</span>;
      })}
    </pre>
  );
}

const KvLabel = ({ children }: { children: ReactNode }) => (
  <div className="mb-0.5 flex justify-between text-[10.5px] tracking-[.6px] text-muted-foreground uppercase">{children}</div>
);

// col: which search column the section shows (see features/chat/reveal.ts).
function Section({ label, children, col }: { label: ReactNode; children: ReactNode; col?: 'cmd' | 'out' }) {
  return <div data-mw-col={col}><KvLabel>{label}</KvLabel>{children}</div>;
}

const CodeBox = ({ text, err }: { text: string; err?: boolean }) => <pre className={cn('mw-codebox', err && 'err')}>{text}</pre>;

/** The background task a tool call started: status, summary and the live output file. */
function BgSection({ part }: { part: ToolPart }) {
  const sessionId = useApp((st) => st.activeId);
  const task = sessionId ? sessions.get(sessionId)?.bgTasks.find((t) => t.id === part.bgTaskId) : undefined;
  const outputFile = useApp((st) => st.activeId ? sessions.get(st.activeId)?.bgTasks.find((t) => t.id === part.bgTaskId)?.outputFile : undefined);
  if (!sessionId || !task) return null;
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-info/25 bg-info/5 px-2 py-1.5">
      <div className="flex items-center gap-2 text-[12px]">
        <span className="text-text-2">Tarefa em background</span>
        <Pill tone={bgStatus(task.status).tone}>{bgStatus(task.status).label}</Pill>
        {task.summary && task.status !== 'running' ? <span className="min-w-0 truncate text-muted-foreground" title={task.summary}>{task.summary}</span> : null}
        {task.status === 'running' && (
          <button type="button" className="ml-auto rounded border border-err/40 px-1.5 py-px text-[11px] text-err hover:bg-err/10" onClick={() => void A.stopBgTask(task.id, sessionId)}>parar</button>
        )}
      </div>
      {outputFile && <BgOutputView sessionId={sessionId} task={task} />}
    </div>
  );
}

type Result = Awaited<ReturnType<typeof api.toolResult>>;
export const ToolResultLoader = createContext<((ref: string) => Promise<Result>) | null>(null);

function useToolResult(ref?: string) {
  const sessionId = useChatSession()?.meta.id;
  const load = useContext(ToolResultLoader);
  const [loaded, setLoaded] = useState<{ ref: string; detail: Result; error?: string }>();
  useEffect(() => {
    if (!ref || (!load && !sessionId)) return;
    let live = true;
    (load ? load(ref) : api.toolResult(sessionId!, ref)).then(
      (detail) => { if (live) setLoaded({ ref, detail }); },
      (e: Error) => { if (live) setLoaded({ ref, detail: null, error: e.message }); },
    );
    return () => { live = false; };
  }, [sessionId, ref, load]);
  return ref && loaded?.ref === ref ? loaded : undefined;
}

function ResultOutput({ part, loaded, label }: { part: ToolPart; loaded?: ReturnType<typeof useToolResult>; label?: string }) {
  const [full, setFull] = useState(() => expandedOutputs.has(part.toolId));
  const out = part.done ? loaded?.detail?.output || part.output : part.liveOutput;
  const count = Math.max(part.outputLength || 0, out?.length || 0);
  const shown = full || !out ? out : out.slice(0, OUTPUT_LIMIT);
  const status = part.detailId && !loaded ? 'Carregando resultado…'
    : loaded?.error ? `Falha ao carregar os detalhes: ${loaded.error}`
    : part.detailsRemoved || (part.detailId && !loaded?.detail) ? 'Detalhes removidos do armazenamento.' : null;
  if (!out && !status) return part.done ? null : <div className="text-muted-foreground">Executando…</div>;
  return (
    <div data-mw-col="out">
      <KvLabel>
        <span>{label || (part.done ? (part.isError ? 'Erro' : 'Resultado') : 'Saída (ao vivo)')}</span>
        {count > 0 && <span>{count.toLocaleString('pt-BR')} caracteres</span>}
      </KvLabel>
      {shown && <CodeBox text={shown} err={part.isError} />}
      {status && <div className="mt-1 text-xs text-muted-foreground" role="status">{status}</div>}
      {!full && out && out.length > OUTPUT_LIMIT && (
        <button
          type="button"
          className="mt-1.5 rounded-md border border-border bg-surface-2 px-2 py-0.5 text-[11.5px] hover:bg-surface-hover"
          onClick={() => { expandedOutputs.add(part.toolId); setFull(true); }}
        >
          Mostrar tudo ({(out.length - OUTPUT_LIMIT).toLocaleString('pt-BR')} caracteres restantes)
        </button>
      )}
    </div>
  );
}

function StructuredResult({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-xs text-muted-foreground">Dados estruturados</summary>
      {open && <CodeBox text={pretty(value)} />}
    </details>
  );
}

function ToolBody({ part }: { part: ToolPart; v: number }) {
  const loaded = useToolResult(part.detailId);
  const structured = loaded?.detail?.structured ?? part.structured;
  const input = part.input;
  const diff = editDiff({ ...part, structured });
  const sections: ReactNode[] = [];
  const hasInput = input && typeof input === 'object' && Object.keys(input).length > 0;
  if (hasInput) {
    if (input.command) sections.push(<Section key="cmd" col="cmd" label="Comando"><CodeBox text={String(Array.isArray(input.command) ? input.command.join(' ') : input.command) + (input.cwd ? `\n# cwd: ${input.cwd}` : '')} /></Section>);
    const file = input.file_path || input.path;
    if (file && typeof file === 'string') {
      sections.push(
        <div key="file" data-mw-col="file" className="flex items-baseline gap-2">
          <span className="text-[10.5px] tracking-[.6px] text-muted-foreground uppercase">Arquivo</span>
          <FileRef raw={file} variant="text" className="min-w-0 truncate font-mono text-[12px]">{file}</FileRef>
        </div>,
      );
    }
    if (diff) sections.push(<Section key="diff" col="cmd" label="Alterações"><DiffBox lines={diff} /></Section>);
    const rest: Record<string, unknown> = { ...input };
    for (const k of ['command', 'cwd', 'file_path', 'old_string', 'new_string', 'content', 'changes', 'edits']) if (diff || k === 'command' || k === 'cwd') delete rest[k];
    if (Object.keys(rest).length) sections.push(<Section key="in" col="cmd" label="Entrada"><CodeBox text={pretty(rest)} /></Section>);
  } else if (part.partial) {
    sections.push(<Section key="partial" label="Entrada (sendo gerada)"><CodeBox text={part.partial} /></Section>);
  }
  sections.push(<ResultOutput key="out" part={part} loaded={loaded} />);
  if (part.bgTaskId) sections.push(<BgSection key="bg" part={part} />);
  if (!diff && structured?.stderr) {
    sections.push(<Section key="stderr" col="out" label="stderr"><CodeBox text={String(structured.stderr)} err /></Section>);
  }
  if (structured != null) sections.push(<StructuredResult key="structured" value={structured} />);
  if (part.children?.length) {
    sections.push(
      <Section key="kids" label="Atividade do subagente">
        <div className="flex flex-col gap-1 border-l-2 border-border-strong pl-2.5">
          {part.children.map((c, i) => <ChildRow key={(c as any).blockId || (c as any).toolId || i} c={c} />)}
        </div>
      </Section>,
    );
  }
  sections.push(<div key="id" className="font-mono text-[11px] text-muted-foreground">id: {part.toolId}</div>);
  return <div className="flex flex-col gap-2 border-t border-border px-2.5 py-2">{sections}</div>;
}

function ChildRow({ c }: { c: Part }) {
  if (c.type === 'text' || c.type === 'thinking') {
    return (
      <div data-mw-part={c.blockId} className={cn('text-[12.5px] whitespace-pre-wrap', c.type === 'thinking' ? 'text-muted-foreground' : 'text-text-2')}>
        {c.type === 'thinking' && <Brain className="mr-1 inline size-3 align-[-1px] text-think" />}
        {truncate(c.text, 2000)}
      </div>
    );
  }
  return <ToolCard part={c} v={c.v} />;
}

function ProgramOutput({ part }: { part: ToolPart }) {
  const loaded = useToolResult(part.detailId);
  return <ResultOutput part={part} loaded={loaded} label={part.isError ? 'Erro' : 'Saída do script'} />;
}

/** Tool calls by name, e.g. "Bash ×2, Read". */
function callsSummary(calls: ToolPart[]) {
  const n = new Map<string, number>();
  for (const c of calls) n.set(c.name || 'ferramenta', (n.get(c.name || 'ferramenta') || 0) + 1);
  return [...n].map(([k, c]) => (c > 1 ? `${k} ×${c}` : k)).join(', ');
}

/**
 * A programmatic execution (Codex `exec` cell / Claude REPL script): the JavaScript the model
 * wrote, its output, and the tool calls it made, grouped inside it (always listed).
 */
const ProgramCard = memo(function ProgramCard({ part }: { part: ToolPart; v: number }) {
  const key = `prog:${part.toolId}`;
  const [open, setOpen] = useState(() => openState.get(key) ?? false);
  const toggle = () => { const o = !open; openState.set(key, o); setOpen(o); };
  const calls = (part.children || []).filter((c): c is ToolPart => c.type === 'tool');
  const code = typeof part.input?.code === 'string' ? part.input.code : null;
  const dur = part.done ? part.durationMs : Date.now() - part.startedAt;
  const failed = calls.filter((c) => c.isError && !c.interrupted).length;
  return (
    <div data-mw-part={part.toolId} className={cn('my-1.5 overflow-hidden rounded-lg border bg-surface-1', part.isError ? 'border-err-line' : 'border-tool-line')}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        title={open ? 'Esconder o código e a saída' : 'Ver o código JavaScript e a saída do script'}
        className="grid w-full grid-cols-[14px_16px_minmax(0,1fr)_auto] items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] select-none hover:bg-surface-2"
      >
        <ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <Braces className={cn('size-4', part.isError ? 'text-err' : 'text-think')} />
        <span className="truncate text-text-2">
          <b className={cn('mr-1.5 font-semibold', part.isError ? 'text-err' : 'text-think')}>Execução programática</b>
          <span className="text-muted-foreground">{part.name === 'exec' ? 'Codex · célula exec' : 'Claude Code · REPL'} · {calls.length} {calls.length === 1 ? 'chamada' : 'chamadas'}{calls.length ? `: ${callsSummary(calls)}` : ''}</span>
        </span>
        <span className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
          {part.programPending ? <Pill title="Agrupado pela requisição do modelo que chamou o REPL; o vínculo exato chega do transcript do CLI no fim do turno">ao vivo</Pill> : null}
          {failed ? <Pill tone="err">{failed} {failed === 1 ? 'falhou' : 'falharam'}</Pill> : null}
          {dur != null && <span className="tabular-nums">{fmtMs(dur)}</span>}
          {!part.done ? <Spinner /> : part.interrupted ? <Pill tone="warn">interrompido</Pill> : part.isError ? <Pill tone="err">erro</Pill> : <Pill tone="ok">ok</Pill>}
        </span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-border px-2.5 py-2">
          <Section col="cmd" label="Código (JavaScript)">
            {code ? <CodeBox text={code} /> : <div className="text-[12px] text-muted-foreground">O código aparece quando o turno termina (vem do transcript do CLI).</div>}
          </Section>
          {part.done && <ProgramOutput part={part} />}
          <div className="font-mono text-[11px] text-muted-foreground">id: {part.toolId}</div>
        </div>
      )}
      {calls.length ? (
        <div className="border-t border-border bg-surface-1/60 py-0.5 pr-1.5 pl-3">
          <div className="border-l-2 border-tool-line pl-2">
            {calls.map((c) => <ToolCard key={c.toolId} part={c} v={c.v} />)}
          </div>
        </div>
      ) : null}
    </div>
  );
});

/** One tool call. `v` is the part version: the card re-renders only when it changes. */
export const ToolCard = memo(function ToolCard({ part, v }: { part: ToolPart; v: number }) {
  return (
    <>
      <ToolImages toolId={part.toolId} />
      {part.category === 'program' ? <ProgramCard part={part} v={v} /> : <ToolCallCard part={part} v={v} />}
    </>
  );
});

const ToolCallCard = memo(function ToolCallCard({ part, v }: { part: ToolPart; v: number }) {
  const [open, setOpenState] = useState(() => openState.get(part.toolId) ?? false);
  const toggle = () => { const o = !open; openState.set(part.toolId, o); setOpenState(o); };
  const Icon = CATEGORY_ICON[part.category || 'other'] || Wrench;
  const name = part.name || 'ferramenta';
  let title = part.title ? part.title.replace(new RegExp(`^${escapeRe(name)}:\\s*`), '') : part.partial ? truncate(part.partial, 120) : '';
  if (title === name) title = '';
  const dur = part.done ? part.durationMs : Date.now() - part.startedAt;
  return (
    <div data-mw-part={part.toolId} className={cn('my-1.5 overflow-hidden rounded-lg border bg-surface-1', part.isError ? 'border-err-line' : 'border-border')}>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="grid w-full grid-cols-[14px_16px_minmax(0,1fr)_auto] items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] select-none hover:bg-surface-2"
      >
        <ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <Icon className={cn('size-4', part.isError ? 'text-err' : 'text-tool')} />
        <span className="truncate font-mono text-[12px] text-text-2">
          <b className={cn('mr-1.5 font-sans font-semibold', part.isError ? 'text-err' : 'text-tool')}>{name}</b>
          {title}
        </span>
        <span className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
          {part.children?.length ? <Pill>{part.children.length} sub-eventos</Pill> : null}
          {part.bgStatus ? (
            <Pill tone={bgStatus(part.bgStatus).tone} className="gap-1">
              {part.bgStatus === 'running' ? <Spinner className="size-3" /> : null}background: {bgStatus(part.bgStatus).label}
            </Pill>
          ) : null}
          {part.exitCode != null && <Pill tone={part.exitCode === 0 ? 'ok' : 'err'}>exit {part.exitCode}</Pill>}
          {dur != null && <span className="tabular-nums">{fmtMs(dur)}</span>}
          {!part.done ? <Spinner /> : part.interrupted ? <Pill tone="warn">interrompido</Pill> : part.isError ? <Pill tone="err">erro</Pill> : <Pill tone="ok">ok</Pill>}
        </span>
      </button>
      {open && <ToolBody part={part} v={v} />}
    </div>
  );
});
