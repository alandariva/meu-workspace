// Tool call card: collapsible summary (icon, name, title, sub-events, exit code, duration,
// status) and a lazily rendered body (command, file link, diff, input, live/final output,
// stderr, subagent activity, id).
import { memo, useState, type ReactNode } from 'react';
import {
  Bot, Brain, Check, ChevronRight, FilePen, FileText, Globe, ListChecks, Plug, Search,
  SquareTerminal, Wrench, X, type LucideIcon,
} from 'lucide-react';
import * as A from '@/store/actions';
import type { Part, ToolPart } from '@/store/types';
import { fmtMs, pretty, truncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { expandedOutputs, openState } from './context';
import { Pill, Spinner } from './pills';
import { BgOutputView, bgStatus } from '@/features/session/BgTasks';
import { sessions, useApp } from '@/store/app-store';

const OUTPUT_LIMIT = 30000;

export const CATEGORY_ICON: Record<string, LucideIcon> = {
  bash: SquareTerminal, edit: FilePen, read: FileText, search: Search, web: Globe, task: Bot, plan: ListChecks, mcp: Plug, other: Wrench,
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

function Section({ label, children }: { label: ReactNode; children: ReactNode }) {
  return <div><KvLabel>{label}</KvLabel>{children}</div>;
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

function ToolBody({ part }: { part: ToolPart; v: number }) {
  const [full, setFull] = useState(() => expandedOutputs.has(part.toolId));
  const input = part.input;
  const diff = editDiff(part);
  const sections: ReactNode[] = [];
  const hasInput = input && typeof input === 'object' && Object.keys(input).length > 0;
  if (hasInput) {
    if (input.command) sections.push(<Section key="cmd" label="Comando"><CodeBox text={String(Array.isArray(input.command) ? input.command.join(' ') : input.command) + (input.cwd ? `\n# cwd: ${input.cwd}` : '')} /></Section>);
    const file = input.file_path || input.path;
    if (file && typeof file === 'string') {
      sections.push(
        <div key="file" className="flex items-baseline gap-2">
          <span className="text-[10.5px] tracking-[.6px] text-muted-foreground uppercase">Arquivo</span>
          <button type="button" className="min-w-0 truncate text-left font-mono text-[12px] text-info hover:underline" title="Abrir no editor" onClick={() => A.openFile(file)}>{file}</button>
        </div>,
      );
    }
    if (diff) sections.push(<Section key="diff" label="Alterações"><DiffBox lines={diff} /></Section>);
    const rest: Record<string, unknown> = { ...input };
    for (const k of ['command', 'cwd', 'file_path', 'old_string', 'new_string', 'content', 'changes', 'edits']) if (diff || k === 'command' || k === 'cwd') delete rest[k];
    if (Object.keys(rest).length) sections.push(<Section key="in" label="Entrada"><CodeBox text={pretty(rest)} /></Section>);
  } else if (part.partial) {
    sections.push(<Section key="partial" label="Entrada (sendo gerada)"><CodeBox text={part.partial} /></Section>);
  }
  const out = part.done ? part.output : part.liveOutput;
  if (out) {
    const shown = full || out.length <= OUTPUT_LIMIT ? out : out.slice(0, OUTPUT_LIMIT);
    sections.push(
      <div key="out">
        <KvLabel>
          <span>{part.done ? (part.isError ? 'Erro' : 'Resultado') : 'Saída (ao vivo)'}</span>
          <span>{out.length.toLocaleString('pt-BR')} caracteres</span>
        </KvLabel>
        <CodeBox text={shown} err={part.isError} />
        {!full && out.length > OUTPUT_LIMIT && (
          <button
            type="button"
            className="mt-1.5 rounded-md border border-border bg-surface-2 px-2 py-0.5 text-[11.5px] hover:bg-surface-hover"
            onClick={() => { expandedOutputs.add(part.toolId); setFull(true); }}
          >
            Mostrar tudo ({(out.length - OUTPUT_LIMIT).toLocaleString('pt-BR')} caracteres restantes)
          </button>
        )}
      </div>,
    );
  } else if (!part.done) {
    sections.push(<div key="running" className="text-muted-foreground">Executando…</div>);
  }
  if (part.bgTaskId) sections.push(<BgSection key="bg" part={part} />);
  if (part.structured && !diff && part.structured.stderr) {
    sections.push(<Section key="stderr" label="stderr"><CodeBox text={String(part.structured.stderr)} err /></Section>);
  }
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
      <div className={cn('text-[12.5px] whitespace-pre-wrap', c.type === 'thinking' ? 'text-muted-foreground' : 'text-text-2')}>
        {c.type === 'thinking' && <Brain className="mr-1 inline size-3 align-[-1px] text-think" />}
        {truncate(c.text, 2000)}
      </div>
    );
  }
  const Icon = CATEGORY_ICON[c.category || 'other'] || Wrench;
  return (
    <div className="flex items-center gap-1.5 font-mono text-[11.5px] text-muted-foreground">
      <Icon className="size-3 shrink-0 text-tool" />
      <span className="text-text-2">{c.name}</span>
      <span className="min-w-0 truncate">{truncate(c.title || '', 100)}</span>
      {c.done ? (c.isError ? <X className="size-3 shrink-0 text-err" /> : <Check className="size-3 shrink-0 text-ok" />) : <Spinner className="size-3" />}
    </div>
  );
}

/** One tool call. `v` is the part version: the card re-renders only when it changes. */
export const ToolCard = memo(function ToolCard({ part, v }: { part: ToolPart; v: number }) {
  const [open, setOpenState] = useState(() => openState.get(part.toolId) ?? false);
  const toggle = () => { const o = !open; openState.set(part.toolId, o); setOpenState(o); };
  const Icon = CATEGORY_ICON[part.category || 'other'] || Wrench;
  const name = part.name || 'ferramenta';
  let title = part.title ? part.title.replace(new RegExp(`^${escapeRe(name)}:\\s*`), '') : part.partial ? truncate(part.partial, 120) : '';
  if (title === name) title = '';
  const dur = part.done ? part.durationMs : Date.now() - part.startedAt;
  return (
    <div className={cn('my-1.5 overflow-hidden rounded-lg border bg-surface-1', part.isError ? 'border-[#6b2b33]' : 'border-border')}>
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
