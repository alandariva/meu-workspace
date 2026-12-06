// "Perfis de sessão": saved choices for new sessions, per CLI or API agent. The list (mode
// 'list') and one profile's form (mode 'edit'). A scope's default profile comes applied in
// "Nova sessão". Opened through actions.openProfiles().
import { useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Copy, Pencil, Plus, Sparkles, Star, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { EFFORTS, PERMISSION_MODES, PROVIDER_META } from '@/lib/format';
import { exampleProfiles, moveProfile, readProfiles, removeProfile, saveProfile, scopeOf, toolModeOr } from '@/lib/profiles';
import { setApp, useApp, type AppState } from '@/store/app-store';
import * as A from '@/store/actions';
import type { ApiAgent, PermissionMode, ProviderId, SessionProfile, ToolModeId } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PROVIDERS, ProviderDot } from '@/features/project/shared';
import { BypassWarning, ModelField, PickField, ProfileWarnings, ToolModeField, describeProfile, effortLabel, fieldLabel, useApiModels } from './profile-fields';

type Request = NonNullable<AppState['profilesDialog']>;

/** Every place a profile can belong to, in display order; agents since removed come last. */
function scopes(agents: ApiAgent[], list: SessionProfile[]) {
  const known = [
    ...PROVIDERS.map((id) => ({ scope: scopeOf(id), provider: id as ProviderId, name: PROVIDER_META[id].name, missing: false })),
    ...agents.map((a) => ({ scope: scopeOf('api', a.id), provider: 'api' as ProviderId, name: `${a.name} (API)`, missing: false })),
  ];
  const lost = list.filter((p) => !known.some((k) => k.scope === scopeOf(p.provider, p.agentId)));
  return [...known, ...[...new Set(lost.map((p) => scopeOf(p.provider, p.agentId)))].map((scope) => ({ scope, provider: 'api' as ProviderId, name: 'Agente de API removido', missing: true }))];
}

function IconAction({ title, onClick, children, className, disabled }: { title: string; onClick: () => void; children: React.ReactNode; className?: string; disabled?: boolean }) {
  return (
    <Button type="button" size="icon-xs" variant="ghost" title={title} aria-label={title} onClick={onClick} disabled={disabled} className={cn('text-muted-foreground', className)}>
      {children}
    </Button>
  );
}

function ProfileList({ back }: { back: Request['back'] }) {
  const saved = useApp((s) => s.settings.sessionProfiles);
  const agents = useApp((s) => s.apiAgents);
  const list = readProfiles(saved);
  const edit = (id?: string) => setApp({ profilesDialog: { mode: 'edit', id, back } });
  const remove = async (p: SessionProfile) => {
    if (await A.confirm('Excluir perfil', `Excluir o perfil "${p.name}"? As sessões já criadas não mudam.`, 'Excluir')) A.saveSessionProfiles(removeProfile(readProfiles(useApp.getState().settings.sessionProfiles), p.id));
  };
  const copy = (p: SessionProfile) => A.saveSessionProfiles(saveProfile(list, { ...p, id: crypto.randomUUID(), name: `${p.name} (cópia)`, isDefault: false }));
  const move = (id: string, step: -1 | 1) => {
    const current = readProfiles(useApp.getState().settings.sessionProfiles);
    const next = moveProfile(current, id, step);
    if (next !== current) A.saveSessionProfiles(next);
  };
  const use = (p: SessionProfile) => {
    setApp({ profilesDialog: null });
    A.openNewSession({ ...back, profileId: p.id });
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">Perfis de sessão</DialogTitle>
        <DialogDescription className="text-xs">
          Um perfil guarda o modelo, o esforço, as permissões e o modo das ferramentas de uma sessão nova, para um CLI ou um agente de API.
          O perfil marcado com a estrela é o padrão: já vem aplicado em "Nova sessão".
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto pr-1">
        {!list.length && (
          <div className="flex flex-col items-center gap-2 rounded-md border border-dashed border-border px-3 py-5 text-center text-xs text-muted-foreground">
            Nenhum perfil ainda.
            <Button type="button" size="xs" variant="outline" className="text-xs" onClick={() => A.saveSessionProfiles(exampleProfiles(() => crypto.randomUUID()))}>
              <Sparkles /> Criar exemplos (Low e Médio)
            </Button>
            <span>Low: Claude Sonnet, esforço medium, Automático, Somente Code Mode. Médio: Claude Opus 5.5, esforço medium, Automático. Dá para editar depois.</span>
          </div>
        )}
        {scopes(agents, list).map((g) => {
          const mine = list.filter((p) => scopeOf(p.provider, p.agentId) === g.scope);
          if (!mine.length) return null;
          return (
            <section key={g.scope} className="flex flex-col gap-1.5">
              <div className={cn(fieldLabel, 'flex items-center gap-1.5')}><ProviderDot provider={g.provider} className="size-1.5" />{g.name}</div>
              {mine.map((p, index) => (
                <div key={p.id} data-mw-profile={p.name} className="flex items-center gap-2.5 rounded-[10px] border border-border bg-surface-2 py-2 pr-2 pl-1.5">
                  <IconAction
                    title={p.isDefault ? 'Perfil padrão (clique para desmarcar)' : 'Usar como padrão'}
                    onClick={() => A.saveSessionProfiles(saveProfile(list, { ...p, isDefault: !p.isDefault }))}
                    className={p.isDefault ? 'text-warn' : 'text-faint'}
                  >
                    <Star className={cn(p.isDefault && 'fill-current')} />
                  </IconAction>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold text-foreground">{p.name}</div>
                    <div className="truncate text-[11.5px] text-muted-foreground" title={describeProfile(p)}>{describeProfile(p)}</div>
                  </div>
                  {mine.length > 1 && (
                    <div className="flex shrink-0 items-center">
                      <IconAction title={`Subir perfil ${p.name}`} disabled={index === 0} onClick={() => move(p.id, -1)}><ArrowUp /></IconAction>
                      <IconAction title={`Descer perfil ${p.name}`} disabled={index === mine.length - 1} onClick={() => move(p.id, 1)}><ArrowDown /></IconAction>
                    </div>
                  )}
                  {!g.missing && <Button type="button" size="xs" variant="outline" className="text-xs" onClick={() => use(p)}>Usar</Button>}
                  {!g.missing && <IconAction title="Editar" onClick={() => edit(p.id)}><Pencil /></IconAction>}
                  {!g.missing && <IconAction title="Duplicar" onClick={() => copy(p)}><Copy /></IconAction>}
                  <IconAction title="Excluir" onClick={() => remove(p)} className="hover:text-err"><Trash2 /></IconAction>
                </div>
              ))}
            </section>
          );
        })}
      </div>
      <DialogFooter className="sm:justify-between">
        <Button type="button" size="sm" variant="outline" className="text-[12.5px]" onClick={() => edit()}><Plus /> Novo perfil</Button>
        <Button type="button" size="sm" className="text-[12.5px]" onClick={() => A.closeProfiles()}>{back ? 'Voltar' : 'Fechar'}</Button>
      </DialogFooter>
    </>
  );
}

function ProfileForm({ id, back }: { id?: string; back: Request['back'] }) {
  const saved = useApp((s) => s.settings.sessionProfiles);
  const agents = useApp((s) => s.apiAgents);
  const [start] = useState<SessionProfile>(() => readProfiles(saved).find((p) => p.id === id) || {
    id: crypto.randomUUID(), name: '', provider: back?.provider || 'claude', agentId: back?.agentId,
    model: 'default', effort: 'default', permissionMode: 'ask', toolMode: 'auto', remoteControl: false,
  });
  const [draft, setDraft] = useState(start);
  const [invalid, setInvalid] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const set = (patch: Partial<SessionProfile>) => setDraft((d) => ({ ...d, ...patch }));
  const { provider } = draft;
  const agentId = draft.agentId || '';
  const agent = provider === 'api' ? agents.find((a) => a.id === agentId) : undefined;
  const apiModels = useApiModels(provider === 'api' ? agentId : null);

  const scope = scopeOf(provider, draft.agentId);
  const where = scopes(agents, []).map((g) => ({ id: g.scope, label: g.name }));
  const pickScope = (v: string) => {
    const next = (v.startsWith('api:') ? 'api' : v) as ProviderId;
    set({
      provider: next, agentId: next === 'api' ? v.slice(4) : undefined,
      model: 'default', effort: EFFORTS[next].includes(draft.effort) ? draft.effort : 'default',
      toolMode: toolModeOr(next, draft.toolMode),
    });
  };

  const done = () => (id || back ? setApp({ profilesDialog: { mode: 'list', back } }) : setApp({ profilesDialog: { mode: 'list' } }));
  const save = () => {
    if (!draft.name.trim()) { setInvalid(true); nameRef.current?.focus(); return; }
    A.saveSessionProfiles(saveProfile(readProfiles(saved), draft));
    done();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">{id ? `Editar perfil "${start.name}"` : 'Novo perfil'}</DialogTitle>
        <DialogDescription className="sr-only">Nome, provedor, modelo, esforço, permissões e ferramentas do perfil.</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-0.5">
        <div className="grid grid-cols-2 gap-2.5">
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="pf-name" className={fieldLabel}>Nome</Label>
            <Input
              id="pf-name"
              ref={nameRef}
              autoFocus={!id}
              value={draft.name}
              placeholder="Low, Revisão, Tarefa longa…"
              aria-invalid={invalid || undefined}
              onChange={(e) => { set({ name: e.target.value }); setInvalid(false); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } }}
              className="h-8 text-[12.5px] md:text-[12.5px]"
            />
          </div>
          <PickField label="Provedor" value={scope} onChange={pickScope} options={where} />
        </div>
        <div className="grid grid-cols-2 gap-2.5">
          <ModelField provider={provider} agentId={agentId} value={draft.model} onChange={(model) => set({ model })} apiModels={apiModels?.models} />
          <PickField label="Esforço de raciocínio" value={draft.effort} onChange={(effort) => set({ effort })} options={EFFORTS[provider].map((e) => ({ id: e, label: effortLabel(e) }))} />
          <PickField label="Permissões" value={draft.permissionMode} onChange={(v) => set({ permissionMode: v as PermissionMode })} options={PERMISSION_MODES} />
          <ToolModeField provider={provider} value={toolModeOr(provider, draft.toolMode)} onChange={(toolMode: ToolModeId) => set({ toolMode })} />
        </div>
        {provider === 'claude' && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={!!draft.remoteControl} onCheckedChange={(v) => set({ remoteControl: v === true })} />
            Disponibilizar no Remote Control
          </label>
        )}
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={!!draft.isDefault} onCheckedChange={(v) => set({ isDefault: v === true })} />
          Perfil padrão deste provedor: já vem aplicado em "Nova sessão"
        </label>
        <ProfileWarnings provider={provider} model={draft.model} toolMode={draft.toolMode} remoteControl={draft.remoteControl} />
        {provider === 'api' && draft.model === 'default' && agent && !agent.model && <div className="text-xs text-warn">O agente "{agent.name}" não tem modelo padrão: escolha um modelo.</div>}
        {draft.permissionMode === 'bypass' && <BypassWarning />}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" className="text-[12.5px]" onClick={done}>Cancelar</Button>
        <Button type="button" size="sm" className="text-[12.5px]" onClick={save}>Salvar perfil</Button>
      </DialogFooter>
    </>
  );
}

export function ProfilesDialog() {
  const req = useApp((s) => s.profilesDialog);
  // Keep the last request while the close animation runs.
  const last = useRef<Request | null>(null);
  if (req) last.current = req;
  const shown = req || last.current;
  return (
    <Dialog open={!!req} onOpenChange={(o) => { if (!o) A.closeProfiles(); }}>
      <DialogContent className="flex max-h-[calc(100vh-48px)] flex-col gap-4 p-5 text-[13px] sm:max-w-[640px]" onOpenAutoFocus={(e) => e.preventDefault()}>
        {shown?.mode === 'list' && <ProfileList back={shown.back} />}
        {shown?.mode === 'edit' && <ProfileForm key={shown.id || 'new'} id={shown.id} back={shown.back} />}
      </DialogContent>
    </Dialog>
  );
}
