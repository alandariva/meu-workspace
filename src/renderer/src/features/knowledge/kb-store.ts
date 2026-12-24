// Knowledge base page state: vault status, the note list (index rows, no bodies), what is open
// and a tick that bumps when the vault changes (agents, the editor or programs outside the app).
import { create } from 'zustand';
import { toast } from 'sonner';
import { api } from '@/store/api';
import { getApp, setApp } from '@/store/app-store';
import { folderKey } from '@/lib/projects.js';
import type { KbNote, KbStatus } from '@/store/types';

export type KbView = 'home' | 'note' | 'tasks' | 'activity';

/** `base`: the saved text the editing started from (what is on disk must still be it when saving). */
export interface NoteDraft { path: string; text: string; base: string }

interface KbState {
  status: KbStatus | null;
  notes: KbNote[];
  view: KbView;
  path: string | null;       // open note (view === 'note')
  editing: boolean;
  drafts: Record<string, NoteDraft>; // unsaved text by draftKey(): kept while other notes (or vaults) are open
  tick: number;              // vault changed
  changed: { paths: string[]; all?: boolean; author?: string } | null;
}

export const useKb = create<KbState>(() => ({ status: null, notes: [], view: 'home', path: null, editing: false, drafts: {}, tick: 0, changed: null }));
const set = useKb.setState;

let refreshing: Promise<void> | null = null;
export function refreshKb(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const status = await api.kbStatus();
      const notes = status.enabled && !status.error ? await api.kbList() : [];
      set({ status, notes });
    } catch (e: any) {
      set({ status: { enabled: true, dir: '', defaultDir: '', error: e.message, today: '' } });
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let installed = false;
/** Listens for vault changes once (refreshes the list, bumps the tick). */
export function installKbListener() {
  if (installed) return;
  installed = true;
  api.onKbChanged((c) => {
    set((s) => ({ tick: s.tick + 1, changed: c }));
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void refreshKb(); }, 250);
    if (c.author === 'ia' && c.paths.length) {
      // A discreet note that the AI recorded something (the activity view lists everything).
      const n = getApp().kbOpen ? null : c.paths[0];
      if (n) toast.message('Base de conhecimento atualizada pela IA', { description: n, duration: 2500 });
    }
  });
}

export function openKb(view?: KbView, path?: string | null) {
  setApp((st) => ({ kbOpen: true, activeTab: 'kb', tabs: st.tabs }));
  if (view) set((s) => ({ view, path: path === undefined ? s.path : path, editing: view === 'note' && path !== s.path ? false : s.editing }));
  void refreshKb();
}

export function openNote(path: string, editing = false) {
  openKb('note', path);
  set({ editing });
}

export async function openDiary(date?: string) {
  try {
    const rel = await api.kbDiary(date);
    await refreshKb();
    openNote(rel, true);
  } catch (e: any) { toast.error(e.message); }
}

export function setEditing(editing: boolean) { set({ editing }); }

/** A note is its path inside a vault: another vault can have a note at the same one. */
export const draftKey = (dir: string, path: string) => `${folderKey(dir)}|${path}`;

/** The note's text in the editor; `saved` is the text it was opened with. */
export function editNote(dir: string, path: string, text: string, saved: string) {
  const key = draftKey(dir, path);
  const base = useKb.getState().drafts[key]?.base ?? saved;
  if (text === base) dropDraft(dir, path);
  else set((s) => ({ drafts: { ...s.drafts, [key]: { path, text, base } } }));
}

export function dropDraft(dir: string, path: string) {
  set((s) => { const { [draftKey(dir, path)]: _gone, ...drafts } = s.drafts; return { drafts }; });
}

/** `text` was written to disk; what was typed meanwhile stays as a draft over it. */
export function draftSaved(dir: string, path: string, text: string) {
  const key = draftKey(dir, path);
  const d = useKb.getState().drafts[key];
  if (!d || d.text === text) dropDraft(dir, path);
  else set((s) => ({ drafts: { ...s.drafts, [key]: { path, text: d.text, base: text } } }));
}

// ------------------------------------------------------------------ helpers (same rules as src/main/kb)

export const fold = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

export function slugify(s: unknown, max = 80): string {
  const out = fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
  return out || 'nota';
}

/** "[[ana-souza|Ana]]" -> "ana-souza". */
export const unlink = (v: unknown) => String(v ?? '').trim().replace(/^\[\[|\]\]$/g, '').split('|')[0].split('#')[0].trim();

/** Splits "---\nfrontmatter\n---\nbody" (body lines keep their numbers, as in the main process). */
export function splitNote(text: string): { fm: string | null; body: string; bodyStart: number } {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text; // BOM (old Notepad)
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  if (!/^---\s*$/.test(lines[0] || '')) return { fm: null, body: lines.join('\n'), bodyStart: 0 };
  const end = lines.findIndex((l, i) => i > 0 && /^---\s*$/.test(l));
  if (end < 0) return { fm: null, body: lines.join('\n'), bodyStart: 0 };
  return { fm: lines.slice(1, end).join('\n'), body: lines.slice(end + 1).join('\n'), bodyStart: end + 1 };
}

export function noteBySlug(notes: KbNote[], ref: string): KbNote | null {
  const slug = slugify(unlink(ref).split('/').pop()!.replace(/\.md$/i, ''));
  return notes.filter((n) => n.slug === slug).sort((a, b) => a.path.length - b.path.length)[0] || null;
}

export const TYPE_META: Record<string, { label: string; plural: string }> = {
  diario: { label: 'Diário', plural: 'Diário' },
  projeto: { label: 'Projeto', plural: 'Projetos' },
  decisao: { label: 'Decisão', plural: 'Decisões' },
  procedimento: { label: 'Procedimento', plural: 'Procedimentos' },
  pessoa: { label: 'Pessoa', plural: 'Pessoas' },
  time: { label: 'Time', plural: 'Times' },
  nota: { label: 'Nota', plural: 'Notas' },
  referencia: { label: 'Referência', plural: 'Referências' },
};

export const isKbOpen = () => getApp().kbOpen;

// ------------------------------------------------------------------ AI upkeep

/** Prompt that asks a running session to record what is worth keeping (cheap: its context is cached). */
export const CAPTURE_PROMPT = [
  'Revise esta conversa e registre na base de conhecimento (ferramentas kb) só o que valerá no futuro e ainda não foi registrado:',
  'decisões e o porquê, armadilhas e soluções, procedimentos ("como fazer/pedir X"), pessoas e times (do que cuidam), tarefas combinadas.',
  'Seja breve, prefira acrescentar a notas existentes e não registre o que já está no código ou no git.',
  'No fim, responda em uma linha o que gravou (ou "nada novo").',
].join(' ');

function diaryPrompt(slug: string) {
  return [
    `Organize o diário de ${slug} da base de conhecimento: leia a nota "${slug}" com kb_read e registre, com as ferramentas kb, o que vale guardar:`,
    'tarefas (kb_task, com prazo quando houver), pessoas e times e do que cuidam, decisões de projeto, procedimentos ("como pedir X") e aprendizados.',
    'Para cada assunto, faça antes um kb_search com 1 a 3 palavras-chave (nomes, sistemas, servidores) e, se já houver nota sobre ele, acrescente nela (kb_append) em vez de criar outra. Tarefas vão para o projeto a que pertencem (kb_task nota=<projeto>); as que já estão no diário como "- [ ]" já aparecem na lista de tarefas, não as copie. Não invente nada que não esteja escrito.',
    `O diário é do usuário: nele, só acrescente (kb_append) uma lista curta de links [[...]] para o que você criou ou atualizou.`,
    'No fim, responda em até 5 linhas o que foi registrado.',
  ].join(' ');
}

/** Opens a short Claude (Haiku) session in the vault that turns a diary page into notes. */
export async function organizeDiary(doc: KbNote) {
  const dir = useKb.getState().status?.dir;
  const claude = getApp().providers?.claude;
  if (!dir) return;
  if (claude && !claude.installed) { toast.error('O Claude CLI não está instalado.'); return; }
  try {
    const { createSession, send } = await import('@/store/actions');
    await createSession({ provider: 'claude', cwd: dir, model: 'haiku', permissionMode: 'default', title: `Organizar diário ${doc.slug}`, addProject: false, remember: false });
    await send(diaryPrompt(doc.slug));
  } catch (e: any) { toast.error(e.message); }
}
