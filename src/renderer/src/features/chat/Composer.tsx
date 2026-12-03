// Prompt box built on assistant-ui's Composer primitives (Root / Input / Send / Cancel) over the
// session runtime, plus model / effort / permission selectors, the context mini-bar, the
// follow-up suggestion chip and a cmdk slash-command menu.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ComposerPrimitive, useAui, useAuiState } from '@assistant-ui/react';
import { Command, CommandItem, CommandList } from '@/components/ui/command';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { CornerDownLeft, Lightbulb, Square } from 'lucide-react';
import * as A from '@/store/actions';
import { useApp } from '@/store/app-store';
import type { SessionState } from '@/store/types';
import { DEFAULT_MODELS, EFFORTS, fmtTokens, PERMISSION_MODES, truncate } from '@/lib/format';
import { cn } from '@/lib/utils';
import { drafts } from './context';

interface Opt { id: string; label: string }

function BarSelect({ value, options, onChange, title, className }: { value: string; options: Opt[]; onChange: (v: string) => void; title: string; className?: string }) {
  const opts = value && !options.some((o) => o.id === value) ? [...options, { id: value, label: value }] : options;
  return (
    <Select value={value || undefined} onValueChange={(v) => { if (v !== value) onChange(v); }}>
      <SelectTrigger
        size="sm"
        title={title}
        className={cn('h-7 gap-1 border-border bg-surface-2 px-2 py-0 text-xs shadow-none data-[size=sm]:h-7 dark:bg-surface-2 dark:hover:bg-surface-hover', className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" side="top" align="start" className="min-w-[10rem]">
        {opts.map((o) => <SelectItem key={o.id} value={o.id} className="text-xs">{o.label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function ContextMini({ s }: { s: SessionState }) {
  const live = s.contextLive;
  const pct = live?.used != null && live.window ? (live.used / live.window) * 100 : null;
  if (pct == null || !live) return null;
  const color = pct > 85 ? 'var(--err)' : pct > 65 ? 'var(--warn)' : 'var(--info)';
  return (
    <span className="flex items-center gap-1.5 text-[11.5px] whitespace-nowrap text-muted-foreground" title={`Uso da janela de contexto${live.approximate ? ' (aproximado)' : ''}`}>
      contexto {fmtTokens(live.used)} / {fmtTokens(live.window)}
      <span className="h-[5px] w-[70px] overflow-hidden rounded-[3px] bg-surface-3">
        <i className="block h-full" style={{ width: `${Math.min(100, pct)}%`, background: color }} />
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
    if (!menuOpen || e.nativeEvent.isComposing) return;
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
      <ComposerPrimitive.Root
        className="relative mx-auto max-w-[872px] rounded-xl border border-border-strong bg-surface-1 px-2.5 py-2 transition-colors focus-within:border-ring"
      >
        {menuOpen && (
          <div ref={listRef} className="absolute inset-x-0 bottom-full z-10 mb-1.5 overflow-hidden rounded-lg border border-border-strong bg-popover shadow-[0_8px_24px_#0008]">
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
        <ComposerPrimitive.Input
          ref={inputRef}
          autoFocus
          minRows={2}
          maxRows={13}
          submitMode="enter"
          cancelOnEscape={false}
          onKeyDown={onKeyDown}
          onChange={(e) => { const v = e.target.value; if (v) drafts.set(id, v); else drafts.delete(id); if (dismissed && v !== dismissed) setDismissed(null); }}
          placeholder="Escreva uma mensagem… (Enter envia, Shift+Enter quebra linha, / para comandos)"
          className="block max-h-[280px] min-h-[44px] w-full resize-none border-none bg-transparent px-1 py-1 leading-[1.5] text-foreground outline-none placeholder:text-muted-foreground"
        />
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <BarSelect
            value={s.meta.model}
            title="Modelo"
            options={models.map((m) => ({ id: m.id, label: m.label || m.id }))}
            onChange={(v) => { void A.updateSession({ model: v }); }}
          />
          <BarSelect
            value={s.meta.effort}
            title="Esforço de raciocínio"
            options={efforts.map((e) => ({ id: e, label: e === 'default' ? 'esforço: padrão' : `esforço: ${e}` }))}
            onChange={(v) => { void A.updateSession({ effort: v }); }}
          />
          <BarSelect
            value={s.meta.permissionMode}
            title="Modo de permissão"
            options={PERMISSION_MODES}
            onChange={(v) => { void A.updateSession({ permissionMode: v as SessionState['meta']['permissionMode'] }); }}
          />
          <span className="flex-1" />
          <ContextMini s={s} />
          {running ? (
            <ComposerPrimitive.Cancel asChild>
              <Button size="xs" variant="destructive" title="Interromper o turno (Esc)">
                <Square className="fill-current" /> Parar
              </Button>
            </ComposerPrimitive.Cancel>
          ) : (
            <ComposerPrimitive.Send asChild>
              <Button size="xs" title="Enviar (Enter)">
                Enviar <CornerDownLeft />
              </Button>
            </ComposerPrimitive.Send>
          )}
        </div>
      </ComposerPrimitive.Root>
    </div>
  );
}
