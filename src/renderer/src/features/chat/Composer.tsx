// Prompt box built on assistant-ui's Composer primitives (Root / Input / Send / Cancel) over the
// session runtime, plus one compact bar under the text: attach, the model / effort / permission /
// tool mode selectors (borderless, icon + short value), the context mini-bar and the send buttons;
// the follow-up suggestion chip, a cmdk slash-command menu and file attachments (paperclip picker,
// drag-and-drop onto the box, pasted images).
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ComposerPrimitive, useAui, useAuiState } from '@assistant-ui/react';
import { Command, CommandItem, CommandList } from '@/components/ui/command';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { ArrowUp, Brain, ChartColumn, ListPlus, Lightbulb, Lock, Paperclip, ShieldAlert, ShieldCheck, Square, TriangleAlert, Wrench, Zap } from 'lucide-react';
import * as A from '@/store/actions';
import { useApp } from '@/store/app-store';
import type { SessionState, ToolModeId } from '@/store/types';
import { TOOL_MODE_HINT, TOOL_MODE_LABEL, TOOL_MODE_PROVIDERS, TOOL_MODE_SHORT } from '@/lib/toolmode';
import { DEFAULT_MODELS, EFFORTS, fmtTokens, PERMISSION_MODES, truncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { isBusy } from '@/store/queue';
import { drafts } from './context';
import { addFiles, AttachmentList, hasFiles, pendingAttachments, pickAttachments, removeAttachment, usePendingAttachments } from './attachments';
import { QueuePanel } from './QueuePanel';
import { LimitBanner } from './LimitBanner';
import { ManualRequest } from './ManualRequest';
import { matches as isShortcut, useShortcutLabel } from '@/features/shortcuts/keymap';
import openUi from '../../../../main/providers/openui-instructions.json';

/** label: the text in the list; short: the text on the bar (defaults to the label). */
interface Opt { id: string; label: string; short?: string; hint?: string }

const PERMISSION_SHORT: Record<string, string> = { ask: 'Perguntar', acceptEdits: 'Aceitar edições', plan: 'Plano', auto: 'Automático', bypass: 'Sem restrições' };

/**
 * A selector on the bar: no border, an icon that says what it is and the short value. The list
 * opens upwards under a heading with the full labels. `children` goes after the value.
 */
function BarSelect({ value, options, onChange, heading, title, icon, className, children }: {
  value: string; options: Opt[]; onChange: (v: string) => void; heading: string; title?: string; icon?: ReactNode; className?: string; children?: ReactNode;
}) {
  const opts = value && !options.some((o) => o.id === value) ? [...options, { id: value, label: value }] : options;
  const current = opts.find((o) => o.id === value);
  return (
    <Select value={value || undefined} onValueChange={(v) => { if (v !== value) onChange(v); }}>
      <SelectTrigger
        size="sm"
        title={title || heading}
        aria-label={heading}
        className={cn(
          'h-6 max-w-[220px] gap-1 rounded-md border-transparent bg-transparent px-1.5 py-0 text-xs text-text-2 shadow-none hover:bg-surface-hover hover:text-foreground data-[size=sm]:h-6 data-[state=open]:bg-surface-hover data-[state=open]:text-foreground dark:bg-transparent dark:hover:bg-surface-hover [&_svg]:size-3.5',
          className,
        )}
      >
        {icon}
        <SelectValue>{current?.short || current?.label || value}</SelectValue>
        {children}
      </SelectTrigger>
      <SelectContent position="popper" side="top" align="start" className="min-w-[11rem]">
        <SelectGroup>
          <SelectLabel className="text-[11px]">{heading}</SelectLabel>
          {opts.map((o) => <SelectItem key={o.id} value={o.id} title={o.hint} className="text-xs">{o.label}</SelectItem>)}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

/**
 * Tool Execution Mode: the requested mode (only the ones this agent and model support). The
 * effective one, observed from the CLI, is shown after it only when it says something the request
 * does not ("auto → híbrido", or a warning when it differs). Notes (overrides, restrictions) are
 * in the tooltip and in the inspector.
 */
function ToolModeSelect({ s }: { s: SessionState }) {
  const tm = s.toolMode;
  const requested: ToolModeId = tm?.requested || s.meta.toolMode || 'auto';
  const supported = tm?.supported?.length ? tm.supported : [{ id: requested }];
  const opts: Opt[] = supported.map((o) => ({ id: o.id, label: TOOL_MODE_LABEL[o.id], short: TOOL_MODE_SHORT[o.id], hint: TOOL_MODE_HINT[o.id] }));
  if (!opts.some((o) => o.id === requested)) opts.push({ id: requested, label: `${TOOL_MODE_LABEL[requested]} (não suportado)`, short: TOOL_MODE_SHORT[requested] });
  const eff = tm?.effective || s.meta.toolModeEffective || null;
  const differs = !!eff && eff !== requested;
  const attention = !!tm?.overriddenBy || (differs && requested !== 'auto');
  const tip = [
    `Modo de execução de ferramentas — pedido: ${TOOL_MODE_LABEL[requested]} (${TOOL_MODE_HINT[requested]})`,
    `Efetivo: ${eff ? TOOL_MODE_LABEL[eff] : 'ainda não observado'}${tm?.effectiveSource ? ` — ${tm.effectiveSource}` : ''}`,
    ...supported.filter((o) => o.note).map((o) => `• ${TOOL_MODE_LABEL[o.id]}: ${o.note}`),
    ...(tm?.locked ? [tm.locked] : []),
    ...(tm?.notes || []),
    tm ? '' : 'O agente informa os modos suportados quando o CLI inicia.',
    'A preferência é salva por provedor; detalhes e métricas no inspetor.',
  ].filter(Boolean).join('\n');
  return (
    <BarSelect value={requested} options={opts} heading="Execução de ferramentas" title={tip} icon={<Wrench />} onChange={(v) => { void A.setToolMode(v as ToolModeId); }}>
      {(tm?.locked || attention || differs) && (
        <span className={cn('flex items-center gap-1 whitespace-nowrap', attention ? 'text-warn' : 'text-muted-foreground')}>
          {tm?.locked ? <Lock className={attention ? 'text-warn' : undefined} /> : attention ? <TriangleAlert className="text-warn" /> : null}
          {differs && eff ? `→ ${TOOL_MODE_SHORT[eff]}` : null}
        </span>
      )}
    </BarSelect>
  );
}

/** Context window use: the percentage, plus tokens and a small bar when the box is wide enough. */
function ContextMini({ s }: { s: SessionState }) {
  const live = s.contextLive;
  const pct = live?.used != null && live.window ? (live.used / live.window) * 100 : null;
  if (pct == null || !live) return null;
  const color = pct > 85 ? 'var(--err)' : pct > 65 ? 'var(--warn)' : 'var(--info)';
  const tokens = `${fmtTokens(live.used)} / ${fmtTokens(live.window)}`;
  return (
    <span
      className="flex h-6 items-center gap-1.5 px-1 text-[11px] whitespace-nowrap text-muted-foreground tabular-nums"
      title={`Janela de contexto: ${tokens} (${pct.toFixed(0)}%)${live.approximate ? ' — aproximado' : ''}`}
    >
      <span className="hidden @[600px]:inline">{tokens}</span>
      <span className="hidden h-1 w-10 overflow-hidden rounded-full bg-surface-3 @[600px]:block">
        <i className="block h-full rounded-full" style={{ width: `${Math.min(100, pct)}%`, background: color }} />
      </span>
      {pct.toFixed(0)}%
    </span>
  );
}

export function Composer({ s }: { s: SessionState }) {
  const aui = useAui();
  const text = useAuiState((st) => st.composer.text);
  const running = useAuiState((st) => st.thread.isRunning);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const id = s.meta.id;

  // Per-session drafts: restored on mount, saved as the user types (cleared on send, see runtime).
  useEffect(() => {
    const d = drafts.get(id);
    if (d) aui.composer().setText(d);
  }, [aui, id]);
  const setText = (t: string) => {
    aui.composer().setText(t);
    if (t) drafts.set(id, t); else drafts.delete(id);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) { el.focus(); el.setSelectionRange(t.length, t.length); }
    });
  };

  // Text sent from elsewhere ("citar no chat" in the changes panel) goes at the end.
  const insert = useApp((st) => (st.composerInsert?.sessionId === id ? st.composerInsert : null));
  useEffect(() => {
    if (!insert) return;
    const current = aui.composer().getState().text.trimEnd();
    setText(`${current ? `${current} ` : ''}${insert.text} `);
    useApp.setState({ composerInsert: null });
  }, [insert]);

  // ---- attachments ---------------------------------------------------------------------
  const atts = usePendingAttachments(id);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const hasContent = !!text.trim() || atts.length > 0;
  // Busy agent (a turn running or about to start): composer.send queues, composer.steer redirects the turn.
  const busy = isBusy(s);
  const runningPermissionMode = s.turn?.permissionMode;
  const permissionModePending = s.meta.provider === 'codex' && runningPermissionMode && runningPermissionMode !== s.meta.permissionMode;
  const steer = A.canSteer(s);
  const sendKey = useShortcutLabel('composer.send');
  const steerKey = useShortcutLabel('composer.steer');
  const stopKey = useShortcutLabel('turn.interrupt');
  // A manual session waiting for the user: the box takes their answer (src/main/providers/manual.js).
  const manual = s.meta.provider === 'manual';
  const answering = !!s.manual;
  const placeholder = answering
    ? `Escreva ou cole a resposta… (${sendKey ? `${sendKey} envia como resposta, ` : ''}Shift+Enter quebra linha)`
    : busy
    ? `O agente está trabalhando… ${[
      sendKey && `${sendKey} enfileira`,
      steer && steerKey && `${steerKey} envia agora (redireciona sem cancelar)`,
      stopKey && `${stopKey} interrompe`,
    ].filter(Boolean).join(', ')}`
    : `Escreva uma mensagem… (${sendKey ? `${sendKey} envia, ` : ''}Shift+Enter quebra linha, / para comandos)`;
  // Every send goes through here (keys and buttons): assistant-ui's own submit is never used, so
  // the same text can be queued, steered or sent depending on the agent's state.
  const submit = (how: 'queue' | 'steer') => {
    if (!hasContent) return;
    const t = text.trim();
    if (answering) {
      // Kept in the box until the answer is taken: a failure must not lose it.
      const files = pendingAttachments.get(id);
      void A.respondManual(s, t, files).then((ok) => {
        if (!ok) return;
        drafts.delete(id);
        if (aui.composer().getState().text.trim() === t) aui.composer().setText('');
        pendingAttachments.set(id, pendingAttachments.get(id).filter((a) => !files.includes(a)));
      });
      return;
    }
    drafts.delete(id);
    aui.composer().setText('');
    void A.submit(t, pendingAttachments.take(id), how);
    inputRef.current?.focus();
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault(); // skips assistant-ui's own submit
    submit('queue');
  };
  const onDragEnter = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current++;
    setDragging(true);
  };
  const onDragOver = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };
  const onDragLeave = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (!dragDepth.current) setDragging(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    void addFiles(id, Array.from(e.dataTransfer.files));
    inputRef.current?.focus();
  };
  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files || []);
    if (!files.length) return; // plain text: normal paste
    e.preventDefault();
    void addFiles(id, files);
  };

  // Back on the chat tab: focus the prompt (like the original UI).
  const activeTab = useApp((st) => st.activeTab);
  useEffect(() => { if (activeTab === 'chat') inputRef.current?.focus({ preventScroll: true }); }, [activeTab]);

  // ---- slash commands ------------------------------------------------------------------
  const commands = s.info.commands || [];
  const [sel, setSel] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const query = text.startsWith('/') && !/\s/.test(text) ? text.slice(1).toLowerCase() : null;
  const matches = useMemo(
    () => {
      if (query == null || !commands.length) return [];
      const hits = commands.filter((c) => c.name.toLowerCase().includes(query));
      // Prefix matches first, then the rest in the CLI's order.
      return [...hits.filter((c) => c.name.toLowerCase().startsWith(query)), ...hits.filter((c) => !c.name.toLowerCase().startsWith(query))].slice(0, 40);
    },
    [query, commands],
  );
  const menuOpen = matches.length > 0 && dismissed !== text;
  const selIndex = Math.max(0, Math.min(sel, matches.length - 1));
  useEffect(() => { setSel(0); }, [query]);
  useEffect(() => {
    if (menuOpen) listRef.current?.querySelector('[data-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [menuOpen, selIndex]);
  const pick = (name: string) => setText(`/${name} `);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (!menuOpen) {
      // composer.send (Enter): send, or queue while the agent works. composer.steer (Ctrl+Enter):
      // send now, redirecting the running turn without cancelling it. Any other key, Shift+Enter
      // included, is the textarea's (a new line). Both are configurable (lib/keybindings.ts).
      if (isShortcut('composer.steer', e)) { e.preventDefault(); submit('steer'); }
      else if (isShortcut('composer.send', e)) { e.preventDefault(); submit('queue'); }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = matches.length;
      setSel((selIndex + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault(); // also stops assistant-ui's Enter-to-send
      pick(matches[selIndex].name);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // don't interrupt the turn while closing the menu
      setDismissed(text);
    }
  };

  // ---- selectors -----------------------------------------------------------------------
  const provider = s.meta.provider;
  const models: { id: string; label: string; efforts?: string[] }[] = s.info.models?.length ? s.info.models : DEFAULT_MODELS[provider] || [];
  const modelEntry = models.find((m) => m.id === s.meta.model);
  const efforts = modelEntry?.efforts?.length ? ['default', ...modelEntry.efforts] : EFFORTS[provider] || ['default'];

  return (
    <div className="flex-none px-6 pt-2 pb-3.5">
      {s.suggestion && !s.turn ? (
        <button
          type="button"
          className="mx-auto mb-1 flex w-full max-w-[872px] items-center gap-1.5 text-left text-[11.5px] text-muted-foreground hover:text-foreground"
          onClick={() => setText(s.suggestion || '')}
          title="Clique para usar"
        >
          <Lightbulb className="size-3.5 shrink-0 text-warn" />
          <span className="truncate">Sugestão: {truncate(s.suggestion, 160)} (clique para usar)</span>
        </button>
      ) : null}
      <LimitBanner s={s} />
      <ManualRequest s={s} onPaste={(t) => {
        const current = aui.composer().getState().text.trimEnd();
        setText(current ? `${current}\n\n${t}` : t);
      }} />
      <QueuePanel s={s} />
      <ComposerPrimitive.Root
        onSubmit={onSubmit}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={cn(
          '@container relative mx-auto max-w-[872px] rounded-xl border border-border-strong bg-surface-1 px-2.5 py-2 transition-colors focus-within:border-ring',
          dragging && 'border-dashed border-info bg-info/5 focus-within:border-info',
        )}
      >
        {dragging && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-1.5 rounded-xl bg-surface-1/95 text-[12.5px] font-medium text-info">
            <Paperclip className="size-3.5" /> Solte os arquivos para anexar
          </div>
        )}
        {menuOpen && (
          <div ref={listRef} className="absolute inset-x-0 bottom-full z-10 mb-1.5 overflow-hidden rounded-lg border border-border-strong bg-popover shadow-[0_8px_24px_var(--shadow-popup)]">
            <Command shouldFilter={false} value={matches[selIndex]?.name} className="bg-transparent">
              <CommandList className="max-h-[260px]">
                {matches.map((c, i) => (
                  <CommandItem
                    key={c.name}
                    value={c.name}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => { if (i !== selIndex) setSel(i); }}
                    onSelect={() => pick(c.name)}
                    className="gap-2.5 rounded-none px-2.5 py-1.5 text-[12.5px]"
                  >
                    <span className="font-mono whitespace-nowrap text-info">/{c.name}</span>
                    {c.argumentHint ? <span className="font-mono text-[11.5px] whitespace-nowrap text-faint">{c.argumentHint}</span> : null}
                    <span className="min-w-0 truncate text-xs text-muted-foreground">{truncate(c.description || '', 140)}</span>
                  </CommandItem>
                ))}
              </CommandList>
            </Command>
          </div>
        )}
        <AttachmentList items={atts} onRemove={(a) => removeAttachment(id, a.path)} className="px-1 pt-0.5 pb-1.5" />
        <ComposerPrimitive.Input
          ref={inputRef}
          autoFocus
          minRows={2}
          maxRows={13}
          submitMode="none"
          cancelOnEscape={false}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onChange={(e) => { const v = e.target.value; if (v) drafts.set(id, v); else drafts.delete(id); if (dismissed && v !== dismissed) setDismissed(null); }}
          placeholder={placeholder}
          className="block max-h-[280px] min-h-[44px] w-full resize-none border-none bg-transparent px-1 py-1 leading-[1.5] text-foreground outline-none placeholder:text-muted-foreground"
        />
        {/* Selectors wrap among themselves when the box is narrow; context and send stay on the right. */}
        <div className="mt-1 flex items-end gap-2">
          <div className="flex min-h-7 min-w-0 flex-1 flex-wrap items-center gap-x-0.5 gap-y-1">
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Anexar arquivos"
              title="Anexar arquivos (também dá para arrastar arquivos ou colar imagens com Ctrl+V)"
              className="text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5"
              onClick={() => { void pickAttachments(id, s.meta.cwd).then(() => inputRef.current?.focus()); }}
            >
              <Paperclip />
            </Button>
            {!manual && <Button type="button" size="icon-xs" variant="ghost" aria-label="Pedir visualização"
              title="Adicionar ao rascunho um pedido de visualização OpenUI"
              className="text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-3.5"
              onClick={() => {
                const current = aui.composer().getState().text.trimEnd();
                const request = 'Inclua uma visualização OpenUI com os dados mais úteis para esta resposta.';
                if (current.includes(request)) return;
                const native = s.meta.provider === 'claude' || s.meta.provider === 'codex';
                setText([current, request, native ? '' : openUi.instructions].filter(Boolean).join('\n\n'));
              }}>
              <ChartColumn />
            </Button>}
            {!manual && <>
            <BarSelect
              value={s.meta.model}
              heading="Modelo"
              options={models.map((m) => ({ id: m.id, label: m.label || m.id }))}
              onChange={(v) => { void A.updateSession({ model: v }); }}
            />
            <BarSelect
              value={s.meta.effort}
              heading="Esforço de raciocínio"
              icon={<Brain />}
              options={efforts.map((e) => ({ id: e, label: e === 'default' ? 'padrão' : e }))}
              onChange={(v) => { void A.updateSession({ effort: v }); }}
            />
            <BarSelect
              value={s.meta.permissionMode}
              heading="Modo de permissão"
              title={permissionModePending ? `Este turno usa ${PERMISSION_SHORT[runningPermissionMode]}. O modo selecionado vale a partir do próximo turno.` : undefined}
              icon={s.meta.permissionMode === 'bypass' ? <ShieldAlert className="text-warn" /> : <ShieldCheck />}
              className={s.meta.permissionMode === 'bypass' ? 'text-warn hover:text-warn' : undefined}
              options={PERMISSION_MODES.filter((p) => !s.meta.delegation?.readOnly || p.id === 'plan').map((p) => ({ ...p, short: PERMISSION_SHORT[p.id] }))}
              onChange={(v) => { void A.updateSession({ permissionMode: v as SessionState['meta']['permissionMode'] }); }}
            >
              {permissionModePending && <span className="shrink-0 text-warn">· próximo turno</span>}
            </BarSelect>
            {TOOL_MODE_PROVIDERS.has(provider) ? <ToolModeSelect s={s} /> : null}
            </>}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <ContextMini s={s} />
            {answering ? (
              <Button size="xs" type="submit" disabled={!hasContent} aria-label="Enviar resposta" title="Enviar como resposta desta sessão (Enter)" className="h-7">
                <ArrowUp /> <span className="hidden @[560px]:inline">Responder</span>
              </Button>
            ) : null}
            {busy ? (
              <>
                {hasContent && !answering && (
                  <Button size="xs" variant="secondary" type="submit" aria-label="Enfileirar" title="Enfileirar: vai quando o turno atual terminar (Enter)" className="h-7">
                    <ListPlus /> <span className="hidden @[560px]:inline">Enfileirar</span>
                  </Button>
                )}
                {hasContent && steer && !answering && (
                  <Button size="xs" type="button" aria-label="Enviar agora" title={`Enviar agora para o turno em andamento: o agente recebe a mensagem sem que o turno seja cancelado${steerKey ? ` (${steerKey})` : ''}`} className="h-7" onClick={() => submit('steer')}>
                    <Zap /> <span className="hidden @[560px]:inline">Enviar agora</span>
                  </Button>
                )}
                {running ? (
                  <ComposerPrimitive.Cancel asChild>
                    <Button size="icon-xs" variant="destructive" aria-label="Parar" title="Interromper o turno (Esc)" className="size-7">
                      <Square className="fill-current" />
                    </Button>
                  </ComposerPrimitive.Cancel>
                ) : null}
              </>
            ) : answering ? null : (
              <Button size="icon-xs" type="submit" disabled={!hasContent} aria-label="Enviar" title="Enviar (Enter)" className="size-7 [&_svg:not([class*='size-'])]:size-4">
                <ArrowUp />
              </Button>
            )}
          </div>
        </div>
      </ComposerPrimitive.Root>
    </div>
  );
}
