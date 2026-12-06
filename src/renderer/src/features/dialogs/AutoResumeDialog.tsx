import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { setAutoResume } from '@/store/actions';
import { sessions, setApp, useApp } from '@/store/app-store';
import { RESUME_TEXT } from '@/store/limit-resume';
import type { SessionState } from '@/store/types';

function ResumeForm({ session }: { session: SessionState }) {
  const [text, setText] = useState(session.autoResumeText);
  const save = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAutoResume(session.meta.id, true, text);
    setApp({ autoResumeDialog: null });
  };
  return (
    <form className="flex flex-col gap-4" onSubmit={save}>
      <DialogHeader>
        <DialogTitle>Continuar quando o limite reiniciar</DialogTitle>
        <DialogDescription>O agente recebe esta mensagem ao retomar a sessão “{session.meta.title}”.</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2">
        <Label htmlFor="auto-resume-text">Mensagem de retomada</Label>
        <Textarea id="auto-resume-text" value={text} placeholder={RESUME_TEXT} rows={4}
          onChange={(event) => setText(event.target.value)} aria-describedby="auto-resume-default" />
        <p id="auto-resume-default" className="text-xs text-muted-foreground">Deixe em branco para usar a mensagem padrão.</p>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => setApp({ autoResumeDialog: null })}>Cancelar</Button>
        <Button type="submit">{session.autoResume ? 'Salvar mensagem' : 'Ativar retomada'}</Button>
      </DialogFooter>
    </form>
  );
}

export function AutoResumeDialog() {
  const id = useApp((state) => state.autoResumeDialog);
  const session = id ? sessions.get(id) : null;
  return (
    <Dialog open={!!session} onOpenChange={(open) => { if (!open) setApp({ autoResumeDialog: null }); }}>
      {session && <DialogContent><ResumeForm key={session.meta.id} session={session} /></DialogContent>}
    </Dialog>
  );
}
