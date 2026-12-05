// The profile row of "Nova sessão": the profiles of the chosen CLI or API agent, saving the
// current choices as one, and the way to "Perfis de sessão".
import { useState } from 'react';
import { BookmarkPlus, Settings2, Sparkles, Star, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { exampleProfiles, profilesFor, readProfiles, sameChoices, saveProfile, type SessionChoices } from '@/lib/profiles';
import { useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { NewSessionPreset, ProviderId, SessionProfile } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { describeProfile, fieldLabel } from './profile-fields';

const chip = 'inline-flex max-w-[220px] items-center gap-1 rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-[12px] text-text-2 transition-colors outline-none hover:border-border-strong hover:text-foreground focus-visible:border-ring';
const chipOn = 'border-info text-foreground shadow-[inset_0_0_0_1px_var(--info)] hover:border-info';

export function ProfilePicker({ provider, agentId, choices, picked, onApply, onClear, back }: {
  provider: ProviderId; agentId?: string; choices: SessionChoices; picked: string | null;
  onApply: (p: SessionProfile) => void; onClear: () => void; back: NewSessionPreset;
}) {
  const saved = useApp((s) => s.settings.sessionProfiles);
  const all = readProfiles(saved);
  const mine = profilesFor(all, provider, agentId);
  const active = mine.find((p) => p.id === picked && sameChoices(p, choices)) || mine.find((p) => sameChoices(p, choices));
  const [name, setName] = useState<string | null>(null); // not null: naming the profile being saved
  const [asDefault, setAsDefault] = useState(false);
  const usable = provider !== 'api' || !!agentId;
  const existing = name?.trim() ? mine.find((p) => p.name.toLowerCase() === name.trim().toLowerCase()) : undefined;

  const save = () => {
    if (!name?.trim()) return;
    const profile: SessionProfile = {
      ...choices, id: existing?.id || crypto.randomUUID(), name: name.trim(), provider, agentId,
      isDefault: asDefault || existing?.isDefault,
    };
    A.saveSessionProfiles(saveProfile(all, profile));
    onApply(profile);
    setName(null);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <div className={fieldLabel}>Perfil</div>
        <span className="flex-1" />
        <Button type="button" size="xs" variant="ghost" className="h-6 text-xs text-muted-foreground" onClick={() => A.openProfiles({ back })}>
          <Settings2 /> Gerenciar perfis
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        {mine.length > 0 && (
          <>
            <div role="radiogroup" aria-label="Perfil" className="contents">
              <button type="button" role="radio" aria-checked={!active} onClick={onClear} className={cn(chip, !active && chipOn)}>Sem perfil</button>
              {mine.map((p) => (
                <button key={p.id} type="button" role="radio" aria-checked={active?.id === p.id} title={describeProfile(p)} onClick={() => onApply(p)} className={cn(chip, active?.id === p.id && chipOn)}>
                  {p.isDefault && <Star className="size-3 shrink-0 fill-current text-warn" aria-label="padrão" />}
                  <span className="truncate">{p.name}</span>
                </button>
              ))}
            </div>
          </>
        )}
        {!mine.length && <span className="text-xs text-muted-foreground">Nenhum perfil para este agente.</span>}
        {!all.length && provider === 'claude' && (
          <Button type="button" size="xs" variant="ghost" className="h-6 text-xs text-muted-foreground" onClick={() => A.saveSessionProfiles(exampleProfiles(() => crypto.randomUUID()))}>
            <Sparkles /> Criar exemplos (Low e Médio)
          </Button>
        )}
        {name === null && !active && usable && (
          <Button type="button" size="xs" variant="ghost" className="h-6 text-xs text-muted-foreground" title="Guarda o modelo, o esforço, as permissões e as ferramentas escolhidos abaixo" onClick={() => { setName(''); setAsDefault(false); }}>
            <BookmarkPlus /> Salvar como perfil
          </Button>
        )}
      </div>
      {active && <div className="truncate text-xs text-muted-foreground">{describeProfile(active)}</div>}
      {name !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            autoFocus
            aria-label="Nome do perfil"
            value={name}
            placeholder="Nome do perfil"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); save(); }
              else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setName(null); }
            }}
            className="h-7 w-44 text-xs md:text-xs"
          />
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <Checkbox checked={asDefault} onCheckedChange={(v) => setAsDefault(v === true)} /> padrão
          </label>
          <Button type="button" size="xs" className="text-xs" disabled={!name.trim()} onClick={save}>{existing ? `Substituir "${existing.name}"` : 'Salvar'}</Button>
          <Button type="button" size="icon-xs" variant="ghost" title="Cancelar" aria-label="Cancelar" onClick={() => setName(null)}><X /></Button>
        </div>
      )}
    </div>
  );
}
