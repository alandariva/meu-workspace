// Above the prompt box while the session's last turn was refused by the subscription usage limit:
// when it resets and what happens then. With "Continuar quando o limite reiniciar" on (per session,
// off by default) the app sends the continuation itself (store/limit-resume.ts).
import { Hourglass, Pencil, Play, X } from 'lucide-react';
import * as A from '@/store/actions';
import { MAX_AUTO_RESUMES, resumeDueAt } from '@/store/limit-resume';
import { isBusy } from '@/store/queue';
import type { SessionState } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { fmtUntil } from '@/lib/format';
import { useNow } from '@/features/inspector/use-now';
import { setApp } from '@/store/app-store';

const when = (ts: number) => new Date(ts).toLocaleString('pt-BR', ts - Date.now() > 20 * 3600e3
  ? { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }
  : { hour: '2-digit', minute: '2-digit' });

export function LimitBanner({ s }: { s: SessionState }) {
  const w = s.limitWait;
  const busy = isBusy(s);
  useNow(!w || busy);
  if (!w || busy) return null;
  const id = s.meta.id;
  const gaveUp = s.limitResumes >= MAX_AUTO_RESUMES;
  const due = resumeDueAt(w, s.limitResumes);
  const reset = w.resetsAt ? fmtUntil(w.resetsAt) : 'horário de reinício desconhecido';
  let status: string;
  if (!s.autoResume) status = 'Ligue a opção para a sessão continuar sozinha quando o limite reiniciar.';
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
