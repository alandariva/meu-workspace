import { useEffect, useId, useState } from 'react';
import { Input } from '@/components/ui/input';
import { useApiModels, useModelOptions } from '@/features/dialogs/profile-fields';
import { EFFORTS } from '@/lib/format';
import { api } from '@/store/api';
import type { AgentPersona, ProviderModel } from '@/store/types';

function SuggestionsField({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: { id: string; label?: string }[];
  onChange: (value: string) => void;
}) {
  const id = useId();
  return (
    <label className="block min-w-0 space-y-1 text-xs">
      {label}
      <Input list={id} value={value} onChange={(e) => onChange(e.target.value)}
        placeholder="Padrão do agente" autoComplete="off" spellCheck={false} />
      <datalist id={id}>
        {options.map((option) => <option key={option.id} value={option.id} label={option.label} />)}
      </datalist>
    </label>
  );
}

export function PersonaModelFields({ draft, onChange }: {
  draft: AgentPersona;
  onChange: (changes: Pick<AgentPersona, 'model' | 'effort'>) => void;
}) {
  const target = draft.target;
  const provider = target === 'claude' || target === 'codex' || target === 'gemini' ? target : 'api';
  const agentId = target.startsWith('api:') ? target.slice(4) : '';
  const apiModels = useApiModels(agentId || null);
  const [catalog, setCatalog] = useState<{ provider: 'claude' | 'codex'; models: ProviderModel[] } | null>(null);

  useEffect(() => {
    if (provider !== 'claude' && provider !== 'codex') return;
    let active = true;
    api.getProviderModels(provider)
      .then((models) => { if (active) setCatalog({ provider, models }); })
      .catch(() => { if (active) setCatalog(null); });
    return () => { active = false; };
  }, [provider]);

  const models = catalog?.provider === provider ? catalog.models : undefined;
  const modelOptions = useModelOptions(provider, agentId, '', apiModels?.models, models);
  const model = draft.model?.trim().toLowerCase() || 'default';
  const match = model === 'default'
    ? models?.find((option) => option.isDefault)
    : models?.find((option) => [option.id, option.resolved, option.label].some((name) => name?.toLowerCase() === model));
  const efforts = target === 'parent'
    ? EFFORTS.claude.filter((effort) => EFFORTS.codex.includes(effort) && EFFORTS.api.includes(effort))
    : match?.efforts.length ? ['default', ...match.efforts] : EFFORTS[provider];

  return (
    <div className="grid grid-cols-2 gap-2">
      <SuggestionsField label="Modelo" value={draft.model || ''}
        options={target === 'parent' ? [{ id: 'default', label: 'Padrão do agente da sessão' }] : modelOptions}
        onChange={(value) => onChange({ model: value })} />
      <SuggestionsField label="Esforço de raciocínio" value={draft.effort || ''}
        options={[...new Set(efforts)].map((id) => ({ id, label: id === 'default' ? 'Padrão do agente' : undefined }))}
        onChange={(value) => onChange({ effort: value })} />
      {target === 'parent' && <p className="col-span-2 text-xs text-muted-foreground">Escolha um agente para ver sugestões específicas de modelo.</p>}
    </div>
  );
}
