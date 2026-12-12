// The message a manual session waits on (src/main/providers/manual.js), shown above the prompt
// box: copy it to relay it elsewhere, then paste the answer into the box, which sends it as the
// session's reply. Attached files can be opened, and images copied, one by one.
import { useState } from 'react';
import { ChevronDown, ChevronUp, ClipboardCopy, ClipboardPaste, ExternalLink, Hand, ImageIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { api } from '@/store/api';
import type { SessionState } from '@/store/types';
import { cn } from '@/lib/utils';

async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text); toast.success('Mensagem copiada.'); } catch (e: any) { toast.error(`Não foi possível copiar: ${e.message}`); }
}

export function ManualRequest({ s, onPaste }: { s: SessionState; onPaste: (text: string) => void }) {
  const [open, setOpen] = useState(false);
  const pending = s.manual;
  if (!pending) return null;
  const long = pending.text.length > 600 || pending.text.split('\n').length > 8;
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) onPaste(text); else toast.message('A área de transferência não tem texto.');
    } catch (e: any) { toast.error(`Não foi possível colar: ${e.message}`); }
  };
  return (
    <div className="mx-auto mb-2 max-w-[872px] rounded-xl border border-warn/50 bg-warn/5 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <Hand className="size-3.5 shrink-0 text-warn" />
        <span className="text-[12.5px] font-medium text-foreground">Aguardando sua resposta</span>
        <span className="flex-1" />
        <Button size="xs" variant="ghost" className="h-6 text-xs" title="Copiar a mensagem para levá-la a outro lugar" onClick={() => void copyText(pending.text)}>
          <ClipboardCopy /> Copiar mensagem
        </Button>
        <Button size="xs" variant="ghost" className="h-6 text-xs" title="Colar a resposta no campo abaixo, para revisar antes de enviar" onClick={() => void paste()}>
          <ClipboardPaste /> Colar resposta
        </Button>
      </div>
      {pending.text && (
        <div className={cn('mt-1.5 overflow-y-auto rounded-md bg-surface-1 px-2.5 py-1.5 text-[12.5px] leading-[1.5] whitespace-pre-wrap break-words text-text-2', open ? 'max-h-[50vh]' : 'max-h-32')}>
          {pending.text}
        </div>
      )}
      {long && (
        <button type="button" className="mt-1 flex items-center gap-1 text-[11.5px] text-muted-foreground hover:text-foreground" onClick={() => setOpen(!open)}>
          {open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />} {open ? 'Mostrar menos' : 'Mostrar tudo'}
        </button>
      )}
      {pending.attachments.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {pending.attachments.map((a) => (
            <span key={a.path} className="flex min-w-0 items-center gap-1 rounded-md border border-border bg-surface-2 py-0.5 pr-1 pl-2 text-[11.5px] text-text-2" title={a.path}>
              <span className="max-w-[220px] truncate">{a.name}</span>
              {a.isImage && (
                <Button size="icon-xs" variant="ghost" className="size-5" title="Copiar a imagem" aria-label={`Copiar a imagem ${a.name}`}
                  onClick={() => { api.copyImage(a.path).then(() => toast.success('Imagem copiada.'), (e) => toast.error(e.message)); }}>
                  <ImageIcon className="size-3" />
                </Button>
              )}
              <Button size="icon-xs" variant="ghost" className="size-5" title="Abrir o arquivo" aria-label={`Abrir ${a.name}`}
                onClick={() => { api.openPath(a.path).then((error) => { if (error) toast.error(error); }, (e) => toast.error(e.message)); }}>
                <ExternalLink className="size-3" />
              </Button>
            </span>
          ))}
        </div>
      )}
      <div className="mt-1.5 text-[11.5px] text-muted-foreground">
        O que você enviar abaixo vira a resposta desta sessão. Para cancelar a mensagem, use o botão de parar.
      </div>
    </div>
  );
}
