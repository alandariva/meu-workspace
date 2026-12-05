// The user's shortcuts at run time: whether a key event is a command's chord, and how to show a
// command's chord in titles and menus. The bindings come from the settings (store/app-store.ts).
import { useApp, currentBindings, useBindings } from '@/store/app-store';
import { COMMANDS, chordFromEvent, chordKeys, chordLabel, type KeyLike } from '@/lib/keybindings';

export const IS_MAC = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);

let suspended = 0;
/** Turns every shortcut off (while one is being recorded); call the returned function to undo. */
export function suspendShortcuts(): () => void {
  suspended++;
  let done = false;
  return () => { if (!done) { done = true; suspended--; } };
}
export const shortcutsSuspended = () => suspended > 0;

/** Whether this key event is one of the command's chords. */
export function matches(id: string, e: KeyLike): boolean {
  if (suspended) return false;
  const chord = chordFromEvent(e);
  return !!chord && (currentBindings()[id] || []).includes(chord);
}

/** A global shortcut that keeps working while a terminal has focus (the rest go to the shell). */
export function isTerminalPassthrough(e: KeyLike): boolean {
  return COMMANDS.some((c) => c.inTerminal && matches(c.id, e));
}

/** The command's first chord as text ("Ctrl+Shift+F"), or '' when it has none. */
export function shortcutLabel(id: string): string {
  const chord = currentBindings()[id]?.[0];
  return chord ? chordLabel(chord, IS_MAC) : '';
}

/** The command's first chord as key caps (["Ctrl", "K"]), re-rendering when the user changes it. */
export function useShortcutKeys(id: string): string[] {
  const chord = useBindings()[id]?.[0];
  return chord ? chordKeys(chord, IS_MAC) : [];
}

export function useShortcutLabel(id: string): string {
  useApp((st) => st.settings.keybindings);
  return shortcutLabel(id);
}

/** "Nova sessão (Ctrl+N)", or just the text when the command has no shortcut. */
export function withShortcut(text: string, id: string): string {
  const label = shortcutLabel(id);
  return label ? `${text} (${label})` : text;
}

export function useWithShortcut(text: string, id: string): string {
  useApp((st) => st.settings.keybindings);
  return withShortcut(text, id);
}
