// Configurações → Agentes: whether Claude and Codex sessions get the tools to delegate tasks to
// other agents (src/main/orchestrator.js) and how many of those may run at a time per session.
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { SettingGroup, SettingRow } from './settings-ui';
import { PersonasSettings } from '@/features/delegation/PersonasSettings';

const MAX_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8];

export function AgentsSection() {
  const o = useApp((st) => st.settings.orchestration);
  const enabled = o?.enabled !== false;
  const max = Math.min(8, Math.max(1, Math.round(Number(o?.maxWorkers) || 3)));
  return (
    <>
      <SettingGroup title="Delegação" ids={['agents-delegation', 'agents-max']}>
        <SettingRow
          id="agents-delegation"
          title="Permitir que agentes deleguem a outros agentes"
          description="Sessões do Claude, Codex e agentes de API podem delegar a personas, perfis ou agentes habilitados na sessão. Cada tarefa delegada aparece na barra lateral."
        >
          <Switch checked={enabled} onCheckedChange={(on) => void A.setOrchestration({ enabled: on })} aria-label="Permitir que agentes deleguem a outros agentes" />
        </SettingRow>
        <SettingRow
          id="agents-max"
          title="Agentes delegados ativos por sessão"
          description="Quantos podem trabalhar ao mesmo tempo para a mesma sessão. Pedidos além disso são recusados até um deles terminar."
        >
          <Select value={String(max)} disabled={!enabled} onValueChange={(v) => void A.setOrchestration({ maxWorkers: Number(v) })}>
            <SelectTrigger size="sm" aria-label="Agentes delegados ativos por sessão"><SelectValue /></SelectTrigger>
            <SelectContent>{MAX_OPTIONS.map((n) => <SelectItem key={n} value={String(n)}>{n === 1 ? '1 agente' : `${n} agentes`}</SelectItem>)}</SelectContent>
          </Select>
        </SettingRow>
      </SettingGroup>
      <p className="text-xs leading-relaxed text-muted-foreground">
        Cada agente delegado consome a cota da assinatura do provedor dele, como uma sessão aberta por você; vários em paralelo gastam a cota mais rápido.
        As mudanças valem para as sessões iniciadas depois delas; nas que já estão abertas, desligar a delegação faz as ferramentas recusarem novos pedidos.
      </p>
      <PersonasSettings />
    </>
  );
}
