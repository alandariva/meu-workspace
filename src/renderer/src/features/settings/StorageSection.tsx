import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { api } from '@/store/api';
import { setApp, useApp } from '@/store/app-store';
import { flushSnapshots, forgetToolDetails } from '@/store/actions';
import type { LogRetentionDays, StorageKind, StoragePlan, StorageUsage } from '@/store/types';
import { SettingGroup, SettingRow } from './settings-ui';

const CLEANUP = {
  logs: { label: 'Logs antigos', description: 'Apaga o tráfego bruto de sessões inativas. As conversas continuam disponíveis.' },
  details: { label: 'Detalhes de ferramentas', description: 'Remove as saídas completas e os resultados estruturados. Mantém mensagens, comandos, status e prévias.' },
  search: { label: 'Índice de busca', description: 'Libera o cache da busca. O índice será reconstruído quando a busca for usada novamente.' },
};

const TOTALS = {
  transcripts: 'Transcrições', logs: 'Logs', details: 'Detalhes de ferramentas', search: 'Índice de busca', attachments: 'Anexos',
};
const LOG_AGES = [7, 30, 90];

const decimal = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
function formatSize(bytes: number) {
  if (bytes >= 1e9) return `${decimal.format(bytes / 1e9)} GB`;
  if (bytes >= 1e6) return `${decimal.format(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${decimal.format(bytes / 1e3)} KB`;
  return `${bytes} B`;
}

export function StorageSection() {
  const retention = useApp((st) => st.settings.logRetentionDays ?? 7);
  const [usage, setUsage] = useState<StorageUsage>();
  const [kind, setKind] = useState<StorageKind>('logs');
  const [days, setDays] = useState(30);
  const [sessionId, setSession] = useState('all');
  const [plan, setPlan] = useState<StoragePlan>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    api.storageUsage().then(
      (value) => { if (live) setUsage(value); },
      (e: Error) => { if (live) setError(e.message); },
    );
    return () => { live = false; };
  }, []);

  async function run(action: () => Promise<void>) {
    setPending(true);
    setError('');
    setNotice('');
    try { await action(); } catch (e) { setError((e as Error).message); }
    finally { setPending(false); }
  }

  function resetPlan() {
    setPlan(undefined);
    setNotice('');
    setError('');
  }

  async function preview() {
    setPlan(undefined);
    if (kind === 'details') await flushSnapshots();
    setPlan(await api.storagePlan({ kind, days, sessionId: kind !== 'search' && sessionId !== 'all' ? sessionId : undefined }));
  }

  async function clean(token: string) {
    setPlan(undefined);
    const result = await api.storageClean(token);
    forgetToolDetails(result.details);
    const processed = result.count === 1 ? '1 item processado.' : `${result.count} itens processados.`;
    setNotice(`${formatSize(result.bytes)} liberados. ${processed}${result.skipped ? ` Itens alterados ou ativos foram preservados (${result.skipped}).` : ''}`);
    if (result.errors.length) setError(result.errors.join('\n'));
    setUsage(await api.storageUsage());
  }

  return (
    <>
      <SettingGroup title="Uso em disco" ids={['storage-usage']} action={
        <Button size="xs" variant="ghost" disabled={pending} onClick={() => void run(async () => setUsage(await api.storageUsage()))}>Atualizar</Button>
      }>
        <SettingRow id="storage-usage" title="Dados do Meu Workspace" description={<span className="break-all">{usage?.path || 'Calculando o espaço em disco…'}</span>} layout="stacked">
          {usage && (
            <>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-md border border-border px-3 py-2.5 text-xs">
                {Object.entries(usage.totals).map(([key, bytes]) => (
                  <div key={key} className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">{TOTALS[key as keyof typeof TOTALS]}</dt>
                    <dd className="whitespace-nowrap tabular-nums">{formatSize(bytes)}</dd>
                  </div>
                ))}
              </dl>
              {usage.sessions.length > 0 && (
                <table className="mt-4 w-full table-fixed text-left text-xs">
                  <thead className="text-muted-foreground">
                    <tr><th scope="col" className="w-1/2">Maiores sessões</th><th scope="col">Transcrição</th><th scope="col">Logs</th><th scope="col">Detalhes</th></tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {usage.sessions.slice(0, 5).map((row) => (
                      <tr key={row.id}>
                        <th scope="row" className="truncate py-2 pr-2 font-normal" title={row.title}>{row.title}</th>
                        <td className="tabular-nums">{formatSize(row.transcript)}</td>
                        <td className="tabular-nums">{formatSize(row.logs)}</td>
                        <td className="tabular-nums">{formatSize(row.details)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Limpeza" ids={['storage-cleanup', 'storage-retention']}>
        <SettingRow id="storage-cleanup" title="Limpeza manual" description={CLEANUP[kind].description} layout="stacked">
          <div className="flex flex-wrap items-center gap-2">
            <Select value={kind} disabled={pending} onValueChange={(v) => { setKind(v as StorageKind); resetPlan(); }}>
              <SelectTrigger size="sm" aria-label="Dados para limpar"><SelectValue /></SelectTrigger>
              <SelectContent>{Object.entries(CLEANUP).map(([id, option]) => <SelectItem key={id} value={id}>{option.label}</SelectItem>)}</SelectContent>
            </Select>
            {kind === 'logs' && (
              <Select value={String(days)} disabled={pending} onValueChange={(v) => { setDays(Number(v)); resetPlan(); }}>
                <SelectTrigger size="sm" aria-label="Idade dos logs"><SelectValue /></SelectTrigger>
                <SelectContent>{LOG_AGES.map((n) => <SelectItem key={n} value={String(n)}>Mais de {n} dias</SelectItem>)}</SelectContent>
              </Select>
            )}
            {kind !== 'search' && (
              <Select value={sessionId} disabled={pending} onValueChange={(v) => { setSession(v); resetPlan(); }}>
                <SelectTrigger size="sm" className="max-w-52" aria-label="Sessão para limpar"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todas as sessões</SelectItem>
                  {usage?.sessions.map((s) => <SelectItem key={s.id} value={s.id} disabled={s.busy}>{s.title}</SelectItem>)}
                </SelectContent>
              </Select>
            )}
            <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(preview)}>Calcular espaço</Button>
          </div>
          {plan && (
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-border p-3 text-xs" role="status">
              <span className="mr-auto">
                {plan.count ? `${formatSize(plan.bytes)} estimados em ${plan.count === 1 ? '1 item' : `${plan.count} itens`}.` : 'Nenhum item elegível para esta limpeza.'}
                {plan.skipped > 0 && ` Sessões em atividade ou indisponíveis foram ignoradas (${plan.skipped}).`}
              </span>
              <Button size="xs" variant="ghost" onClick={resetPlan}>Cancelar</Button>
              <Button size="xs" variant="destructive" disabled={!plan.count || pending} onClick={() => void run(() => clean(plan.token))}>Limpar agora</Button>
              {plan.items.length > 0 && (
                <ul className="max-h-32 w-full overflow-auto border-t border-border pt-1">
                  {plan.items.map((item) => (
                    <li key={item.id} className="flex justify-between gap-2 py-1 text-muted-foreground">
                      <span className="truncate" title={item.title}>{item.title}</span>
                      <span className="shrink-0 tabular-nums">{formatSize(item.bytes)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </SettingRow>
        <SettingRow id="storage-retention" title="Retenção automática de logs" description="A limpeza roda na abertura do app e a cada hora, em sessões inativas.">
          <Select value={String(retention)} disabled={pending} onValueChange={(v) => void run(async () => {
            const settings = await api.setSettings({ logRetentionDays: Number(v) as LogRetentionDays });
            setApp((st) => ({ settings: { ...st.settings, logRetentionDays: settings.logRetentionDays } }));
          })}>
            <SelectTrigger size="sm" aria-label="Retenção automática de logs"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="0">Desativada</SelectItem>
              {LOG_AGES.map((n) => <SelectItem key={n} value={String(n)}>Manter por {n} dias</SelectItem>)}
            </SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>
      {pending && <p role="status" className="text-xs text-muted-foreground">Processando…</p>}
      {notice && <p role="status" className="text-xs">{notice}</p>}
      {error && <p role="alert" className="whitespace-pre-wrap text-xs text-destructive">{error}</p>}
    </>
  );
}
