// Fields shared by "Nova sessão" and "Perfis de sessão": model (with ids typed by hand), tool
// execution mode, the one-line description of a profile and its warnings.
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Info, List } from 'lucide-react';
import { cn } from '@/lib/utils';
import { DEFAULT_MODELS, PERMISSION_MODES } from '@/lib/format';
import { profileWarnings, readProfiles, toolModesFor } from '@/lib/profiles';
import { TOOL_MODE_HINT, TOOL_MODE_LABEL } from '@/lib/toolmode';
import { api } from '@/store/api';
import { sessions, useApp } from '@/store/app-store';
import type { ApiModel, ProviderId, ProviderModel, SessionProfile, ToolModeId } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

export const fieldLabel = 'text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase';

const TYPED = '__typed__';

/** Full ids offered besides the CLI's aliases; any other can be typed. */
const CLAUDE_IDS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-haiku-5-5'];

export function modelName(provider: ProviderId, id: string) {
  if (id === 'default') return 'Modelo padrão';
  const known = DEFAULT_MODELS[provider]?.find((m) => m.id === id);
  if (known) return known.label;
  const claude = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)-(\d{1,2})$/.exec(id);
  return claude ? `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}.${claude[3]}` : id;
}

export const effortLabel = (e: string) => (e === 'default' ? 'padrão' : e);

/** "Sonnet · esforço medium · Automático · Somente Code Mode". */
export function describeProfile(p: SessionProfile) {
  return [
    modelName(p.provider, p.model),
    p.effort === 'default' ? null : `esforço ${p.effort}`,
    PERMISSION_MODES.find((m) => m.id === p.permissionMode)?.label,
    p.toolMode && p.toolMode !== 'auto' ? TOOL_MODE_LABEL[p.toolMode] : null,
    p.remoteControl ? 'Remote Control' : null,
  ].filter(Boolean).join(' · ');
}

/** An API agent's model list, fetched from its API when the agent is picked. */
export function useApiModels(agentId: string | null) {
  const [got, setGot] = useState<{ agentId: string; models: ApiModel[]; error?: string } | null>(null);
  useEffect(() => {
    if (!agentId || got?.agentId === agentId) return;
    let live = true;
    api.apiAgentModels({ id: agentId })
      .then((models) => { if (live) setGot({ agentId, models }); })
      .catch((e) => { if (live) setGot({ agentId, models: [], error: e?.message || String(e) }); });
    return () => { live = false; };
  }, [agentId, got?.agentId]);
  return got && got.agentId === agentId ? got : null;
}

/** Aliases, then what is known from the API, running sessions and saved profiles. */
export function useModelOptions(provider: ProviderId, agentId: string, current: string, apiModels?: ApiModel[], catalog?: ProviderModel[]) {
  const agent = useApp((s) => (provider === 'api' ? s.apiAgents.find((a) => a.id === agentId) || null : null));
  const metas = useApp((s) => s.metas);
  const saved = useApp((s) => s.settings.sessionProfiles);
  return useMemo(() => {
    const out = new Map<string, string>();
    const add = (id: string | null | undefined, label?: string) => { if (id && !out.has(id)) out.set(id, label || (modelName(provider, id) === id ? id : `${modelName(provider, id)} · ${id}`)); };
    if (provider === 'api') {
      add('default', agent?.model ? `Padrão do agente (${agent.model})` : 'Padrão do agente');
      for (const m of apiModels || []) if (m.id !== agent?.model) add(m.id, m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id);
    } else {
      for (const m of DEFAULT_MODELS[provider]) add(m.id, m.label);
      for (const m of catalog || []) { add(m.id, m.label); add(m.resolved); }
      if (provider === 'claude') for (const id of CLAUDE_IDS) add(id);
      for (const s of sessions.values()) if (s.meta.provider === provider) for (const m of s.info.models || []) add(m.id, m.label);
      for (const m of metas) if (m.provider === provider) add(m.model);
      for (const p of readProfiles(saved)) if (p.provider === provider) add(p.model);
    }
    add(current);
    return [...out].map(([id, label]) => ({ id, label }));
  }, [provider, agent, current, apiModels, catalog, metas, saved]);
}

export function ModelField({ provider, agentId, value, onChange, apiModels }: {
  provider: ProviderId; agentId: string; value: string; onChange: (model: string) => void; apiModels?: ApiModel[];
}) {
  const options = useModelOptions(provider, agentId, value, apiModels);
  const [typing, setTyping] = useState<ProviderId | null>(null);
  const typed = typing === provider;
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label className={fieldLabel}>Modelo</Label>
      {typed ? (
        <div className="flex gap-1">
          <Input
            autoFocus
            aria-label="Nome do modelo"
            value={value === 'default' ? '' : value}
            spellCheck={false}
            placeholder={provider === 'claude' ? 'claude-opus-5-5' : 'nome do modelo'}
            onChange={(e) => onChange(e.target.value.trim() || 'default')}
            className="h-8 min-w-0 font-mono text-xs md:text-xs"
          />
          <Button type="button" size="icon-sm" variant="outline" title="Escolher da lista" aria-label="Escolher da lista" onClick={() => setTyping(null)}><List /></Button>
        </div>
      ) : (
        <Select value={value} onValueChange={(v) => (v === TYPED ? setTyping(provider) : onChange(v))}>
          <SelectTrigger size="sm" aria-label="Modelo" className="w-full text-[12.5px]"><SelectValue /></SelectTrigger>
          <SelectContent className="max-h-72">
            {options.map((m) => <SelectItem key={m.id} value={m.id} className="text-[12.5px]">{m.label}</SelectItem>)}
            <SelectItem value={TYPED} className="text-[12.5px] text-muted-foreground">Outro modelo…</SelectItem>
          </SelectContent>
        </Select>
      )}
    </div>
  );
}

export function PickField({ label, value, onChange, options, title }: {
  label: string; value: string; onChange: (v: string) => void; options: { id: string; label: string }[]; title?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5" title={title}>
      <Label className={fieldLabel}>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger size="sm" aria-label={label} className="w-full text-[12.5px]"><SelectValue /></SelectTrigger>
        <SelectContent className="max-h-72">
          {options.map((o) => <SelectItem key={o.id} value={o.id} className="text-[12.5px]">{o.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Only for providers with tool execution modes (Claude Code, Codex, API agents). */
export function ToolModeField({ provider, value, onChange }: { provider: ProviderId; value: ToolModeId; onChange: (m: ToolModeId) => void }) {
  const modes = toolModesFor(provider);
  if (!modes.length) return null;
  return (
    <PickField
      label="Ferramentas"
      title={TOOL_MODE_HINT[value]}
      value={value}
      onChange={(v) => onChange(v as ToolModeId)}
      options={modes.map((m) => ({ id: m, label: TOOL_MODE_LABEL[m] }))}
    />
  );
}

export function ProfileWarnings(props: Parameters<typeof profileWarnings>[0]) {
  return (
    <>
      {profileWarnings(props).map((w) => (
        <div key={w.text} className={cn('flex items-start gap-2 text-xs', w.level === 'warn' ? 'text-warn' : 'text-muted-foreground')}>
          {w.level === 'warn' ? <AlertTriangle className="mt-px size-3.5 shrink-0" /> : <Info className="mt-px size-3.5 shrink-0" />}
          {w.text}
        </div>
      ))}
    </>
  );
}

export function BypassWarning() {
  return (
    <div className="flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2 text-xs text-warn">
      <AlertTriangle className="mt-px size-3.5 shrink-0" />
      Sem restrições: o agente executa comandos e edita arquivos sem pedir permissão. Use só em pastas descartáveis.
    </div>
  );
}
