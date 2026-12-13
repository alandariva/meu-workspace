// Keyboard shortcuts: the commands the app binds, their default chords, and the pure logic to read
// a chord from a key event, normalize, validate, display and resolve the user's overrides (saved
// in settings.keybindings). No React and no app imports: test/keybindings.test.mjs loads it in Node.
//
// A chord is a string like "Ctrl+Shift+F": modifiers in the order Ctrl, Alt, Shift, then one key.
// "Ctrl" also matches ⌘ on macOS. Letters are upper case; named keys use the KeyboardEvent.key
// names (Enter, Escape, ArrowUp, F5…), with "Space" and "Plus" for the keys that would clash
// with the syntax.

export type Scope = 'global' | 'composer' | 'editor' | 'terminal';
export type CategoryId = 'general' | 'search' | 'layout' | 'conversation' | 'editor' | 'terminal';

export interface CommandDef {
  id: string;
  label: string;
  category: CategoryId;
  /** Where the shortcut works: the whole window, the message box, the file editor or a terminal. */
  scope: Scope;
  defaults: readonly string[];
  description?: string;
  /** A global shortcut that also works while a terminal has focus (the rest go to the shell). */
  inTerminal?: boolean;
}

export const CATEGORIES: readonly { id: CategoryId; label: string }[] = [
  { id: 'general', label: 'Geral' },
  { id: 'search', label: 'Busca' },
  { id: 'layout', label: 'Painéis e abas' },
  { id: 'conversation', label: 'Conversa' },
  { id: 'editor', label: 'Editor de arquivos' },
  { id: 'terminal', label: 'Terminal' },
];

export const SCOPE_LABELS: Record<Scope, string> = {
  global: 'Em todo o app',
  composer: 'Na caixa de mensagem',
  editor: 'No editor de arquivos e de notas',
  terminal: 'No terminal',
};

export const COMMANDS: readonly CommandDef[] = [
  { id: 'palette.toggle', label: 'Abrir a paleta de comandos', category: 'general', scope: 'global', defaults: ['Ctrl+K'], inTerminal: true },
  { id: 'settings.open', label: 'Abrir as configurações', category: 'general', scope: 'global', defaults: ['Ctrl+,'] },
  { id: 'session.new', label: 'Nova sessão', category: 'general', scope: 'global', defaults: ['Ctrl+N'] },

  { id: 'search.all', label: 'Buscar em todas as conversas', category: 'search', scope: 'global', defaults: ['Ctrl+Shift+F'], inTerminal: true },
  { id: 'search.here', label: 'Buscar nesta conversa ou projeto', category: 'search', scope: 'global', defaults: ['Ctrl+F'],
    description: 'Só na aba do chat: com um arquivo aberto, a tecla fica com a busca do editor.' },

  { id: 'layout.sidebar', label: 'Mostrar ou esconder a barra lateral', category: 'layout', scope: 'global', defaults: ['Ctrl+B'] },
  { id: 'layout.inspector', label: 'Mostrar ou esconder o painel direito', category: 'layout', scope: 'global', defaults: ['Ctrl+I'] },
  { id: 'drawer.toggle', label: 'Abrir ou fechar a gaveta inferior', category: 'layout', scope: 'global', defaults: ['Ctrl+J'], inTerminal: true },
  { id: 'drawer.terminal', label: 'Abrir ou fechar o terminal', category: 'layout', scope: 'global', defaults: ['Ctrl+`', "Ctrl+'"], inTerminal: true },
  { id: 'tab.close', label: 'Fechar a aba atual', category: 'layout', scope: 'global', defaults: ['Ctrl+W'],
    description: 'Arquivo, diff ou base de conhecimento. A aba do chat não fecha.' },

  { id: 'composer.send', label: 'Enviar mensagem', category: 'conversation', scope: 'composer', defaults: ['Enter'],
    description: 'Com o agente trabalhando, a mensagem entra na fila.' },
  { id: 'composer.steer', label: 'Enviar agora, no turno em andamento', category: 'conversation', scope: 'composer', defaults: ['Ctrl+Enter'],
    description: 'O agente recebe a mensagem sem que o turno seja cancelado.' },
  { id: 'turn.interrupt', label: 'Interromper o turno do agente', category: 'conversation', scope: 'global', defaults: ['Escape'],
    description: 'Na aba do chat, com nenhuma janela aberta por cima.' },

  { id: 'editor.save', label: 'Salvar', category: 'editor', scope: 'editor', defaults: ['Ctrl+S'] },
  { id: 'editor.preview', label: 'Alternar entre código e visualização', category: 'editor', scope: 'editor', defaults: ['Ctrl+Shift+V'],
    description: 'Em arquivos Markdown (.md).' },

  { id: 'terminal.copy', label: 'Copiar a seleção', category: 'terminal', scope: 'terminal', defaults: ['Ctrl+Shift+C'],
    description: 'Ctrl+C também copia quando há texto selecionado; sem seleção, ele vai para o shell.' },
];

export const COMMAND_BY_ID: ReadonlyMap<string, CommandDef> = new Map(COMMANDS.map((c) => [c.id, c]));

/** The user's changes: command id → its chords (an empty list turns the command's shortcut off). */
export type Overrides = Record<string, string[]>;
export type Bindings = Record<string, readonly string[]>;

// ---------------------------------------------------------------------------- keys

const MODIFIERS = ['Ctrl', 'Alt', 'Shift'] as const;
type Modifier = (typeof MODIFIERS)[number];

const MODIFIER_ALIASES: Record<string, Modifier> = {
  ctrl: 'Ctrl', control: 'Ctrl', cmd: 'Ctrl', command: 'Ctrl', meta: 'Ctrl', mod: 'Ctrl', cmdorctrl: 'Ctrl',
  alt: 'Alt', option: 'Alt', opt: 'Alt',
  shift: 'Shift',
};

const NAMED_KEYS = [
  'Enter', 'Escape', 'Tab', 'Space', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Plus', 'ContextMenu', 'Pause', 'PrintScreen',
  ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
];
const KEY_ALIASES: Record<string, string> = {
  ...Object.fromEntries(NAMED_KEYS.map((k) => [k.toLowerCase(), k])),
  esc: 'Escape', return: 'Enter', del: 'Delete', ins: 'Insert', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  spacebar: 'Space', ' ': 'Space', '+': 'Plus', pgup: 'PageUp', pgdn: 'PageDown', apps: 'ContextMenu',
};

/** Keys whose KeyboardEvent.key is useless (a dead key, a key pressed with AltGr): read from e.code. */
const CODE_SYMBOLS: Record<string, string> = {
  Backquote: '`', Quote: "'", Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  IntlBackslash: '\\', Semicolon: ';', Comma: ',', Period: '.', Slash: '/', IntlRo: '/', Space: 'Space',
};

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'OS', 'Super', 'Hyper', 'Fn', 'FnLock', 'CapsLock', 'NumLock', 'ScrollLock']);

/** The part of a KeyboardEvent this module reads (a DOM event, a React one or a test double). */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** The key of a chord (no modifiers) as this event names it, or null for a lone modifier. */
export function keyOf(e: KeyLike): string | null {
  const { key, code = '' } = e;
  if (!key || MODIFIER_KEYS.has(key)) return null;
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase();
  // Letters and digits by position when the layout or a modifier changed what they type
  // (Cyrillic, AltGr, Shift+1 = "!"), so Ctrl+Shift+1 stays "Ctrl+Shift+1".
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(code);
  if (digit) return digit[1];
  if (key === 'Dead' || key === 'Unidentified' || key === 'Process') return CODE_SYMBOLS[code] ?? null;
  const named = KEY_ALIASES[key.toLowerCase()];
  if (named) return named;
  return key.length === 1 ? key : null;
}

function compose(mods: Iterable<Modifier>, key: string): string {
  const set = new Set(mods);
  return [...MODIFIERS.filter((m) => set.has(m)), key].join('+');
}

/** The chord of a key event ("Ctrl+Shift+F"), or null while only modifiers are down. */
export function chordFromEvent(e: KeyLike): string | null {
  const key = keyOf(e);
  if (!key) return null;
  const mods: Modifier[] = [];
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  return compose(mods, key);
}

/** The canonical form of a chord written by hand ("shift+ctrl+f" → "Ctrl+Shift+F"); null if invalid. */
export function normalizeChord(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  if (!text) return null;
  // A trailing "+" is the plus key itself: "Ctrl++" → Ctrl + Plus.
  const tokens = text.endsWith('++') ? [...text.slice(0, -2).split('+'), 'Plus'] : text === '+' ? ['Plus'] : text.split('+');
  const mods = new Set<Modifier>();
  let key: string | null = null;
  for (const raw of tokens) {
    const t = raw.trim();
    if (!t) return null;
    const mod = MODIFIER_ALIASES[t.toLowerCase()];
    if (mod) { if (mods.has(mod)) return null; mods.add(mod); continue; }
    if (key) return null; // two keys
    key = /^[a-z0-9]$/i.test(t) ? t.toUpperCase() : KEY_ALIASES[t.toLowerCase()] ?? (t.length === 1 ? t : null);
    if (!key) return null;
  }
  return key ? compose(mods, key) : null;
}

export function parseChord(chord: string): { mods: Set<Modifier>; key: string } {
  const parts = chord === 'Plus' ? ['Plus'] : chord.split('+');
  const key = parts.pop() || '';
  return { mods: new Set(parts as Modifier[]), key };
}

// ---------------------------------------------------------------------------- display

const KEY_LABELS: Record<string, string> = {
  Escape: 'Esc', Space: 'Espaço', Plus: '+', Delete: 'Del', Insert: 'Ins', PageUp: 'PgUp', PageDown: 'PgDn',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', ContextMenu: 'Menu',
};
const MAC_MODIFIERS: Record<Modifier, string> = { Ctrl: '⌘', Alt: '⌥', Shift: '⇧' };

/** The keys of a chord as shown to the user, one per key cap: ["Ctrl", "Shift", "F"]. */
export function chordKeys(chord: string, mac = false): string[] {
  const { mods, key } = parseChord(chord);
  const shownMods = MODIFIERS.filter((m) => mods.has(m)).map((m) => (mac ? MAC_MODIFIERS[m] : m));
  return [...shownMods, KEY_LABELS[key] ?? key];
}

/** One line for titles and tooltips: "Ctrl+Shift+F" (or "⌘⇧F" on macOS). */
export function chordLabel(chord: string, mac = false): string {
  return chordKeys(chord, mac).join(mac ? '' : '+');
}

// ---------------------------------------------------------------------------- bindings

function cleanList(list: unknown): string[] | null {
  if (!Array.isArray(list)) return null;
  const out: string[] = [];
  for (const c of list) {
    const n = normalizeChord(c);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** Each command's chords: the user's override where there is a valid one, the default otherwise. */
export function resolveBindings(overrides: unknown): Bindings {
  const src = overrides && typeof overrides === 'object' ? (overrides as Record<string, unknown>) : {};
  const out: Record<string, readonly string[]> = {};
  for (const c of COMMANDS) out[c.id] = (Object.prototype.hasOwnProperty.call(src, c.id) && cleanList(src[c.id])) || c.defaults;
  return out;
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export function isDefault(id: string, chords: readonly string[]): boolean {
  const def = COMMAND_BY_ID.get(id);
  return !!def && sameList(def.defaults, chords);
}

/** The overrides to save for these bindings: only what differs from the defaults, unknown ids dropped. */
export function toOverrides(bindings: Bindings): Overrides {
  const out: Overrides = {};
  for (const c of COMMANDS) {
    const list = bindings[c.id];
    if (list && !sameList(list, c.defaults)) out[c.id] = [...list];
  }
  return out;
}

/** Whether a shortcut of one scope can fire where the other's does (global ones fire everywhere). */
export function scopesOverlap(a: Scope, b: Scope): boolean {
  return a === b || a === 'global' || b === 'global';
}

/** The other commands this chord would also trigger if `id` used it. */
export function conflictsWith(bindings: Bindings, id: string, chord: string): CommandDef[] {
  const def = COMMAND_BY_ID.get(id);
  if (!def) return [];
  return COMMANDS.filter((c) => c.id !== id && scopesOverlap(c.scope, def.scope) && (bindings[c.id] || []).includes(chord));
}

/** Every chord bound to more than one command whose scopes overlap. */
export function findConflicts(bindings: Bindings): { chord: string; ids: string[] }[] {
  const out: { chord: string; ids: string[] }[] = [];
  const seen = new Set<string>();
  for (const c of COMMANDS) {
    for (const chord of bindings[c.id] || []) {
      const key = `${c.id} ${chord}`;
      if (seen.has(key)) continue;
      const others = conflictsWith(bindings, c.id, chord);
      if (!others.length) continue;
      const ids = [c.id, ...others.map((o) => o.id)];
      for (const i of ids) seen.add(`${i} ${chord}`);
      out.push({ chord, ids });
    }
  }
  return out;
}

/** Chords the system or every text field already uses: binding them would break copying, undo… */
const RESERVED: Record<string, string> = {
  'Ctrl+C': 'copiar', 'Ctrl+V': 'colar', 'Ctrl+X': 'recortar', 'Ctrl+A': 'selecionar tudo', 'Ctrl+Z': 'desfazer',
  'Ctrl+Y': 'refazer', 'Ctrl+Shift+Z': 'refazer', 'Alt+F4': 'fechar a janela', 'Ctrl+Shift+I': 'ferramentas do desenvolvedor',
};

const isFunctionKey = (key: string) => /^F\d{1,2}$/.test(key);
/** Keys that never type a character: safe without a modifier where text is being typed. */
const NON_TYPING = new Set(['Escape', 'Enter', 'Tab', 'Insert', 'Pause', 'ContextMenu', 'PrintScreen']);

/** Why this chord can't be used for that command, or null when it can. */
export function validateChord(id: string, chord: string): string | null {
  const def = COMMAND_BY_ID.get(id);
  if (!def) return 'Comando desconhecido.';
  const normal = normalizeChord(chord);
  if (!normal) return 'Combinação inválida.';
  const reserved = RESERVED[normal];
  if (reserved && def.scope !== 'terminal') return `${chordLabel(normal)} é usado para ${reserved} em todo o app.`;
  if (def.scope === 'terminal' && (normal === 'Ctrl+V' || normal === 'Ctrl+C')) return `${chordLabel(normal)} já tem uma função fixa no terminal.`;
  const { mods, key } = parseChord(normal);
  const strong = mods.has('Ctrl') || mods.has('Alt');
  if (strong || isFunctionKey(key)) return null;
  if (def.scope === 'composer') {
    return key === 'Enter' ? null : 'Na caixa de mensagem, use Enter (com ou sem modificadores), Ctrl ou Alt: as outras teclas escrevem texto.';
  }
  if (def.scope === 'global' && NON_TYPING.has(key) && !mods.has('Shift')) {
    return key === 'Escape' ? null : `Sozinha, a tecla ${chordLabel(normal)} atrapalharia quem está digitando. Combine com Ctrl ou Alt.`;
  }
  return 'Combine com Ctrl ou Alt (ou use uma tecla F1–F24): sozinha, a tecla atrapalharia quem está digitando.';
}
