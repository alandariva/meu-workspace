// xterm.js instances for the integrated terminal, bridged to node-pty in the main process
// (window.api.term*). Instances are module-level: they outlive the drawer being closed or switched
// to another tab — each one renders into its own persistent <div> that the visible host adopts.
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { toast } from 'sonner';
import { cssColor } from '@/theme/color';
import { getTheme, subscribeTheme } from '@/theme/theme';
import { currentTerminalContext, forgetTerminal, patchTerm, useTerms, type TermMeta } from './term-store';
import { isTerminalPassthrough, matches } from '@/features/shortcuts/keymap';
import { terminalLinkProvider } from './terminal-links';

interface Inst {
  key: string;
  id: string | null;
  term: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
  opened: boolean;
  started: boolean;
  disposed: boolean;
  cwd: string;
  queue: string[];       // input typed before the pty exists
}

const insts = new Map<string, Inst>();
const byPty = new Map<string, Inst>();
const orphanData = new Map<string, string[]>(); // output that raced ahead of termCreate's reply
let seq = 0;
const isWin = /windows/i.test(navigator.userAgent);
// Windows build number (10.0.<build>): xterm tunes its ConPTY handling (reflow, wrapping) by it.
let winBuild: number | undefined;
if (isWin) window.api.appInfo().then((i) => { const b = Number(String(i.osRelease || '').split('.')[2]); if (b > 0) winBuild = b; }).catch(() => {});

// Colors come from the theme tokens (theme/tokens.css); xterm needs them as literals.
function theme(): ITheme {
  const c = cssColor;
  return {
    background: c('--background'),
    foreground: c('--foreground'),
    cursor: c('--info'),
    cursorAccent: c('--background'),
    selectionBackground: `${c('--selection-base')}66`,
    selectionInactiveBackground: `${c('--selection-base')}33`,
    scrollbarSliderBackground: `${c('--scrollbar')}aa`,
    scrollbarSliderHoverBackground: `${c('--scrollbar-hover')}cc`,
    scrollbarSliderActiveBackground: c('--scrollbar-hover'),
    black: c('--term-black'),
    red: c('--err'),
    green: c('--ok'),
    yellow: c('--warn'),
    blue: c('--info'),
    magenta: c('--think'),
    cyan: c('--tool'),
    white: c('--term-white'),
    brightBlack: c('--term-bright-black'),
    brightRed: c('--term-bright-red'),
    brightGreen: c('--term-bright-green'),
    brightYellow: c('--term-bright-yellow'),
    brightBlue: c('--term-bright-blue'),
    brightMagenta: c('--term-bright-magenta'),
    brightCyan: c('--term-bright-cyan'),
    brightWhite: c('--term-bright-white'),
  };
}

/** Programs pick 256 / true colors assuming a dark screen: on the light one xterm adjusts
 *  whatever would be unreadable. */
const contrastRatio = () => (getTheme() === 'light' ? 4.5 : 1);

const offTheme = subscribeTheme(() => {
  for (const i of insts.values()) {
    i.term.options.theme = theme();
    i.term.options.minimumContrastRatio = contrastRatio();
  }
});

// ------------------------------------------------------------------ IPC
const offData = window.api.onTermData(({ id, data }) => {
  const i = byPty.get(id);
  if (i) { i.term.write(data); return; }
  const buf = orphanData.get(id) || [];
  if (buf.length < 200) buf.push(data);
  orphanData.set(id, buf);
});

const offExit = window.api.onTermExit(({ id, exitCode, signal }) => {
  orphanData.delete(id);
  const i = byPty.get(id);
  if (!i) return;
  byPty.delete(id);
  i.id = null;
  patchTerm(i.key, { id: null, status: 'exited', exitCode: exitCode ?? null });
  if (i.disposed) return;
  const code = exitCode == null ? '' : ` com código ${exitCode}${signal ? ` (sinal ${signal})` : ''}`;
  i.term.write(`\r\n\x1b[90m[processo encerrado${code} — Enter reinicia]\x1b[0m\r\n`);
});

const killAll = () => { for (const i of insts.values()) if (i.id) window.api.termKill(i.id).catch(() => {}); };
window.addEventListener('beforeunload', killAll);

if (import.meta.hot) {
  import.meta.hot.dispose(() => { offData(); offExit(); offTheme(); window.removeEventListener('beforeunload', killAll); });
}

// ------------------------------------------------------------------ keyboard / clipboard
// App shortcuts that keep working while a terminal has focus are the commands marked inTerminal in
// lib/keybindings.ts (palette, drawer, terminal, search everywhere); everything else goes to the
// shell, including Escape and Ctrl+B/N/W/I which the app would otherwise take.
const isAppShortcut = isTerminalPassthrough;

async function copySelection(term: Terminal) {
  const text = term.getSelection();
  if (!text) return;
  try { await navigator.clipboard.writeText(text); } catch { /* ignore */ }
}
async function pasteInto(term: Terminal) {
  try { const text = await navigator.clipboard.readText(); if (text) term.paste(text); } catch { /* ignore */ }
}

function openTerminalLink(event: MouseEvent, url: string) {
  if (event.button !== 0 || !/^(https?|file):\/\//i.test(url)) return;
  void window.api.termOpenLink(url).catch((error) => toast.error(error.message));
}

// ------------------------------------------------------------------ lifecycle
export function newTerminal({ cwd, projectId } = currentTerminalContext()): string {
  const key = `t${++seq}`;
  const term = new Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'monospace',
    fontSize: 13,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 8000,
    theme: theme(),
    minimumContrastRatio: contrastRatio(),
    drawBoldTextInBrightColors: true,
    macOptionIsMeta: true,
    linkHandler: { activate: openTerminalLink, allowNonHttpProtocols: true },
    ...(isWin ? { windowsPty: { backend: 'conpty' as const, ...(winBuild ? { buildNumber: winBuild } : {}) } } : {}),
  });
  term.registerLinkProvider(terminalLinkProvider(term, openTerminalLink));
  const fit = new FitAddon();
  term.loadAddon(fit);
  const el = document.createElement('div');
  el.style.cssText = 'position:absolute;top:4px;left:8px;right:0;bottom:0;';
  const inst: Inst = { key, id: null, term, fit, el, opened: false, started: false, disposed: false, cwd, queue: [] };
  insts.set(key, inst);

  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    if (matches('terminal.copy', e)) { e.preventDefault(); copySelection(term); return false; }
    if (mod && !e.shiftKey && k === 'c' && term.hasSelection()) { e.preventDefault(); copySelection(term).then(() => term.clearSelection()); return false; }
    if (mod && k === 'v') return false; // the browser's paste event reaches xterm's textarea
    if (isAppShortcut(e)) return false;
    return true;
  });
  // Keep terminal keystrokes away from the app's global shortcuts (Escape interrupts the agent!).
  el.addEventListener('keydown', (e) => { if (!isAppShortcut(e)) e.stopPropagation(); });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (term.hasSelection()) copySelection(term).then(() => term.clearSelection());
    else pasteInto(term);
  });

  term.onData((data) => {
    if (inst.id) { window.api.termWrite(inst.id, data).catch(() => {}); return; }
    const meta = useTerms.getState().list.find((t) => t.key === key);
    if (meta?.status === 'starting') inst.queue.push(data);
    else if ((meta?.status === 'exited' || meta?.status === 'error') && data === '\r') restartTerminal(key);
  });
  term.onResize(({ cols, rows }) => { if (inst.id) window.api.termResize(inst.id, cols, rows).catch(() => {}); });

  const meta: TermMeta = { key, n: seq, id: null, shell: '', cwd, projectId, status: 'starting' };
  useTerms.setState((s) => ({
    list: [...s.list, meta],
    activeByProject: new Map(s.activeByProject).set(projectId, key),
  }));
  return key;
}

function visible(el: HTMLElement) {
  return el.isConnected && el.offsetWidth > 0 && el.offsetHeight > 0;
}

export function fitTerminal(key: string) {
  const i = insts.get(key);
  if (!i || !i.opened || !visible(i.el)) return;
  try { i.fit.fit(); } catch { /* not measurable yet */ }
}

/** Called by the visible host: adopt the terminal's element, open xterm once, start the pty once. */
export function attachTerminal(key: string, host: HTMLElement) {
  const i = insts.get(key);
  if (!i || i.disposed) return;
  if (i.el.parentElement !== host) host.appendChild(i.el);
  if (!i.opened && visible(i.el)) { i.term.open(i.el); i.opened = true; }
  if (!i.opened) return;
  fitTerminal(key);
  i.term.refresh(0, i.term.rows - 1);
  if (!i.started) startPty(i);
}

export function focusTerminal(key: string) {
  const i = insts.get(key);
  if (i?.opened) i.term.focus();
}

async function startPty(i: Inst) {
  i.started = true;
  patchTerm(i.key, { status: 'starting', error: undefined, exitCode: undefined });
  try {
    const r = await window.api.termCreate({ cwd: i.cwd, cols: i.term.cols, rows: i.term.rows });
    if (i.disposed) { window.api.termKill(r.id).catch(() => {}); return; }
    i.id = r.id;
    byPty.set(r.id, i);
    const early = orphanData.get(r.id);
    if (early) { orphanData.delete(r.id); for (const d of early) i.term.write(d); }
    const cwd = r.cwd || i.cwd;
    i.cwd = cwd;
    patchTerm(i.key, { id: r.id, status: 'running', shell: r.shell, pid: r.pid, cwd });
    if (i.queue.length) { const q = i.queue.join(''); i.queue = []; window.api.termWrite(r.id, q).catch(() => {}); }
    // the panel may have been resized while the shell was starting
    if (i.opened) window.api.termResize(r.id, i.term.cols, i.term.rows).catch(() => {});
  } catch (e: any) {
    i.started = false;
    patchTerm(i.key, { status: 'error', error: e.message });
    if (!i.disposed) i.term.write(`\x1b[31m${e.message}\x1b[0m\r\n\x1b[90m[Enter tenta de novo]\x1b[0m\r\n`);
  }
}

export function restartTerminal(key: string) {
  const i = insts.get(key);
  if (!i || i.disposed || i.id) return;
  i.term.write('\r\n');
  startPty(i);
}

export function closeTerminal(key: string) {
  const i = insts.get(key);
  if (!i) return;
  i.disposed = true;
  insts.delete(key);
  if (i.id) { byPty.delete(i.id); window.api.termKill(i.id).catch((e) => toast.error(e.message)); }
  i.term.dispose();
  i.el.remove();
  forgetTerminal(key);
}

export function clearTerminal(key: string) {
  insts.get(key)?.term.clear();
}
