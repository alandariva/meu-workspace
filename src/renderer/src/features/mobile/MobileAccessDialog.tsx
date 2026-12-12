import { useEffect, useState } from 'react';
import { Smartphone } from 'lucide-react';
import { renderSVG } from 'uqr';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { api, type MobileMode, type MobileStatus } from '@/store/api';
import { IconButton } from '@/features/sidebar/IconButton';

export function MobileAccessDialog() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<MobileStatus>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [mode, setMode] = useState<MobileMode>('lan');
  const [address, setAddress] = useState('');
  const selectedAddress = status?.networks.find((network) => network.address === address)?.address ?? status?.networks[0]?.address;
  useEffect(() => {
    if (open) {
      setError('');
      void api.mobileStatus().then(setStatus, (e) => setError(e.message));
    }
  }, [open]);
  const toggle = async () => {
    setError('');
    setCopied(false);
    setBusy(true);
    try { setStatus(await api.enableMobile(!status?.enabled, { mode, address: selectedAddress })); }
    catch (e) { setError(e instanceof Error ? e.message : 'Não foi possível alterar o acesso.'); }
    finally { setBusy(false); }
  };
  const pairUrl = status?.mode === 'lan' && status.url && status.code ? `${status.url}#pair=${status.code}` : null;
  const qr = pairUrl && `data:image/svg+xml,${encodeURIComponent(renderSVG(pairUrl))}`;
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <IconButton className="workspace-settings" tip="Acesso pelo celular"><Smartphone /></IconButton>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Acesso pelo celular</DialogTitle>
          <DialogDescription>Use o navegador do celular para acompanhar e controlar as sessões deste computador.</DialogDescription>
        </DialogHeader>
        {status && !status.enabled && <div className="space-y-3 text-sm">
          <label className="block space-y-1">
            <span>Conexão</span>
            <select className="block w-full rounded-md border bg-background p-2" value={mode}
              onChange={(event) => setMode(event.target.value === 'proxy' ? 'proxy' : 'lan')}>
              <option value="lan">Mesma rede local</option>
              <option value="proxy">Tailscale</option>
            </select>
          </label>
          {mode === 'lan' && <>
            {selectedAddress && status.networks.length > 1 && <label className="block space-y-1">
              <span>Rede do computador</span>
              <select className="block w-full rounded-md border bg-background p-2" value={selectedAddress}
                onChange={(event) => setAddress(event.target.value)}>
                {status.networks.map((network) => <option key={network.address} value={network.address}>{network.name} · {network.address}</option>)}
              </select>
            </label>}
            <p className="text-muted-foreground">{selectedAddress
              ? 'Use uma rede de confiança. O acesso local funciona por HTTP.'
              : 'Conecte este computador a uma rede local IPv4 para ativar o acesso.'}</p>
          </>}
        </div>}
        {status?.enabled && <div className="space-y-3 text-sm">
          {qr ? <>
            <p>No celular, conectado à mesma rede, escaneie o QR code e toque em <b>Conectar</b>.</p>
            <img className="mx-auto size-36 rounded bg-white p-2" src={qr} alt="QR code de pareamento" />
            <p>Você também pode digitar <code className="break-all">{status.url}</code> e inserir o código abaixo.</p>
          </> : <>
            <p>No computador, com o Tailscale conectado, execute o comando abaixo. No Windows, use um terminal como administrador.</p>
            <code className="block rounded-md bg-muted p-2">tailscale serve --bg http://127.0.0.1:{status.port}</code>
            <p>No celular, conectado à mesma rede Tailscale, abra o endereço HTTPS exibido e cole este código.</p>
          </>}
          <div className="flex gap-2">
            <Input aria-label="Código de pareamento" value={status.code ?? ''} readOnly className="font-mono" />
            <Button variant="outline" onClick={() => {
              if (status.code) void navigator.clipboard.writeText(status.code)
                .then(() => setCopied(true), () => setError('Selecione o código para copiá-lo.'));
            }}>{copied ? 'Copiado' : 'Copiar'}</Button>
          </div>
          <p className="text-xs text-muted-foreground">Desativar o acesso ou fechar o Meu Workspace invalida o código.</p>
        </div>}
        {error && <p role="alert" className="text-sm text-err">{error}</p>}
        <Button type="button" variant={status?.enabled ? 'outline' : 'default'}
          disabled={busy || !status || (!status.enabled && mode === 'lan' && !selectedAddress)} onClick={() => void toggle()}>
          {status?.enabled ? 'Desativar acesso' : 'Ativar acesso'}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
