import { Checkbox } from '@/components/ui/checkbox';
import { readProfiles } from '@/lib/profiles';
import { useApp } from '@/store/app-store';
import type { DelegationTargets, SessionMeta } from '@/store/types';
import defaultPersonas from '../../../../main/default-personas.json';

export { defaultPersonas };
export const DEFAULT_TARGETS: DelegationTargets = { personas: 'all', agents: [] };

export function useAgentChoices() {
  const providers = useApp((s) => s.providers);
  const apiAgents = useApp((s) => s.apiAgents);
  const profiles = useApp((s) => s.settings.sessionProfiles);
  const clis = [
    { id: 'claude', name: 'Claude Code' },
    { id: 'codex', name: 'Codex' },
    { id: 'gemini', name: 'Gemini CLI' },
  ] as const;
  return [
    ...readProfiles(profiles).map((p) => {
      const agent = p.provider === 'api' ? apiAgents.find((a) => a.id === p.agentId)?.name : clis.find((a) => a.id === p.provider)?.name;
      return { id: `profile:${p.id}`, name: `${p.name} · ${agent || p.provider} (perfil)` };
    }),
    ...clis.filter((a) => providers?.[a.id]?.installed).map((a) => ({ ...a })),
    ...apiAgents.map((a) => ({ id: `api:${a.id}`, name: a.name })),
    // Always available: the user answers it (src/main/providers/manual.js).
    { id: 'manual', name: 'Manual (você responde)' },
  ];
}

export function initialTargets(meta: SessionMeta, choices: { id: string }[]): DelegationTargets {
  return meta.delegationTargets ?? { personas: [], agents: choices.filter((a) => !a.id.startsWith('profile:') && a.id !== 'manual').map((a) => a.id) };
}

function toggle(ids: string[], id: string, checked: boolean) {
  return checked ? [...ids, id] : ids.filter((item) => item !== id);
}

function Option({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <label className="flex cursor-pointer items-center gap-2 text-xs">
    <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} />
    <span>{label}</span>
  </label>;
}

export function DelegationFields({ value, onChange }: { value: DelegationTargets; onChange: (value: DelegationTargets) => void }) {
  const personas = useApp((s) => s.settings.agentPersonas) ?? defaultPersonas;
  const agents = useAgentChoices();
  const selected = value.personas === 'all' ? personas.map((p) => p.id) : value.personas;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <fieldset className="min-w-0 space-y-2">
        <legend className="mb-2 text-xs font-medium">Personas disponíveis</legend>
        <Option label="Todas, inclusive novas personas" checked={value.personas === 'all'} onChange={(checked) => onChange({ ...value, personas: checked ? 'all' : [] })} />
        <div className="max-h-36 space-y-2 overflow-y-auto">
          {personas.map((p) => <Option key={p.id} label={p.name} checked={selected.includes(p.id)}
            onChange={(checked) => onChange({ ...value, personas: toggle(selected, p.id, checked) })} />)}
        </div>
      </fieldset>
      <fieldset className="min-w-0 space-y-2">
        <legend className="mb-2 text-xs font-medium">Agentes avulsos e perfis</legend>
        <div className="max-h-36 space-y-2 overflow-y-auto">
          {agents.map((a) => <Option key={a.id} label={a.name} checked={value.agents.includes(a.id)}
            onChange={(checked) => onChange({ ...value, agents: toggle(value.agents, a.id, checked) })} />)}
          {!agents.length && <p className="text-xs text-muted-foreground">Nenhum agente ou perfil disponível.</p>}
        </div>
      </fieldset>
    </div>
  );
}
