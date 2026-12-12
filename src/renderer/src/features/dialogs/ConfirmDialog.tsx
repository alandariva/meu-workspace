// Confirmation requested through actions.confirm(title, text, okLabel, danger).
import { useRef } from 'react';
import { useApp, type ConfirmRequest } from '@/store/app-store';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';

/** Answers the pending request once (the request's resolve clears it from the store). */
function answer(ok: boolean) {
  useApp.getState().confirm?.resolve(ok);
}

export function ConfirmDialog() {
  const req = useApp((s) => s.confirm);
  const last = useRef<ConfirmRequest | null>(null);
  if (req) last.current = req;
  const shown = req || last.current;
  return (
    <AlertDialog open={!!req} onOpenChange={(o) => { if (!o) answer(false); }}>
      <AlertDialogContent className="gap-4 p-5 sm:max-w-[460px]">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-base">{shown?.title}</AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed whitespace-pre-line text-text-2">{shown?.text}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel size="sm" className="text-[12.5px]" onClick={() => answer(false)}>{shown?.cancelLabel || 'Cancelar'}</AlertDialogCancel>
          <AlertDialogAction size="sm" className="text-[12.5px]" variant={shown?.danger === false ? 'default' : 'destructive'} onClick={() => answer(true)}>
            {shown?.okLabel || 'Confirmar'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
