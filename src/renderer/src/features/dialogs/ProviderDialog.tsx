// CLI details (opened from the sidebar pills / welcome cards): installation, version, path,
// login, account, plus install/login hints and a custom executable path.
import { useRef, useState } from 'react';
import { ArrowUpCircle, Loader2, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import * as T from '@/store/tasks';
import type { ProviderInfo } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ProviderDot } from '@/features/project/shared';

function loginText(p: ProviderInfo) {
  const a = p.auth;
  if (!a) return '—';
  if (a.loggedIn) return `sim${a.method ? ' · ' + a.method : ''}${a.plan ? ' · ' + a.plan : ''}${a.tier ? ' (' + a.tier + ')' : ''}`;
  return a.loggedIn === false ? 'não' : 'desconhecido';
}

const codeCls = 'rounded bg-surface-3 px-1 font-mono text-[11.5px] text-text-2 select-text';

function ProviderDetails({ p }: { p: ProviderInfo }) {
  const [path, setPath] = useState(p.path || '');
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const upd = useApp((s) => s.updates?.items[p.id]);
  const updChecking = useApp((s) => !!s.updates?.checking);
  const close = () => setApp({ providerDialog: null });
  const rows: [string, React.ReactNode, boolean?][] = [
    ['Instalado', p.installed ? 'sim' : 'não', true],
    ['Versão', p.version || '—'],
    ['Validado com', p.validation?.validated ? `${p.validation.validated} (${p.validation.validatedAt})` : 'nenhuma versão', true],
    ['Última versão', !p.installed ? '—'
      : upd?.error ? <span className="text-err">erro ao verificar: {upd.error}</span>
        : upd?.latest ? <span>{upd.latest}{upd.channel ? ` · canal ${upd.channel}` : ''}{upd.updateAvailable ? <span className="text-warn"> · atualização disponível</span> : <span className="text-ok"> · instalada</span>}</span>
          : updChecking ? 'verificando…' : 'não verificada', true],
    ['Caminho', p.path || '—'],
    ['Login', loginText(p), true],
  ];
  if (p.auth?.email) rows.push(['Conta', p.auth.email]);
  if (p.auth?.expiresAt) rows.push(['Login expira', new Date(p.auth.expiresAt).toLocaleString('pt-BR'), true]);

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2 text-base"><ProviderDot provider={p.id} />{p.name}</DialogTitle>
        <DialogDescription className="text-xs">{p.vendor ? `CLI oficial · ${p.vendor}` : 'CLI oficial'}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 text-[12.5px]">
        <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1.5">
          {rows.map(([k, v, sans]) => (
            <div key={k} className="contents">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className={cn('min-w-0 break-all text-foreground select-text', !sans && 'font-mono text-xs')}>{v}</dd>
            </div>
          ))}
        </dl>
        {p.auth?.error && <div className="text-xs text-warn">{p.auth.error}</div>}
        {p.installed && p.validation && p.validation.status !== 'validated' ? <div className="text-xs text-warn">{p.validation.message}</div> : null}
        {p.validation?.covers.length ? (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none">O que foi validado nessa versão ({p.validation.covers.length})</summary>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">{p.validation.covers.map((c) => <li key={c}>{c}</li>)}</ul>
            <div className="mt-1">Fonte: <code className={codeCls}>src/main/validated-versions.js</code></div>
          </details>
        ) : null}
        <div className="text-xs text-muted-foreground">Instalar: <code className={codeCls}>{p.installHint}</code></div>
        <div className="text-xs text-muted-foreground">Login com a assinatura: <code className={codeCls}>{p.loginHint}</code></div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="prov-path" className="text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase">Caminho personalizado (opcional)</Label>
          <Input id="prov-path" value={path} spellCheck={false} placeholder="caminho do executável" onChange={(e) => setPath(e.target.value)} className="h-8 font-mono text-xs md:text-xs" />
        </div>
      </div>
      <DialogFooter>
        <Button
          variant="outline"
          size="sm"
          className="text-[12.5px]"
          disabled={saving}
          onClick={async () => {
            setSaving(true);
            try { await A.setProviderPath(p.id, path.trim() || null); close(); } finally { setSaving(false); }
          }}
        >
          {saving && <Loader2 className="animate-spin" />} Salvar caminho
        </Button>
        {upd?.updateAvailable && upd.command ? (
          <Button
            variant="outline"
            size="sm"
            className="text-[12.5px]"
            disabled={updating || !!upd.updatingTaskId}
            title={`Mostra o comando e pede confirmação antes de rodar: ${upd.command}`}
            onClick={async () => {
              setUpdating(true);
              try { if (await T.runUpdate(p.id)) close(); } finally { setUpdating(false); }
            }}
          >
            {updating || upd.updatingTaskId ? <Loader2 className="animate-spin" /> : <ArrowUpCircle />} Atualizar para {upd.latest}
          </Button>
        ) : null}
        <Button
          size="sm"
          className="text-[12.5px]"
          disabled={checking}
          onClick={async () => {
            setChecking(true);
            try { await A.detectProviders(true); } finally { setChecking(false); }
          }}
        >
          {checking ? <Loader2 className="animate-spin" /> : <RefreshCw />} Verificar de novo
        </Button>
      </DialogFooter>
    </>
  );
}

export function ProviderDialog() {
  const id = useApp((s) => s.providerDialog);
  const p = useApp((s) => (s.providerDialog ? s.providers?.[s.providerDialog] : null)) || null;
  const last = useRef<ProviderInfo | null>(null);
  if (p) last.current = p;
  const shown = p || last.current;
  return (
    <Dialog open={!!id && !!p} onOpenChange={(o) => { if (!o) setApp({ providerDialog: null }); }}>
      <DialogContent className="gap-4 p-5 sm:max-w-[520px]" onOpenAutoFocus={(e) => e.preventDefault()}>
        {shown && <ProviderDetails key={shown.id} p={shown} />}
      </DialogContent>
    </Dialog>
  );
}
