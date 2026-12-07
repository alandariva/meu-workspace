// App tasks (sidebar tab "Tarefas") and CLI updates. The main process holds the real state
// (src/main/app-tasks.js, src/main/cli-updates.js) and pushes every change; this module merges it
// into the store and holds the actions. Updating a CLI only happens through runUpdate (a click).
import { toast } from 'sonner';
import { api } from './api';
import { getApp, setApp } from './app-store';
import * as A from './actions';
import type { AppTask, AppTaskMeta, CliId, UpdatesState, VersionCheck } from './types';

const MAX_OUTPUT = 64 * 1024; // same tail the main process keeps
const toasted = new Set<string>();
let installed = false;

/** Subscribes to the main process (call before anything awaits) and loads what already happened. */
export function installTaskListeners() {
  if (installed) return;
  installed = true;
  api.onTaskUpdate(({ task, removed }) => mergeMeta(task, removed));
  api.onTaskOutput(appendOutput);
  api.onUpdatesState((u) => onUpdates(u, false));
  api.onProvidersChanged((providers) => setApp({ providers }));
  api.onSkillsState((skills) => setApp({ skills }));
  api.skillsState().then((skills) => setApp({ skills })).catch(() => {});
  void resync();
  api.getUpdates().then((u) => onUpdates(u, true)).catch(() => {});
}

// ------------------------------------------------------------------ merging pushed state
function replaceTask(id: string, fn: (t: AppTask) => AppTask) {
  setApp((st) => ({ tasks: st.tasks.map((t) => (t.id === id ? fn(t) : t)) }));
}

function mergeMeta(meta: AppTaskMeta, removed?: string[]) {
  const before = getApp().tasks.find((t) => t.id === meta.id);
  setApp((st) => {
    let list = removed?.length ? st.tasks.filter((t) => !removed.includes(t.id)) : st.tasks;
    const cur = list.find((t) => t.id === meta.id);
    if (!cur) list = [...list, { ...meta, output: '', outputSeq: 0 }];
    else if (meta.rev >= cur.rev) list = list.map((t) => (t.id === meta.id ? { ...meta, output: cur.output, outputSeq: cur.outputSeq, outputDropped: Math.max(cur.outputDropped, meta.outputDropped) } : t));
    return { tasks: list };
  });
  if (!before && meta.outputSeq > 0) void resync(); // output written before this window listened
  if (before?.status === 'running' && meta.status !== 'running') taskFinished(meta);
}

function appendOutput({ id, seq, text }: { id: string; seq: number; text: string }) {
  const t = getApp().tasks.find((x) => x.id === id);
  if (!t || seq > t.outputSeq + 1) { void resync(); return; } // missed a piece: reload it all
  if (seq <= t.outputSeq) return;
  replaceTask(id, (cur) => {
    let output = cur.output + text;
    let dropped = cur.outputDropped;
    if (output.length > MAX_OUTPUT) { dropped += output.length - MAX_OUTPUT; output = output.slice(-MAX_OUTPUT); }
    return { ...cur, output, outputSeq: seq, outputDropped: dropped };
  });
}

let resyncing: Promise<void> | null = null;
/** Reloads every task from the main process, keeping whatever is newer locally. */
function resync() {
  if (resyncing) return resyncing;
  resyncing = api.listTasks().then((list) => {
    setApp((st) => {
      const local = new Map(st.tasks.map((t) => [t.id, t]));
      const tasks = list.map((t) => {
        const l = local.get(t.id);
        if (!l) return t;
        const meta = l.rev > t.rev ? l : t;
        const out = l.outputSeq > t.outputSeq ? l : t;
        return { ...meta, output: out.output, outputSeq: out.outputSeq, outputDropped: Math.max(l.outputDropped, t.outputDropped) };
      });
      // Started after the list was made (finished ones missing from it were pruned).
      for (const l of st.tasks) if (l.status === 'running' && !tasks.some((t) => t.id === l.id)) tasks.push(l);
      return { tasks };
    });
  }).catch(() => {}).finally(() => { resyncing = null; });
  return resyncing;
}

function taskFinished(t: AppTaskMeta) {
  if (t.kind === 'skills-sync') {
    // The library sync only speaks up when something needs attention.
    const see = { label: 'Ver', onClick: () => A.showAppTasks() };
    if (t.status === 'failed') toast.error('Biblioteca de skills: a sincronização falhou', { description: t.summary || undefined, action: see });
    else if (/conflito/.test(t.summary || '')) toast.warning('Biblioteca de skills sincronizada com avisos', { description: t.summary || undefined, action: see });
    return;
  }
  if (t.kind !== 'cli-update' && t.kind !== 'skills') return; // the check reports through onUpdates
  const opts = { description: t.summary || undefined, action: { label: 'Ver', onClick: () => A.showAppTasks() } };
  if (t.status === 'completed') toast.success(`${t.title}: concluída`, opts);
  else if (t.status === 'failed') toast.error(`${t.title}: falhou`, opts);
  else toast.warning(`${t.title}: interrompida`, opts);
}

function onUpdates(u: UpdatesState, initial: boolean) {
  const prev = getApp().updates;
  setApp({ updates: u });
  if (u.checking || !u.taskId || toasted.has(u.taskId)) return;
  const justFinished = !!prev?.checking && prev.taskId === u.taskId;
  // The window opened (or reloaded) right after the startup check ended.
  const freshStartup = initial && u.reason === 'startup' && !!u.checkedAt && Date.now() - u.checkedAt < 60_000;
  if (!justFinished && !freshStartup) return;
  toasted.add(u.taskId);
  const items = Object.values(u.items).filter((i) => !!i);
  const found = items.filter((i) => i.updateAvailable);
  const errors = items.filter((i) => i.error);
  const see = { label: 'Ver', onClick: () => A.showAppTasks() };
  if (found.length) {
    toast.message(found.length === 1 ? '1 atualização de CLI disponível' : `${found.length} atualizações de CLI disponíveis`, {
      description: `${found.map((i) => `${i.name} ${i.version} → ${i.latest}`).join(' · ')}. Nada foi instalado.`,
      action: see, duration: 10000,
    });
  } else if (errors.length) {
    toast.error('Não foi possível verificar todas as atualizações', { description: errors.map((i) => `${i.name}: ${i.error}`).join(' · '), action: see });
  } else if (u.reason === 'manual') {
    toast.success('Os CLIs instalados estão na última versão');
  }
}

// ------------------------------------------------------------------ helpers shared by the views
/** How the latest version relates to the one the app was validated with. */
export function validationNote(v: VersionCheck | null | undefined, latest: string | null | undefined): { tone: 'ok' | 'warn'; text: string } | null {
  if (!v || !latest) return null;
  if (!v.validated) return { tone: 'warn', text: 'O app ainda não foi validado com nenhuma versão deste CLI.' };
  if (v.status === 'validated') return { tone: 'ok', text: `${latest} é a versão validada com o app.` };
  return { tone: 'warn', text: `${latest} ainda não foi validada com o app (validada: ${v.validated}, em ${v.validatedAt}).` };
}

/** Number of CLIs with an update waiting. */
export const updatesCount = (u: UpdatesState | null) => (u ? Object.values(u.items).filter((i) => i?.updateAvailable).length : 0);

// ------------------------------------------------------------------ actions
/** Looks for new versions again (read only). */
export async function checkUpdates(reveal = false) {
  try {
    await api.checkUpdates();
    if (reveal) A.showAppTasks();
  } catch (e: any) { toast.error(`Falha ao verificar atualizações: ${e.message}`); }
}

/** Asks for confirmation (command, versions, open sessions), then runs the CLI's update as a task. */
export async function runUpdate(cli: CliId): Promise<boolean> {
  let pf;
  try { pf = await api.updatePreflight(cli); } catch (e: any) { toast.error(e.message); return false; }
  if (pf.running) { A.showAppTasks(); return true; }
  if (!pf.command) { toast.error(pf.manual || 'Não há um comando de atualização para esta instalação.'); return false; }
  const note = validationNote(pf.validation, pf.latest);
  const live = pf.liveSessions;
  const names = live.slice(0, 3).map((s) => `"${s.title}"`).join(', ') + (live.length > 3 ? ` e mais ${live.length - 3}` : '');
  const text = [
    `O app vai rodar: ${pf.command}`,
    pf.exe ? `(${pf.exe})` : null,
    '',
    `${pf.name}: ${pf.version || 'versão atual'} → ${pf.latest || 'última versão'}${pf.channel ? ` (canal ${pf.channel})` : ''}.`,
    note ? `${note.tone === 'warn' ? '⚠ ' : ''}${note.text}` : null,
    live.length ? `${live.length === 1 ? '1 sessão usa' : `${live.length} sessões usam`} o ${pf.name} agora (${names}): ${live.length === 1 ? 'ela continua' : 'elas continuam'} na versão atual até o CLI reiniciar${live.some((s) => s.busy) ? ', e há um turno em andamento' : ''}.` : null,
    'Abra a entrada da atualização na aba Tarefas da barra lateral para acompanhar a saída ao vivo.',
  ].filter((l) => l !== null).join('\n');
  if (!(await A.confirm(`Atualizar o ${pf.name}?`, text, 'Atualizar', false))) return false;
  try {
    await api.runUpdate(cli);
    A.showAppTasks();
    return true;
  } catch (e: any) { toast.error(`Falha ao atualizar: ${e.message}`); return false; }
}

/** Stops a task (an update asks first: stopping midway can leave the install incomplete). */
export async function cancelTask(t: AppTask) {
  if (t.kind === 'cli-update' && !(await A.confirm('Interromper a atualização?', 'Parar no meio pode deixar o CLI com a instalação incompleta. Depois, use "Verificar agora" para conferir a versão.', 'Interromper'))) return;
  try { await api.cancelTask(t.id); } catch (e: any) { toast.error(e.message); }
}
