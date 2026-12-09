// Above the prompt box while the session's last turn was refused by the subscription usage limit:
// when it resets and what happens then. With "Continuar quando o limite reiniciar" on (per session,
// off by default) the app sends the continuation itself (store/limit-resume.ts). A delegated agent
// is resumed by the orchestrator instead: the bar says when, and can cancel it.
import { Hourglass, Pencil, Play, X } from 'lucide-react';
import * as A from '@/store/actions';
import { MAX_AUTO_RESUMES, resumeDueAt } from '@/store/limit-resume';
import { isBusy } from '@/store/queue';
import type { SessionState } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { fmtUntil } from '@/lib/format';
import { useNow } from '@/features/inspector/use-now';
import { setApp, useApp } from '@/store/app-store';

const when = (ts: number) => new Date(ts).toLocaleString('pt-BR', ts - Date.now() > 20 * 3600e3
  ? { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }
  : { hour: '2-digit', minute: '2-digit' });

export function LimitBanner({ s }: { s: SessionState }) {
  // Reports of agents this session delegated to, held while it is out of quota (orchestrator.js).
  const pending = useApp((st) => st.metas.filter((m) => m.delegation?.parentId === s.meta.id && m.delegation.deliveredAt === null).length);
  const w = s.limitWait;
  const busy = isBusy(s);
  useNow(!w || busy);
  if (!w || busy) return null;
  const id = s.meta.id;
  const d = s.meta.delegation;
  if (d?.parentId) {
    // A delegated agent: the orchestrator resumes it (main/orchestrator.js), not this session's option.
    const reset = w.resetsAt ? fmtUntil(w.resetsAt) : 'horário de reinício desconhecido';
    const status = d.resumeAt
      ? `O app continua a tarefa sozinho às ${when(d.resumeAt)}. O agente que delegou foi avisado e pode cancelar.`
      : 'Sem retomada automática: o agente que delegou decide quando continuar.';
    return (
      <div className="mx-auto mb-1.5 flex max-w-[872px] items-center gap-2.5 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[12px]" role="status">
        <Hourglass className="size-3.5 shrink-0 text-warn" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-foreground" title={w.text || undefined}>
            <span className="font-medium">Limite da assinatura atingido</span>
            <span className="text-muted-foreground"> · {reset}</span>
          </div>
          <div className="truncate text-[11.5px] text-muted-foreground">{status}</div>
        </div>
        {d.resumeAt && (
          <Button size="xs" variant="ghost" className="text-err" title="Cancela a retomada automática; o agente que delegou é avisado" onClick={() => void A.stopWorker(id)}>
            <X /> Cancelar retomada
          </Button>
        )}
      </div>
    );
  }
  const gaveUp = s.limitResumes >= MAX_AUTO_RESUMES;
  const due = resumeDueAt(w, s.limitResumes);
  const reset = w.resetsAt ? fmtUntil(w.resetsAt) : 'horário de reinício desconhecido';
  let status: string;
  if (!s.autoResume) status = pending ? 'Ligue a opção para a sessão continuar sozinha; sem ela, os relatórios esperam a sua próxima mensagem.' : 'Ligue a opção para a sessão continuar sozinha quando o limite reiniciar.';
  else if (gaveUp) status = `O limite continuou atingido em ${MAX_AUTO_RESUMES} tentativas: continue quando quiser.`;
  else if (due <= Date.now()) status = 'Continuando…';
  else status = `Continua sozinha às ${when(due)}${w.resetsAt ? '' : ' (nova tentativa)'}.`;
  return (
    <div className="mx-auto mb-1.5 flex max-w-[872px] items-center gap-2.5 rounded-lg border border-warn/40 bg-warn/10 px-2.5 py-1.5 text-[12px]" role="status">
      <Hourglass className="size-3.5 shrink-0 text-warn" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-foreground" title={w.text || undefined}>
          <span className="font-medium">Limite da assinatura atingido</span>
          <span className="text-muted-foreground"> · {reset}</span>
          {pending > 0 && <span className="text-info/80" title="Chegam junto com o próximo turno desta sessão"> · {pending === 1 ? '1 relatório de agente aguardando' : `${pending} relatórios de agentes aguardando`}</span>}
        </div>
        <div className="truncate text-[11.5px] text-muted-foreground">{status}</div>
      </div>
      <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[11.5px] text-text-2" title="Vale só para esta sessão">
        <Switch size="sm" checked={s.autoResume} onCheckedChange={(v) => v ? setApp({ autoResumeDialog: id }) : A.setAutoResume(id, false)} aria-label="Continuar quando o limite reiniciar" />
        Continuar sozinha
      </label>
      {s.autoResume && (
        <Button type="button" size="icon-xs" variant="ghost" title="Editar mensagem de retomada" aria-label="Editar mensagem de retomada"
          onClick={() => setApp({ autoResumeDialog: id })}>
          <Pencil />
        </Button>
      )}
      <Button size="xs" variant="ghost" className="text-info" title="Envia agora a mensagem para continuar (pode falhar se o limite ainda não reiniciou)" onClick={() => void A.resumeAfterLimit(id, true)}>
        <Play className="fill-current" /> Continuar agora
      </Button>
      <Button size="icon-xs" variant="ghost" title="Fechar o aviso (nada será enviado sozinho)" aria-label="Fechar" onClick={() => A.dismissLimitWait(id)}>
        <X />
      </Button>
    </div>
  );
}
