// A message one agent sent to another (delegation, src/main/orchestrator.js), split into what the
// chat draws: who it is from, its state and the body. The wire format is plain text for the model:
//   "[agent <task> · <cli> · <state>] <title>\n<body>"   a worker's report or notice (several may
//                                                         come in one message, a blank line apart)
//   "[from coordinator] <text>"                           the coordinator talking to a worker
//   "[from app] <text>"                                   the app resuming a worker after a usage limit
//   "You are a worker agent … Task:\n<prompt>"            a worker's first prompt
// Anything else is shown whole.

export type AgentMessageKind = 'report' | 'coordinator' | 'task' | 'raw';
export type AgentMessageTone = 'ok' | 'err' | 'warn' | 'info';
export interface AgentMessageSection {
  kind: AgentMessageKind;
  taskId?: string;
  provider?: string;
  title?: string;
  /** state as written for the model ("completed", "stopped by the user"…) */
  state?: string;
  label: string;
  tone: AgentMessageTone;
  body: string;
}

const HEADER = /^\[agent ([0-9a-f]{8}) · ([\w-]+) · ([^\]\n]+)\][ \t]?(.*)$/;
const TRUNCATED = /\n\(truncated: call status with task="[0-9a-f]{8}" and full=true for the whole text\)$/;

function stateLook(state: string): { label: string; tone: AgentMessageTone } {
  if (state === 'completed') return { label: 'Concluído', tone: 'ok' };
  if (state === 'failed') return { label: 'Falhou', tone: 'err' };
  if (state.startsWith('stopped')) return { label: 'Interrompido por você', tone: 'warn' };
  if (state.startsWith('interrupted')) return { label: 'Interrompido (app reiniciado)', tone: 'warn' };
  if (state.startsWith('usage limit')) return { label: 'Limite de uso atingido' + state.slice('usage limit reached'.length), tone: 'warn' };
  if (state.startsWith('waiting')) return { label: 'Aguardando você', tone: 'warn' };
  if (state === 'message') return { label: 'Mensagem', tone: 'info' };
  return { label: state, tone: 'info' };
}

export function parseAgentMessage(text: string): AgentMessageSection[] {
  const src = String(text || '');
  const lines = src.split('\n');
  const starts = lines.map((l, i) => (HEADER.test(l) ? i : -1)).filter((i) => i >= 0);
  if (starts.length && starts[0] === 0) {
    return starts.map((at, n) => {
      const m = HEADER.exec(lines[at])!;
      let body = lines.slice(at + 1, n + 1 < starts.length ? starts[n + 1] : lines.length).join('\n').trim();
      const cut = TRUNCATED.test('\n' + body);
      if (cut) body = ('\n' + body).replace(TRUNCATED, '').trim() + '\n\n*(relatório cortado em 6.000 caracteres; o agente pode pedir o texto inteiro)*';
      return { kind: 'report' as const, taskId: m[1], provider: m[2], state: m[3], title: m[4].trim(), ...stateLook(m[3]), body };
    });
  }
  if (src.startsWith('[from coordinator] ')) return [{ kind: 'coordinator', label: 'Mensagem', tone: 'info', body: src.slice('[from coordinator] '.length) }];
  if (src.startsWith('[from app] ')) return [{ kind: 'coordinator', label: 'Retomada automática', tone: 'info', body: 'O limite de uso resetou: o agente continua a tarefa de onde parou.' }];
  const task = /^You are a worker agent started by another agent[\s\S]*?\nTask:\n/.exec(src);
  if (task) return [{ kind: 'task', label: 'Tarefa', tone: 'info', body: src.slice(task[0].length) }];
  return [{ kind: 'raw', label: 'Mensagem', tone: 'info', body: src }];
}
