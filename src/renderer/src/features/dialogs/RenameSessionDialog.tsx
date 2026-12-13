// "Renomear sessão": opened by the session's context menu in the sidebar.
import { useEffect, useRef, useState } from 'react';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

const close = () => setApp({ renameSession: null });

function RenameForm({ id }: { id: string }) {
  const current = useApp.getState().metas.find((m) => m.id === id)?.title || '';
  const [name, setName] = useState(current);
  const input = useRef<HTMLInputElement>(null);
  // after the context menu has returned the focus to the row
  useEffect(() => { setTimeout(() => { input.current?.focus(); input.current?.select(); }, 0); }, []);

  const save = () => {
    const title = name.trim();
    if (!title) return;
    close();
    if (title !== current) void A.renameSession(id, title);
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">Renomear sessão</DialogTitle>
        <DialogDescription className="truncate text-xs text-muted-foreground">{current}</DialogDescription>
      </DialogHeader>
      <Input
        ref={input}
        value={name}
        maxLength={100}
        aria-label="Título da sessão"
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }}
        className="h-8 text-[13px] md:text-[13px]"
      />
      <DialogFooter>
        <Button variant="outline" size="sm" className="text-[12.5px]" onClick={close}>Cancelar</Button>
        <Button size="sm" className="text-[12.5px]" disabled={!name.trim()} onClick={save}>Renomear</Button>
      </DialogFooter>
    </>
  );
}

export function RenameSessionDialog() {
  const req = useApp((s) => s.renameSession);
  // keep the last session while the close animation runs
  const last = useRef(req);
  if (req) last.current = req;
  const shown = req || last.current;
  return (
    <Dialog open={!!req} onOpenChange={(o) => { if (!o) close(); }}>
      <DialogContent className="flex flex-col gap-4 p-5 text-[13px] sm:max-w-[460px]">
        {shown && <RenameForm key={shown.id} id={shown.id} />}
      </DialogContent>
    </Dialog>
  );
}
