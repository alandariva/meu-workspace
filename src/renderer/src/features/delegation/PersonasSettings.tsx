import { useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/store/api';
import { setApp, useApp } from '@/store/app-store';
import type { AgentPersona } from '@/store/types';
import { defaultPersonas, useAgentChoices } from './DelegationFields';
import { PersonaModelFields } from './PersonaModelFields';

export function PersonasSettings() {
  const personas: AgentPersona[] = useApp((s) => s.settings.agentPersonas) ?? defaultPersonas;
  const choices = useAgentChoices();
  const [draft, setDraft] = useState<AgentPersona | null>(null);
  const [busy, setBusy] = useState(false);

  async function save(next: AgentPersona[]) {
    setBusy(true);
    try {
      const settings = await api.setSettings({ agentPersonas: next });
      setApp((state) => ({ settings: { ...state.settings, agentPersonas: settings.agentPersonas } }));
      setDraft(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft || !draft.name.trim()) return;
    const persona = { ...draft, name: draft.name.trim(), description: draft.description.trim(), instructions: draft.instructions?.trim() || undefined };
    void save(personas.some((p) => p.id === persona.id)
      ? personas.map((p) => p.id === persona.id ? persona : p)
      : [...personas, persona]);
  }

  function move(index: number, offset: -1 | 1) {
    const destination = index + offset;
    if (destination < 0 || destination >= personas.length) return;
    const next = [...personas];
    [next[index], next[destination]] = [next[destination], next[index]];
    void save(next);
  }

  return (
    <section className="space-y-3 border-t border-border pt-4" aria-label="Personas">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-medium">Personas</h3>
        <Button type="button" variant="outline" size="sm" disabled={busy || !!draft} onClick={() => setDraft({
          id: crypto.randomUUID(), name: '', description: '', target: 'parent', readOnly: false,
        })}>Nova persona</Button>
      </div>
      {personas.map((persona, index) => (
        <div key={persona.id} className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
          <div className="min-w-0">
            <p className="break-words text-sm">{persona.name}</p>
            <p className="break-words text-xs text-muted-foreground">{persona.description}</p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button type="button" variant="ghost" size="icon-sm" disabled={busy || !!draft || index === 0}
              title={`Subir ${persona.name}`} aria-label={`Subir ${persona.name}`} onClick={() => move(index, -1)}><ArrowUp /></Button>
            <Button type="button" variant="ghost" size="icon-sm" disabled={busy || !!draft || index === personas.length - 1}
              title={`Descer ${persona.name}`} aria-label={`Descer ${persona.name}`} onClick={() => move(index, 1)}><ArrowDown /></Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy || !!draft} onClick={() => setDraft(persona)}>Editar</Button>
          </div>
        </div>
      ))}
      {draft && (
        <form onSubmit={submit} className="space-y-3 rounded-md border border-border p-3">
          <label className="block space-y-1 text-xs">Nome
            <Input value={draft.name} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </label>
          <label className="block space-y-1 text-xs">Quando usar
            <Input value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </label>
          <label className="block space-y-1 text-xs">Instruções adicionais (opcional)
            <Textarea value={draft.instructions ?? ''} rows={4} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} />
          </label>
          <label className="block space-y-1 text-xs">Agente ou perfil
            <select className="block h-8 w-full rounded-md border border-input bg-background px-2" value={draft.target} onChange={(e) => setDraft({ ...draft, target: e.target.value })}>
              <option value="parent">Mesmo agente da sessão</option>
              {choices.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              {draft.target !== 'parent' && !choices.some((a) => a.id === draft.target) && <option value={draft.target}>Agente ou perfil indisponível</option>}
            </select>
          </label>
          {!draft.target.startsWith('profile:') && draft.target !== 'manual' && (
            <PersonaModelFields draft={draft} onChange={(changes) => setDraft({ ...draft, ...changes })} />
          )}
          {draft.target !== 'manual' && <label className="flex items-center gap-2 text-xs">
            <Checkbox checked={draft.readOnly} onCheckedChange={(v) => setDraft({ ...draft, readOnly: v === true })} />
            Usar modo plano para revisão sem edições
          </label>}
          <div className="flex flex-wrap justify-end gap-2">
            {personas.some((p) => p.id === draft.id) && <Button type="button" variant="ghost" size="sm" disabled={busy}
              onClick={() => void save(personas.filter((p) => p.id !== draft.id))}>Excluir</Button>}
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setDraft(null)}>Cancelar</Button>
            <Button type="submit" size="sm" disabled={busy}>Salvar persona</Button>
          </div>
        </form>
      )}
    </section>
  );
}
