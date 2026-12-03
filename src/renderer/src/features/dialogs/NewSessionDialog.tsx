// "Nova sessão": choose the CLI (subscription), the folder (or a project), model, reasoning
// effort, permission mode and, for Claude, Remote Control — or an API agent (OpenAI / Anthropic /
// Ollama with an API key) instead of a CLI. Opened through actions.openNewSession().
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Folder, FolderSearch, Loader2, Plus, Settings2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { API_KIND_META, DEFAULT_MODELS, EFFORTS, PERMISSION_MODES, PROVIDER_META, basename } from '@/lib/format';
import { folderKey, projectFor } from '@/lib/projects.js';
import { api } from '@/store/api';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { ApiModel, CliId, PermissionMode, ProviderId, Providers } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { PROVIDERS, ProviderDot } from '@/features/project/shared';

const OTHER = '__other__';

type Preset = { provider?: ProviderId; cwd?: string; agentId?: string };

const fieldLabel = 'text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase';
const hintCls = 'text-xs text-muted-foreground [&_code]:rounded [&_code]:bg-surface-3 [&_code]:px-1 [&_code]:font-mono [&_code]:text-[11.5px] [&_code]:text-text-2';

function providerLine(p: Providers[CliId] | undefined) {
  if (!p) return { text: 'verificando…', cls: 'text-muted-foreground' };
  if (!p.installed) return { text: 'não instalado', cls: 'text-err' };
  if (p.auth?.loggedIn === false) return { text: 'não logado', cls: 'text-warn' };
  return { text: p.auth?.plan ? `logado · ${p.auth.plan}` : p.auth?.method ? `logado · ${p.auth.method}` : 'pronto', cls: 'text-ok' };
}

function NewSessionForm({ preset }: { preset: Preset }) {
  const providers = useApp((s) => s.providers);
  const settings = useApp((s) => s.settings);
  const projects = useApp((s) => s.projects);
  const apiAgents = useApp((s) => s.apiAgents);
  const firstReady = PROVIDERS.find((id) => providers?.[id]?.installed) || 'claude';

  const presetAgent = preset.agentId && apiAgents.some((a) => a.id === preset.agentId) ? preset.agentId : apiAgents[0]?.id || '';
  const [provider, setProvider] = useState<ProviderId>(preset.provider === 'api' && !presetAgent ? firstReady : preset.provider || firstReady);
  const [agentId, setAgentId] = useState(presetAgent);
  const [apiModels, setApiModels] = useState<{ agentId: string; models: ApiModel[]; error?: string } | null>(null);
  const [cwd, setCwdState] = useState(preset.cwd || settings.defaultCwd || '');
  const [model, setModel] = useState('default');
  const [effort, setEffort] = useState('default');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');
  const [addProject, setAddProject] = useState(true);
  const [remoteControl, setRemoteControl] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const cwdRef = useRef<HTMLInputElement>(null);

  const folder = cwd.trim();
  const proj = useMemo(() => (folder ? projectFor(folder, projects) : null), [folder, projects]);
  const subOf = proj && folderKey(proj.path) !== folderKey(folder) ? proj : null;
  const recent = (settings.recentFolders || []).slice(0, 8);
  const p = provider === 'api' ? undefined : providers?.[provider];
  const agent = provider === 'api' ? apiAgents.find((a) => a.id === agentId) || null : null;

  // API agents: their model list comes from the API (fetched when the agent is picked).
  useEffect(() => {
    if (provider !== 'api' || !agentId || apiModels?.agentId === agentId) return;
    let live = true;
    api.apiAgentModels({ id: agentId })
      .then((models) => { if (live) setApiModels({ agentId, models }); })
      .catch((e) => { if (live) setApiModels({ agentId, models: [], error: e?.message || String(e) }); });
    return () => { live = false; };
  }, [provider, agentId, apiModels?.agentId]);
  const modelOptions = provider === 'api'
    ? [
      { id: 'default', label: agent?.model ? `Padrão do agente (${agent.model})` : 'Padrão do agente' },
      ...(apiModels?.agentId === agentId ? apiModels.models.filter((m) => m.id !== agent?.model).map((m) => ({ id: m.id, label: m.label && m.label !== m.id ? `${m.label} · ${m.id}` : m.id })) : []),
    ]
    : DEFAULT_MODELS[provider];

  const setCwd = (f: string) => { setCwdState(f); setInvalid(false); };
  const pickProvider = (id: ProviderId) => { setProvider(id); setModel('default'); setEffort('default'); setError(null); };
  const pickAgent = (id: string) => { pickProvider('api'); setAgentId(id); };
  const newAgent = () => { setApp({ newSession: null, apiAgentDialog: { mode: 'edit', back: 'newSession', cwd: folder || undefined } }); };
  const choose = async () => {
    const f = await api.pickFolder(folder || undefined);
    if (f) setCwd(f);
  };

  const create = async () => {
    if (!folder) { setInvalid(true); cwdRef.current?.focus(); return; }
    if (provider === 'api' && !agent) { setError('Escolha um agente de API (ou crie um).'); return; }
    if (provider === 'api' && model === 'default' && !agent?.model) { setError(`O agente "${agent?.name}" não tem modelo padrão: escolha um modelo.`); return; }
    setBusy(true);
    setError(null);
    try {
      await A.createSession({
        provider, cwd: folder, model, effort, permissionMode, addProject,
        ...(provider === 'claude' ? { remoteControl } : {}),
        ...(provider === 'api' ? { agentId } : {}),
      });
    } catch (e: any) {
      setBusy(false);
      setError(e?.message || String(e));
    }
  };

  let authHint: React.ReactNode = null;
  if (p && !p.installed) authHint = <>Instale o CLI: <code>{p.installHint}</code> e depois faça login com <code>{p.loginHint}</code>.</>;
  else if (p && p.auth?.loggedIn === false) authHint = <>Faça login no terminal: <code>{p.loginHint}</code>.</>;
  else if (provider === 'codex') authHint = 'A lista completa de modelos do Codex aparece no seletor depois que a sessão inicia.';
  else if (provider === 'gemini') authHint = 'Integração experimental: usa o modo headless (stream-json) do Gemini CLI, um processo por mensagem.';
  else if (agent) {
    authHint = agent.kind === 'ollama'
      ? <>Modelo local via Ollama ({agent.baseUrl || 'localhost:11434'}). O app roda o agente: ler, buscar e editar arquivos e rodar comandos na pasta, pedindo permissão conforme o modo.</>
      : <>Usa a API da {API_KIND_META[agent.kind]?.name} com a chave do agente: <b className="font-medium text-text-2">cobrança por token</b>, não pela assinatura. O app roda o agente: ler, buscar e editar arquivos e rodar comandos na pasta, pedindo permissão conforme o modo.</>;
    if (apiModels?.agentId === agentId && apiModels.error) authHint = <>{authHint} <span className="text-warn">Não foi possível listar os modelos: {apiModels.error}</span></>;
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">Nova sessão</DialogTitle>
        <DialogDescription className="sr-only">Escolha o agente, a pasta de trabalho e as opções da nova sessão.</DialogDescription>
      </DialogHeader>

      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto pr-1">
        {/* agent / subscription */}
        <div className="flex flex-col gap-1.5">
          <div className={fieldLabel}>Assinatura (CLI)</div>
          <div role="radiogroup" aria-label="Agente" className="grid grid-cols-3 gap-2.5">
            {PROVIDERS.map((id) => {
              const info = providers?.[id];
              const line = providerLine(info);
              const sel = provider === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={sel}
                  onClick={() => pickProvider(id)}
                  className={cn(
                    'flex min-w-0 flex-col rounded-[10px] border border-border bg-surface-2 px-3 py-2.5 text-left transition-colors outline-none hover:border-border-strong focus-visible:border-ring',
                    sel && 'border-info shadow-[inset_0_0_0_1px_var(--info)] hover:border-info',
                    info && !info.installed && 'opacity-55',
                  )}
                >
                  <span className="flex items-center gap-1.5 font-semibold text-foreground"><ProviderDot provider={id} />{PROVIDER_META[id].name}</span>
                  <span className="mt-[3px] truncate text-[11px] text-muted-foreground">{info?.version || ' '}</span>
                  <span className={cn('mt-1.5 truncate text-[11.5px]', line.cls)}>{line.text}</span>
                </button>
              );
            })}
          </div>
          <div className="mt-1 flex items-center gap-2">
            <div className={fieldLabel}>Agentes de API</div>
            <span className="flex-1" />
            <Button type="button" size="xs" variant="ghost" className="h-6 text-xs text-muted-foreground" onClick={() => setApp({ newSession: null, apiAgentDialog: { mode: 'list' } })}>
              <Settings2 /> Gerenciar
            </Button>
          </div>
          <div role="radiogroup" aria-label="Agente de API" className="grid grid-cols-3 gap-2.5">
            {apiAgents.map((a) => {
              const sel = provider === 'api' && agentId === a.id;
              const noKey = a.kind !== 'ollama' && !a.hasKey && !a.baseUrl;
              return (
                <button
                  key={a.id}
                  type="button"
                  role="radio"
                  aria-checked={sel}
                  onClick={() => pickAgent(a.id)}
                  className={cn(
                    'flex min-w-0 flex-col rounded-[10px] border border-border bg-surface-2 px-3 py-2.5 text-left transition-colors outline-none hover:border-border-strong focus-visible:border-ring',
                    sel && 'border-info shadow-[inset_0_0_0_1px_var(--info)] hover:border-info',
                  )}
                >
                  <span className="flex min-w-0 items-center gap-1.5 font-semibold text-foreground"><ProviderDot provider="api" /><span className="truncate">{a.name}</span></span>
                  <span className="mt-[3px] truncate text-[11px] text-muted-foreground">{API_KIND_META[a.kind]?.short} · {a.model || 'sem modelo padrão'}</span>
                  <span className={cn('mt-1.5 truncate text-[11.5px]', noKey ? 'text-warn' : 'text-ok')}>{noKey ? 'sem chave de API' : a.kind === 'ollama' ? 'local' : 'chave salva'}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={newAgent}
              className="flex min-w-0 flex-col items-center justify-center gap-1 rounded-[10px] border border-dashed border-border px-3 py-2.5 text-[12px] text-muted-foreground transition-colors outline-none hover:border-border-strong hover:text-foreground focus-visible:border-ring"
            >
              <Plus className="size-4" />
              Novo agente de API
              <span className="text-[11px]">OpenAI · Anthropic · Ollama</span>
            </button>
          </div>
          {authHint && <div className={hintCls}>{authHint}</div>}
        </div>

        {/* project */}
        {projects.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <Label className={fieldLabel}>Projeto</Label>
            <Select
              value={proj ? proj.id : OTHER}
              onValueChange={(v) => {
                const pr = projects.find((x) => x.id === v);
                if (pr) setCwd(pr.path); else setTimeout(() => cwdRef.current?.focus(), 0);
              }}
            >
              <SelectTrigger size="sm" className="w-full text-[12.5px]"><SelectValue /></SelectTrigger>
              <SelectContent className="max-h-72">
                {projects.map((pr) => (
                  <SelectItem key={pr.id} value={pr.id} className="text-[12.5px]">
                    <Folder className="text-warn/80" />
                    <span className="font-medium">{pr.name}</span>
                    <span className="truncate font-mono text-[11px] text-muted-foreground">{pr.path}</span>
                  </SelectItem>
                ))}
                <SelectItem value={OTHER} className="text-[12.5px]"><FolderSearch />Outra pasta…</SelectItem>
              </SelectContent>
            </Select>
            {subOf && <div className={hintCls}>Subpasta do projeto "{subOf.name}".</div>}
          </div>
        )}

        {/* folder */}
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ns-cwd" className={fieldLabel}>Pasta de trabalho</Label>
          <div className="flex gap-2">
            <Input
              id="ns-cwd"
              ref={cwdRef}
              value={cwd}
              spellCheck={false}
              placeholder="Pasta do projeto"
              aria-invalid={invalid || undefined}
              onChange={(e) => setCwd(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); create(); } }}
              className="h-8 font-mono text-xs md:text-xs"
            />
            <Button type="button" size="sm" variant="outline" className="h-8 text-[12.5px]" onClick={choose}>Escolher…</Button>
          </div>
          {recent.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {recent.map((f) => (
                <button
                  key={f}
                  type="button"
                  title={f}
                  onClick={() => setCwd(f)}
                  className={cn(
                    'rounded-full border border-border bg-surface-2 px-2 py-px text-[11.5px] text-text-2 transition-colors hover:border-border-strong hover:text-foreground',
                    folderKey(f) === folderKey(folder) && 'border-info/60 text-foreground',
                  )}
                >
                  {basename(f)}
                </button>
              ))}
            </div>
          )}
          {!proj && folder && (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox checked={addProject} onCheckedChange={(v) => setAddProject(v === true)} />
              Criar um projeto para esta pasta (as próximas sessões nela ficam agrupadas)
            </label>
          )}
        </div>

        {/* options */}
        <div className="grid grid-cols-3 gap-2.5">
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label className={fieldLabel}>Modelo</Label>
            <Select value={model} onValueChange={setModel}>
              <SelectTrigger size="sm" className="w-full text-[12.5px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                {modelOptions.map((m) => <SelectItem key={m.id} value={m.id} className="text-[12.5px]">{m.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label className={fieldLabel}>Esforço de raciocínio</Label>
            <Select value={effort} onValueChange={setEffort}>
              <SelectTrigger size="sm" className="w-full text-[12.5px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                {EFFORTS[provider].map((e) => <SelectItem key={e} value={e} className="text-[12.5px]">{e === 'default' ? 'padrão' : e}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label className={fieldLabel}>Permissões</Label>
            <Select value={permissionMode} onValueChange={(v) => setPermissionMode(v as PermissionMode)}>
              <SelectTrigger size="sm" className="w-full text-[12.5px]"><SelectValue /></SelectTrigger>
              <SelectContent>
                {PERMISSION_MODES.map((m) => <SelectItem key={m.id} value={m.id} className="text-[12.5px]">{m.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>

        {provider === 'claude' && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={remoteControl} onCheckedChange={(v) => setRemoteControl(v === true)} />
            Disponibilizar no Remote Control (continuar pelo claude.ai ou pelo app do Claude no celular)
          </label>
        )}
        {permissionMode === 'bypass' && (
          <div className="flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2 text-xs text-warn">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            Sem restrições: o agente executa comandos e edita arquivos sem pedir permissão. Use só em pastas descartáveis.
          </div>
        )}
        {error && <div className="rounded-md border border-err/40 bg-err/10 px-2.5 py-2 text-xs break-words text-err">Erro: {error}</div>}
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" className="text-[12.5px]" onClick={() => setApp({ newSession: null })}>Cancelar</Button>
        <Button size="sm" className="text-[12.5px]" disabled={busy} onClick={create}>
          {busy && <Loader2 className="animate-spin" />} Criar sessão
        </Button>
      </DialogFooter>
    </>
  );
}

export function NewSessionDialog() {
  const req = useApp((s) => s.newSession);
  // Keep the last request while the close animation runs.
  const last = useRef<Preset | null>(null);
  if (req) last.current = req;
  const shown = req || last.current;
  // A new request (even while open) starts a fresh form.
  const seq = useRef(0);
  const prev = useRef<Preset | null>(null);
  if (req && req !== prev.current) seq.current++;
  prev.current = req;
  return (
    <Dialog open={!!req} onOpenChange={(o) => { if (!o) setApp({ newSession: null }); }}>
      <DialogContent className="flex max-h-[calc(100vh-48px)] flex-col gap-4 p-5 text-[13px] sm:max-w-[640px]">
        {shown && <NewSessionForm key={seq.current} preset={shown} />}
      </DialogContent>
    </Dialog>
  );
}
