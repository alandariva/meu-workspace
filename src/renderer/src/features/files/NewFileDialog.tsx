// "Novo arquivo": name of an empty file to create in a folder (subfolders allowed, "src/a.ts");
// the file then shows up selected in "Arquivos" and opens in the editor. Opened by actions.newFile().
import { useEffect, useRef, useState } from 'react';
import { FilePlus2, Loader2 } from 'lucide-react';
import { projectFor, relativeTo } from '@/lib/projects.js';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';

let creating = false;

function NewFileForm({ dir }: { dir: string }) {
  const projects = useApp((s) => s.projects);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { setTimeout(() => input.current?.focus(), 0); }, []);

  const proj = projectFor(dir, projects);
  const sub = proj ? relativeTo(proj.path, dir) : '';
  const where = proj ? `${proj.name}${sub ? `/${sub}` : ''}` : dir;

  const run = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    creating = true;
    try {
      await A.createFile(dir, name);
      setApp({ newFile: null });
    } catch (e: any) {
      setError(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      setBusy(false);
    } finally {
      creating = false;
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2 text-base"><FilePlus2 className="size-4 text-info" />Novo arquivo</DialogTitle>
        <DialogDescription className="truncate text-xs text-muted-foreground" title={dir}>
          Em <span className="font-medium text-text-2">{where}</span>
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-1.5">
        <Input
          ref={input}
          value={name}
          spellCheck={false}
          disabled={busy}
          placeholder="nome.ext ou pasta/nome.ext"
          aria-label="Nome do arquivo"
          onChange={(e) => { setName(e.target.value); setError(null); }}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } }}
          className="h-8 font-mono text-xs md:text-xs"
        />
        <span className="text-[11.5px] text-muted-foreground">Use "/" para criar dentro de subpastas (criadas se não existirem).</span>
        {error && <div className="rounded-md border border-err/40 bg-err/10 px-2.5 py-2 text-xs break-words text-err">{error}</div>}
      </div>
      <DialogFooter>
        <Button variant="outline" size="sm" className="text-[12.5px]" disabled={busy} onClick={() => setApp({ newFile: null })}>Cancelar</Button>
        <Button size="sm" className="text-[12.5px]" disabled={!name.trim() || busy} onClick={run}>
          {busy && <Loader2 className="animate-spin" />} Criar
        </Button>
      </DialogFooter>
    </>
  );
}

export function NewFileDialog() {
  const req = useApp((s) => s.newFile);
  // keep the last folder while the close animation runs; each request starts a fresh form
  const last = useRef(req);
  if (req) last.current = req;
  const shown = req || last.current;
  const seq = useRef(0);
  const prev = useRef(req);
  if (req && req !== prev.current) seq.current++;
  prev.current = req;
  return (
    <Dialog open={!!req} onOpenChange={(o) => { if (!o && !creating) setApp({ newFile: null }); }}>
      <DialogContent className="flex flex-col gap-4 p-5 text-[13px] sm:max-w-[460px]">
        {shown && <NewFileForm key={seq.current} dir={shown.dir} />}
      </DialogContent>
    </Dialog>
  );
}
