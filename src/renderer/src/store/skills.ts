// Skills manager actions (src/main/skills-manager.js). Every change shows the exact command and the
// folders it writes to, asks for confirmation, then runs as a task in the "Tarefas" tab.
import { toast } from 'sonner';
import { api } from './api';
import { setApp } from './app-store';
import * as A from './actions';
import type { SkillOp } from './types';

export function openSkills(tab: 'installed' | 'search' | 'library' = 'installed') {
  setApp({ skillsDialog: { tab } });
}

const VERB = { install: 'Instalar', update: 'Atualizar', remove: 'Remover' } as const;

/** Confirms (command, folders, open sessions) and runs the change. True when it started. */
export async function runSkillsOp(op: SkillOp): Promise<boolean> {
  let pf;
  try { pf = await api.skillsPreflight(op); } catch (e: any) { toast.error(e.message); return false; }
  const live = pf.liveSessions;
  const what = op.kind === 'install'
    ? (op.skills?.length ? op.skills.join(', ') : `todas as skills de ${op.source}`)
    : op.skills?.length ? op.skills.join(', ') : 'todas as skills com atualização';
  const text = [
    `O app vai rodar: ${pf.command}`,
    `Escopo: ${pf.scope === 'global' ? 'global (todas as pastas)' : `projeto (${pf.cwd})`}`,
    '',
    'Pastas alteradas:',
    ...pf.folders.map((f) => `  ${f}`),
    op.kind === 'remove' ? '' : null,
    op.kind === 'remove' ? 'A skill sai de todos os agentes que a usam, inclusive os que o app não gerencia (Cursor, Zed…).' : null,
    op.kind === 'install' ? 'Skills são instruções e scripts de terceiros que o agente segue. A auditoria de segurança do skills.sh está desligada (telemetria desligada): leia a skill antes de usar.' : null,
    live.length ? '' : null,
    live.length ? `${live.length === 1 ? '1 sessão aberta' : `${live.length} sessões abertas`} só ${live.length === 1 ? 'vê' : 'veem'} a mudança quando o CLI reiniciar.` : null,
  ].filter((l) => l !== null).join('\n');
  if (!(await A.confirm(`${VERB[op.kind]}: ${what}?`, text, VERB[op.kind], op.kind === 'remove'))) return false;
  try {
    await api.runSkills(op);
    A.openDrawer('tasks');
    return true;
  } catch (e: any) { toast.error(e.message); return false; }
}

export async function syncSkillsLibrary(reveal = true) {
  try {
    const id = await api.syncSkillsLibrary();
    if (!id) { toast.error('Escolha a pasta da biblioteca primeiro.'); return; }
    if (reveal) A.openDrawer('tasks');
  } catch (e: any) { toast.error(e.message); }
}
