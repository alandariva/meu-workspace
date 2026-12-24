// One note: properties, the rendered body (or the Markdown editor), who links here and, for a
// team, its members. AI-owned and user-owned notes are marked; the diary can be organized by AI.
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { toast } from 'sonner';
import { Bot, Eye, FolderOpen, Loader2, Pencil, Save, Sparkles, Trash2, User } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { FILE_MANAGER } from '@/lib/format';
import { api } from '@/store/api';
import * as A from '@/store/actions';
import type { KbNote } from '@/store/types';
import { withShortcut } from '@/features/shortcuts/keymap';
import { KbMarkdown } from './KbMarkdown';
import { draftKey, draftSaved, dropDraft, editNote, noteBySlug, openNote, organizeDiary, refreshKb, setEditing, splitNote, TYPE_META, unlink, useKb } from './kb-store';

const KbEditor = lazy(() => import('./KbEditor'));

type Loaded = Awaited<ReturnType<typeof api.kbRead>>;

function PropValue({ value, onOpen, notes }: { value: unknown; onOpen: (ref: string) => void; notes: KbNote[] }) {
  const list = Array.isArray(value) ? value : [value];
  return (
    <span className="flex flex-wrap gap-x-2 gap-y-0.5">
      {list.map((v, i) => {
        const s = String(v ?? '');
        if (/^\[\[.+\]\]$/.test(s.trim())) {
          return <button key={i} type="button" className="mw-wikilink" onClick={() => onOpen(s)}>{noteBySlug(notes, s)?.titulo || unlink(s)}</button>;
        }
        if (/^https?:\/\//.test(s)) return <a key={i} className="text-info hover:underline" href={s} onClick={(e) => { e.preventDefault(); void api.openExternal(s); }}>{s}</a>;
        return <span key={i}>{s}</span>;
      })}
    </span>
  );
}

const HIDDEN_PROPS = new Set(['tipo', 'resumo', 'dono', 'criado', 'atualizado']);

/** `dir`: the vault the note is in. */
export function NoteView({ dir, path }: { dir: string; path: string }) {
  const notes = useKb((s) => s.notes);
  const editing = useKb((s) => s.editing);
  const tick = useKb((s) => s.tick);
  const changed = useKb((s) => s.changed);
  const [loaded, setData] = useState<Loaded | null>(null);
  const data = loaded?.path === path ? loaded : null; // not the previous note's while this one loads
  const [error, setError] = useState<string | null>(null);
  const draft = useKb((s) => s.drafts[draftKey(dir, path)]); // editor text (undefined = not edited)
  const dirty = !!draft;

  const load = useCallback(async () => {
    try { setData(await api.kbRead(path, dir)); setError(null); } catch (e: any) { setError(e.message); }
  }, [dir, path]);
  useEffect(() => { setData(null); setError(null); void load(); }, [load]);
  // Changed on disk (an agent, another program): reload. Unsaved edits stay in the draft.
  useEffect(() => {
    if (!changed) return;
    if (changed.all || changed.paths.includes(path)) void load();
  }, [tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveNow = useCallback(async () => {
    const draft = useKb.getState().drafts[draftKey(dir, path)];
    if (!draft) return;
    try {
      const r = await api.kbSave(path, draft.text, draft.base, dir);
      if (r.status === 'conflito') {
        const ok = await A.confirm(r.apagada ? 'Gravar a nota de novo?' : 'Sobrescrever a nota?', r.apagada
          ? 'A nota foi apagada depois que você começou a editar. Salvar cria o arquivo de novo com o seu texto.'
          : 'A nota mudou no disco depois que você começou a editar (a IA ou outro programa gravou nela). Salvar agora substitui essas mudanças pelo seu texto.\n\nPara ver a nova versão antes, cancele e use "Abrir a pasta" para olhar o arquivo.', r.apagada ? 'Gravar' : 'Sobrescrever');
        if (!ok) return;
        await api.kbSave(path, draft.text, undefined, dir);
      }
      // The saved text first: without the draft, the editor shows what `data` holds.
      flushSync(() => setData((x) => (x?.path === path ? { ...x, text: draft.text } : x)));
      draftSaved(dir, path, draft.text);
      await load();
      toast.success('Nota salva');
    } catch (e: any) { toast.error(e.message); }
  }, [dir, path, load]);
  // One save at a time: asked again meanwhile, it then saves what was typed since.
  const saving = useRef<'no' | 'yes' | 'again'>('no');
  const save = useCallback(async () => {
    if (saving.current !== 'no') { saving.current = 'again'; return; }
    try {
      do { saving.current = 'yes'; await saveNow(); } while ((saving.current as string) === 'again');
    } finally { saving.current = 'no'; }
  }, [saveNow]);

  const onOpen = useCallback((p: string) => openNote(p), []);
  const openRef = useCallback((ref: string) => { const n = noteBySlug(notes, ref); if (n) openNote(n.path); else toast.message(`"${unlink(ref)}" ainda não tem nota`); }, [notes]);
  const onToggleTask = useCallback(async (line: number, done: boolean) => {
    try { await api.kbToggleTask(path, line, done, dir); await load(); } catch (e: any) { toast.error(e.message); }
  }, [dir, path, load]);

  const parts = useMemo(() => (data ? splitNote(data.text) : null), [data]);
  const members = useMemo(() => {
    if (!data || data.doc.tipo !== 'time') return [];
    return notes.filter((n) => n.tipo === 'pessoa' && [].concat(n.fields.times || []).some((t: string) => noteBySlug([data.doc], t)?.path === data.doc.path));
  }, [data, notes]);

  if (error && !(draft && data)) return <div className="p-8 text-sm text-err">{error}</div>;
  if (!data || !parts) return <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Abrindo nota…</div>;

  const d = data.doc;
  const props = Object.entries(d.fields).filter(([k, v]) => !HIDDEN_PROPS.has(k) && v != null && v !== '' && !(Array.isArray(v) && !v.length));
  const leave = async () => {
    if (dirty && !(await A.confirm('Descartar alterações?', 'A nota tem alterações não salvas.', 'Descartar'))) return;
    dropDraft(dir, path);
    setEditing(false);
  };
  const remove = async () => {
    if (!(await A.confirm('Excluir nota?', `${d.titulo} (${d.path}) será apagada. Dá para recuperar pelo histórico (Atividade → Desfazer).`, 'Excluir'))) return;
    try { await api.kbDelete(d.path, dir); dropDraft(dir, d.path); await refreshKb(); useKb.setState({ view: 'home', path: null }); } catch (e: any) { toast.error(e.message); }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface-1 px-4 py-2">
        <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[11px] text-text-2">{TYPE_META[d.tipo || '']?.label || 'Arquivo'}</span>
        <span
          className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px]', d.dono === 'ia' ? 'bg-info/15 text-info' : 'bg-surface-3 text-text-2')}
          title={d.dono === 'ia' ? 'Mantida pela IA: ela atualiza sozinha' : 'Sua: a IA só acrescenta em "Notas da IA"'}
        >
          {d.dono === 'ia' ? <Bot className="size-3" /> : <User className="size-3" />}{d.dono === 'ia' ? 'IA' : 'você'}
        </span>
        <span className="min-w-0 truncate font-mono text-[11.5px] text-faint" title={d.path}>{d.path}</span>
        {dirty && <span className="shrink-0 text-xs text-warn">● não salvo</span>}
        <span className="flex-1" />
        {d.tipo === 'diario' && !editing && (
          <Button size="xs" variant="secondary" onClick={() => void organizeDiary(d)} title="Abre uma sessão (Claude Haiku) que lê este diário e registra tarefas, pessoas, decisões e procedimentos nas notas certas">
            <Sparkles /> Organizar com IA
          </Button>
        )}
        {editing ? (
          <>
            <Button size="xs" variant="ghost" onClick={() => void leave()}><Eye /> Visualizar</Button>
            <Button size="xs" onClick={() => void save()} disabled={!dirty} title={withShortcut('Salvar', 'editor.save')}><Save /> Salvar</Button>
          </>
        ) : (
          <Button size="xs" variant="ghost" onClick={() => setEditing(true)}><Pencil /> Editar</Button>
        )}
        <Button size="xs" variant="ghost" onClick={() => void api.kbOpenFolder(d.path.split('/').slice(0, -1).join('/')).catch((e) => toast.error(e.message))} title={`Abrir a pasta no ${FILE_MANAGER}`}><FolderOpen /></Button>
        <Button size="xs" variant="ghost" onClick={() => void remove()} title="Excluir nota"><Trash2 /></Button>
      </div>

      {editing ? (
        <div className="min-h-0 flex-1">
          <Suspense fallback={<div className="flex items-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Carregando editor…</div>}>
            <KbEditor path={d.path} value={draft?.text ?? data.text} onChange={(v) => editNote(dir, path, v, data.text)} onSave={() => void save()} />
          </Suspense>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-[820px] px-8 py-6">
            {d.resumo && <p className="mb-3 text-[13px] text-muted-foreground">{d.resumo}</p>}
            {props.length > 0 && (
              <div className="mb-5 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 rounded-lg border border-border bg-surface-1 px-3 py-2 text-[12.5px]">
                {props.map(([k, v]) => (
                  <div key={k} className="contents">
                    <span className="text-faint">{k.replace(/_/g, ' ')}</span>
                    <PropValue value={v} onOpen={openRef} notes={notes} />
                  </div>
                ))}
              </div>
            )}
            <KbMarkdown body={parts.body} notes={notes} onOpen={onOpen} onToggleTask={onToggleTask} />
            {d.tipo === 'time' && (
              <div className="mt-6 border-t border-border pt-3">
                <div className="mb-1.5 text-[11px] tracking-[.6px] text-faint uppercase">Membros (das notas de pessoa)</div>
                {members.length ? members.map((m) => (
                  <button key={m.path} type="button" className="block text-left text-[13px] text-info hover:underline" onClick={() => openNote(m.path)}>
                    {m.titulo}{m.fields.papel ? <span className="text-muted-foreground"> · {String(m.fields.papel)}</span> : null}
                  </button>
                )) : <div className="text-xs text-muted-foreground">Ninguém ainda: pessoas entram aqui pelo campo <code>times</code>.</div>}
              </div>
            )}
            {data.backlinks.length > 0 && (
              <div className="mt-6 border-t border-border pt-3">
                <div className="mb-1.5 text-[11px] tracking-[.6px] text-faint uppercase">Citada por ({data.backlinks.length})</div>
                <div className="flex flex-wrap gap-1.5">
                  {data.backlinks.map((b) => (
                    <button key={b.path} type="button" onClick={() => openNote(b.path)} className="rounded border border-border bg-surface-1 px-2 py-0.5 text-[12px] text-text-2 hover:border-border-strong hover:text-foreground" title={b.path}>
                      {b.titulo}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="mt-6 text-[11px] text-faint">
              {d.fields.criado ? `criada ${String(d.fields.criado).replace('T', ' ')}` : ''}{d.atualizado ? ` · atualizada ${String(d.atualizado).replace('T', ' ')}` : ''}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
