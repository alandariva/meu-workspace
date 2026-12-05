// Configurações → Atalhos de teclado: every command of lib/keybindings.ts with its chords. Click a
// chord to record another one, "+" to add one more, × to remove it, ↺ to go back to the default.
// A recorded chord is validated (no plain letters where text is typed, no Ctrl+C…) and checked
// against the other commands: a clash asks before taking the chord away from the other command.
import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CircleAlert, Plus, RotateCcw, TriangleAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Kbd, KbdGroup } from '@/components/ui/kbd';
import { cn } from '@/lib/utils';
import {
  CATEGORIES, COMMANDS, COMMAND_BY_ID, SCOPE_LABELS, chordFromEvent, chordLabel, conflictsWith, findConflicts, isDefault, resolveBindings,
  validateChord, type Bindings, type CommandDef,
} from '@/lib/keybindings';
import { useBindings } from '@/store/app-store';
import * as A from '@/store/actions';
import { ChordKeys } from '@/features/shortcuts/ShortcutKeys';
import { IS_MAC, suspendShortcuts } from '@/features/shortcuts/keymap';
import { SettingGroup, SettingsFilter, useRowVisible } from './settings-ui';

/** Which chord of which command is being recorded: one of its chords (index) or a new one. */
type Slot = { id: string; index: number | 'new' };
type Notice =
  | { kind: 'error'; id: string; text: string }
  | { kind: 'conflict'; slot: Slot; chord: string; others: CommandDef[] };

const rowId = (id: string) => `shortcut:${id}`;

function save(bindings: Bindings, patch: Record<string, readonly string[]>) {
  A.setKeybindings({ ...bindings, ...patch });
}

/** The chord list with `chord` put in the slot (replacing or appended), without repeats. */
function placeChord(list: readonly string[], index: Slot['index'], chord: string): string[] {
  const next = [...list];
  if (index === 'new') next.push(chord); else next[index] = chord;
  return next.filter((c, i) => next.indexOf(c) === i);
}

function heldModifiers(e: KeyboardEvent): string[] {
  const out: string[] = [];
  if (e.ctrlKey || e.metaKey) out.push(IS_MAC ? '⌘' : 'Ctrl');
  if (e.altKey) out.push(IS_MAC ? '⌥' : 'Alt');
  if (e.shiftKey) out.push(IS_MAC ? '⇧' : 'Shift');
  return out;
}

/**
 * Listens to the keyboard while it is shown: the first full chord goes to onChord, a lone Esc or a
 * click elsewhere cancels. Every other shortcut of the app is off meanwhile, and the keys never
 * reach the page (capture phase), so recording Ctrl+W doesn't close a tab.
 */
function Recorder({ onChord, onCancel }: { onChord: (chord: string) => void; onCancel: () => void }) {
  const [held, setHeld] = useState<string[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onChord, onCancel });
  handlers.current = { onChord, onCancel };

  useEffect(() => {
    const release = suspendShortcuts();
    ref.current?.focus();
    ref.current?.scrollIntoView({ block: 'nearest' });
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.type === 'keyup') { setHeld(heldModifiers(e)); return; }
      if (e.repeat) return;
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) { handlers.current.onCancel(); return; }
      const chord = chordFromEvent(e);
      if (chord) handlers.current.onChord(chord);
      else setHeld(heldModifiers(e));
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKey, true);
      release();
    };
  }, []);

  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="status"
      aria-live="polite"
      aria-label="Gravando atalho: pressione a combinação de teclas, ou Esc para cancelar"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) handlers.current.onCancel(); }}
      className="inline-flex h-7 min-w-[168px] items-center gap-1.5 rounded-md border border-primary bg-primary/10 pr-1 pl-2 text-xs text-foreground ring-[3px] ring-primary/25 outline-none"
    >
      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" aria-hidden />
      {held.length ? (
        <KbdGroup>{held.map((k) => <Kbd key={k} className="bg-surface-3 text-foreground">{k}</Kbd>)}<span className="text-muted-foreground">+ …</span></KbdGroup>
      ) : (
        <span className="text-muted-foreground">Pressione as teclas…</span>
      )}
      <button
        type="button"
        aria-label="Cancelar gravação"
        title="Cancelar (Esc)"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => handlers.current.onCancel()}
        className="ml-auto inline-flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-surface-3 hover:text-foreground"
      >
        <X className="size-3" />
      </button>
    </div>
  );
}

function ChordChip({ chord, label, onEdit, onRemove }: { chord: string; label: string; onEdit: () => void; onRemove: () => void }) {
  return (
    <span className="group/chord relative inline-flex">
      <button
        type="button"
        onClick={onEdit}
        title="Clique para gravar outra combinação"
        aria-label={`${label}: ${chordLabel(chord, IS_MAC)}. Clique para trocar.`}
        className="inline-flex h-7 items-center rounded-md border border-border bg-surface-2 px-1.5 transition-colors outline-none hover:border-border-strong hover:bg-surface-3 focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <ChordKeys chord={chord} keyClassName="bg-surface-3 text-foreground group-hover/chord:bg-background" />
      </button>
      <button
        type="button"
        onClick={onRemove}
        title="Remover esta combinação"
        aria-label={`Remover ${chordLabel(chord, IS_MAC)} de ${label}`}
        className="absolute -top-1.5 -right-1.5 hidden size-4 items-center justify-center rounded-full border border-border bg-popover text-muted-foreground shadow-sm group-focus-within/chord:inline-flex group-hover/chord:inline-flex hover:border-err hover:text-err"
      >
        <X className="size-2.5" />
      </button>
    </span>
  );
}

/** What went wrong with the chord just recorded, or the clash to settle; scrolled into view. */
function RowNotice({ notice, onResolve }: { notice: Notice; onResolve: (replace: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }, [notice]);
  if (notice.kind === 'error') {
    return (
      <p ref={ref} role="alert" className="mt-2 flex items-start gap-1.5 text-xs text-err">
        <CircleAlert className="mt-px size-3.5 shrink-0" /> {notice.text}
      </p>
    );
  }
  return (
    <div ref={ref} role="alert" className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-foreground">
      <TriangleAlert className="size-3.5 shrink-0 text-warn" />
      <span className="min-w-0 flex-1">
        <b className="font-semibold">{chordLabel(notice.chord, IS_MAC)}</b> já é o atalho de {notice.others.map((o) => `“${o.label}”`).join(' e ')}.
        Usar aqui tira a combinação de lá.
      </span>
      <span className="flex gap-1.5">
        <Button size="xs" onClick={() => onResolve(true)}>Usar aqui</Button>
        <Button size="xs" variant="outline" onClick={() => onResolve(false)}>Cancelar</Button>
      </span>
    </div>
  );
}

interface RowProps {
  def: CommandDef;
  chords: readonly string[];
  /** The slot of this command being recorded, if any. */
  recording: Slot['index'] | null;
  notice: Notice | null;
  onRecord: (index: Slot['index']) => void;
  onRecorded: (index: Slot['index'], chord: string) => void;
  onCancel: () => void;
  onRemove: (index: number) => void;
  onReset: () => void;
  onResolve: (replace: boolean) => void;
}

function ShortcutRow({ def, chords, recording, notice, onRecord, onRecorded, onCancel, onRemove, onReset, onResolve }: RowProps) {
  if (!useRowVisible(rowId(def.id))) return null;
  const modified = !isDefault(def.id, chords);
  const defaults = def.defaults.map((c) => chordLabel(c, IS_MAC)).join(' ou ') || 'nenhum';
  return (
    <div className="py-3" data-setting={rowId(def.id)}>
      <div className="flex items-center gap-6">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-foreground">
            {def.label}
            {def.scope !== 'global' && (
              <span className="rounded-sm bg-surface-3 px-1.5 py-px text-[10.5px] leading-4 text-muted-foreground">{SCOPE_LABELS[def.scope]}</span>
            )}
            {modified && <span className="rounded-sm bg-info/10 px-1.5 py-px text-[10.5px] leading-4 text-info">alterado</span>}
          </div>
          {def.description && <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{def.description}</div>}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
          {chords.map((c, i) => (recording === i
            ? <Recorder key={`rec-${i}`} onChord={(ch) => onRecorded(i, ch)} onCancel={onCancel} />
            : <ChordChip key={c} chord={c} label={def.label} onEdit={() => onRecord(i)} onRemove={() => onRemove(i)} />))}
          {recording === 'new' ? (
            <Recorder onChord={(ch) => onRecorded('new', ch)} onCancel={onCancel} />
          ) : chords.length === 0 ? (
            <Button variant="outline" size="xs" className="h-7 text-xs" onClick={() => onRecord('new')}>
              <Plus /> Definir atalho
            </Button>
          ) : (
            <Button variant="ghost" size="icon-xs" className="size-7" title="Adicionar outra combinação" aria-label={`Adicionar outra combinação para ${def.label}`} onClick={() => onRecord('new')}>
              <Plus />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            className={cn('size-7', !modified && 'invisible')}
            title={`Restaurar o padrão (${defaults})`}
            aria-label={`Restaurar o padrão de ${def.label}`}
            onClick={onReset}
            disabled={!modified}
          >
            <RotateCcw />
          </Button>
        </div>
      </div>
      {notice && <RowNotice notice={notice} onResolve={onResolve} />}
    </div>
  );
}

export function ShortcutsSection() {
  const bindings = useBindings();
  const filter = useContext(SettingsFilter);
  const [recording, setRecording] = useState<Slot | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const changed = COMMANDS.some((c) => !isDefault(c.id, bindings[c.id] || []));
  const conflicts = useMemo(() => findConflicts(bindings), [bindings]);

  const record = (slot: Slot) => { setNotice(null); setRecording(slot); };

  const recorded = (slot: Slot, chord: string) => {
    setRecording(null);
    const list = bindings[slot.id] || [];
    if (slot.index !== 'new' && list[slot.index] === chord) return; // the same chord again
    const invalid = validateChord(slot.id, chord);
    if (invalid) { setNotice({ kind: 'error', id: slot.id, text: invalid }); return; }
    if (list.includes(chord)) {
      setNotice({ kind: 'error', id: slot.id, text: `${chordLabel(chord, IS_MAC)} já é um atalho deste comando.` });
      return;
    }
    const others = conflictsWith(bindings, slot.id, chord);
    if (others.length) { setNotice({ kind: 'conflict', slot, chord, others }); return; }
    save(bindings, { [slot.id]: placeChord(list, slot.index, chord) });
  };

  const resolve = (replace: boolean) => {
    if (notice?.kind === 'conflict' && replace) {
      const { slot, chord, others } = notice;
      const patch: Record<string, readonly string[]> = { [slot.id]: placeChord(bindings[slot.id] || [], slot.index, chord) };
      for (const o of others) patch[o.id] = (bindings[o.id] || []).filter((c) => c !== chord);
      save(bindings, patch);
    }
    setNotice(null);
  };

  const resetAll = async () => {
    setNotice(null);
    const ok = await A.confirm('Restaurar todos os atalhos?', 'Todos os comandos voltam às combinações padrão. As mudanças que você fez nos atalhos serão perdidas.', 'Restaurar', false);
    if (ok) A.setKeybindings(resolveBindings(undefined));
  };

  const anyVisible = !filter || COMMANDS.some((c) => filter.has(rowId(c.id)));
  if (!anyVisible) return null;
  const noticeFor = (id: string) => (notice && (notice.kind === 'error' ? notice.id : notice.slot.id) === id ? notice : null);

  return (
    <>
      <div className="mb-5 flex items-center justify-between gap-4 rounded-lg border border-border bg-surface-1 px-3.5 py-2.5 text-xs text-muted-foreground">
        <span>
          Clique numa combinação para gravar outra; <Kbd>Esc</Kbd> cancela a gravação. Passe o mouse sobre ela para removê-la.
        </span>
        <Button variant="outline" size="xs" className="shrink-0" onClick={resetAll} disabled={!changed}>
          <RotateCcw /> Restaurar todos
        </Button>
      </div>
      {conflicts.length > 0 && (
        <div role="alert" className="mb-5 flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs text-foreground">
          <TriangleAlert className="mt-px size-3.5 shrink-0 text-warn" />
          <div>
            Combinações usadas por mais de um comando (só o primeiro da lista funciona):
            <ul className="mt-1 space-y-0.5">
              {conflicts.map((c) => (
                <li key={c.chord}>
                  <b className="font-semibold">{chordLabel(c.chord, IS_MAC)}</b>: {c.ids.map((id) => COMMAND_BY_ID.get(id)?.label).join(', ')}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {CATEGORIES.map((cat) => {
        const defs = COMMANDS.filter((c) => c.category === cat.id);
        return (
          <SettingGroup key={cat.id} title={cat.label} ids={defs.map((d) => rowId(d.id))}>
            {defs.map((def) => (
              <ShortcutRow
                key={def.id}
                def={def}
                chords={bindings[def.id] || []}
                recording={recording?.id === def.id ? recording.index : null}
                notice={noticeFor(def.id)}
                onRecord={(index) => record({ id: def.id, index })}
                onRecorded={(index, chord) => recorded({ id: def.id, index }, chord)}
                onCancel={() => setRecording(null)}
                onRemove={(index) => { setNotice(null); save(bindings, { [def.id]: (bindings[def.id] || []).filter((_, i) => i !== index) }); }}
                onReset={() => { setNotice(null); save(bindings, { [def.id]: def.defaults }); }}
                onResolve={resolve}
              />
            ))}
          </SettingGroup>
        );
      })}
    </>
  );
}
