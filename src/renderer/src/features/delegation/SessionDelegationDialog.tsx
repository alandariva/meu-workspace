import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { refreshMetas } from '@/store/actions';
import { api } from '@/store/api';
import type { SessionMeta } from '@/store/types';
import { DelegationFields, initialTargets, useAgentChoices } from './DelegationFields';

export function SessionDelegationDialog({ meta, close }: { meta: SessionMeta; close: () => void }) {
  const choices = useAgentChoices();
  const [value, setValue] = useState(() => initialTargets(meta, choices));
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      if (!await api.updateSession(meta.id, { delegationTargets: value })) throw new Error('Sessão não encontrada.');
      await refreshMetas();
      close();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delegação da sessão</DialogTitle>
          <DialogDescription>A seleção vale para novas delegações nesta sessão.</DialogDescription>
        </DialogHeader>
        <DelegationFields value={value} onChange={setValue} />
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>Cancelar</Button>
          <Button disabled={busy} onClick={() => void save()}>Salvar</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
