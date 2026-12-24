// "Nova sessão": choose the CLI (subscription), the folder (or a project), a profile or the model,
// reasoning effort, permission mode, tool execution mode and, for Claude, Remote Control — or an
// API agent (OpenAI / Anthropic / Ollama with an API key) instead of a CLI. In a git repository the
// session may work in a worktree of its own (a branch of its own, in a folder beside the repository).
// Opened through actions.openNewSession().
import { useEffect, useMemo, useRef, useState } from 'react';
import { Folder, FolderGit2, FolderSearch, Inbox, Loader2, Plus, Settings2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { API_KIND_META, EFFORTS, PERMISSION_MODES, PROVIDER_META, basename } from '@/lib/format';
import { defaultProfile, profilesFor, readProfiles, scopeOf, toolModeOr, toolModesFor, type SessionChoices } from '@/lib/profiles';
import { folderKey, projectFor } from '@/lib/projects.js';
import { api } from '@/store/api';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { CliId, GitWorktreeInfo, NewSessionPreset, PermissionMode, ProviderId, Providers, SessionProfile, Settings, ToolModeId } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DEFAULT_TARGETS, DelegationFields } from '@/features/delegation/DelegationFields';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { PROVIDERS, ProviderDot } from '@/features/project/shared';
import { ProfilePicker } from './ProfilePicker';
import { BypassWarning, ModelField, PickField, ProfileWarnings, ToolModeField, effortLabel, useApiModels } from './profile-fields';

const OTHER = '__other__';
const NONE = '__none__';
const CURRENT = '__current__';

const fieldLabel = 'text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase';
const hintCls = 'text-xs text-muted-foreground [&_code]:rounded [&_code]:bg-surface-3 [&_code]:px-1 [&_code]:font-mono [&_code]:text-[11.5px] [&_code]:text-text-2';

function providerLine(p: Providers[CliId] | undefined) {
  if (!p) return { text: 'verificando…', cls: 'text-muted-foreground' };
  if (!p.installed) return { text: 'não instalado', cls: 'text-err' };
  if (p.auth?.loggedIn === false) return { text: 'não logado', cls: 'text-warn' };
  return { text: p.auth?.plan ? `logado · ${p.auth.plan}` : p.auth?.method ? `logado · ${p.auth.method}` : 'pronto', cls: 'text-ok' };
}

/** Without a profile: the CLI's own defaults, asking for permission, and the saved tool mode. */
const plainChoices = (provider: ProviderId, settings: Settings): Required<SessionChoices> => ({
  model: 'default', effort: 'default', permissionMode: 'ask', remoteControl: false,
  toolMode: toolModeOr(provider, settings.toolModes?.[provider]),
});

const choicesOf = (p: SessionProfile): Required<SessionChoices> => ({
  model: p.model, effort: p.effort, permissionMode: p.permissionMode, remoteControl: !!p.remoteControl,
  toolMode: toolModeOr(p.provider, p.toolMode),
});

/** "AAAAMMDD-HHMM": the default branch of a worktree is <agent>/<this>. */
function suggestBranch() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Whether `folder` is in a git repository, and its branches (asked again when the folder settles). */
function useWorktreeInfo(folder: string) {
  const [info, setInfo] = useState<{ folder: string; info: GitWorktreeInfo } | null>(null);
  useEffect(() => {
    if (!folder) return;
    let live = true;
    const t = setTimeout(() => {
      api.gitWorktreeInfo(folder).then((i) => { if (live) setInfo({ folder, info: i }); }, () => { if (live) setInfo({ folder, info: { repo: false } }); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [folder]);
  return info && info.folder === folder ? info.info : null;
}

/** Same rule as git-worktree.js folderNameFor(): where the worktree will be. */
const worktreeFolder = (home: string, branch: string) => {
  const name = branch.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').replace(/-{2,}/g, '-').slice(0, 80) || 'worktree';
  return `${home}${home.includes('\\') ? '\\' : '/'}${name}`;
};

function WorktreeField({ repo, enabled, onEnabled, branch, onBranch, base, onBase, existing }: {
  repo: Extract<GitWorktreeInfo, { repo: true }>;
  enabled: boolean; onEnabled: (v: boolean) => void;
  branch: string; onBranch: (v: string) => void;
  base: string; onBase: (v: string) => void;
  existing: { name: string; inUse: boolean } | null;
}) {
  const current = repo.branch || (repo.detached ? 'HEAD' : '');
  const others = repo.branches.filter((b) => b.name !== repo.branch);
  return (
    <div className="flex flex-col gap-1.5">
      <label className={cn('flex items-center gap-2 text-xs text-muted-foreground', repo.unborn ? 'opacity-60' : 'cursor-pointer')}>
        <Checkbox checked={enabled} disabled={repo.unborn} onCheckedChange={(v) => onEnabled(v === true)} />
        <FolderGit2 className="size-3.5 text-info" />
        Trabalhar num worktree do git (cópia isolada do repositório, numa branch própria)
      </label>
      {repo.unborn && <div className={hintCls}>O repositório ainda não tem commits: faça o primeiro commit para poder usar worktrees.</div>}
      {enabled && (
        <div className="ml-6 flex flex-col gap-1.5">
          <div className="grid grid-cols-2 gap-2.5">
            <div className="flex flex-col gap-1">
              <Label htmlFor="ns-branch" className={fieldLabel}>Branch</Label>
              <Input
                id="ns-branch"
                value={branch}
                spellCheck={false}
                aria-invalid={!branch || existing?.inUse || undefined}
                onChange={(e) => onBranch(e.target.value)}
                className="h-8 font-mono text-xs md:text-xs"
              />
            </div>
            <div className="flex flex-col gap-1">
              <Label className={fieldLabel}>A partir de</Label>
              <Select value={existing ? CURRENT : base} onValueChange={onBase} disabled={!!existing}>
                <SelectTrigger size="sm" className="w-full font-mono text-xs"><SelectValue /></SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={CURRENT} className="font-mono text-xs">{current || 'HEAD'} <span className="font-sans text-muted-foreground">(atual)</span></SelectItem>
                  {others.map((b) => <SelectItem key={b.name} value={b.name} className="font-mono text-xs">{b.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className={hintCls}>
            {existing?.inUse
              ? <span className="text-err">A branch <code>{branch}</code> já está aberta em outro worktree: escolha outro nome.</span>
              : existing
                ? <>A branch <code>{branch}</code> já existe: o worktree vai usá-la, sem criar outra.</>
                : <>Cria a branch <code>{branch || '…'}</code> a partir de <code>{base === CURRENT ? current || 'HEAD' : base}</code>.</>}
            {' '}Pasta: <code className="break-all">{worktreeFolder(repo.home, branch)}</code>
            {repo.linked && <> (a pasta escolhida já é um worktree; o novo fica junto do repositório principal)</>}
            . A sessão continua no projeto; para apagar a pasta depois, use “Excluir sessão e worktree” no menu da sessão.
          </div>
        </div>
      )}
    </div>
  );
}

function NewSessionForm({ preset }: { preset: NewSessionPreset }) {
  const providers = useApp((s) => s.providers);
  const settings = useApp((s) => s.settings);
  const projects = useApp((s) => s.projects);
  const apiAgents = useApp((s) => s.apiAgents);
  const continuation = preset.continuation;
  const sourceScope = continuation && scopeOf(continuation.source.provider, continuation.source.agentId);
  const cliChoices = PROVIDERS.filter((id) => id !== sourceScope);
  const apiChoices = apiAgents.filter((a) => scopeOf('api', a.id) !== sourceScope);
  const presetAgent = apiChoices.find((a) => a.id === preset.agentId)?.id || apiChoices[0]?.id || '';
  const firstInstalled = cliChoices.find((id) => providers?.[id]?.installed) || cliChoices[0];
  const fallback = continuation
    ? cliChoices.find((id) => providers?.[id]?.installed && providers[id]?.auth?.loggedIn !== false) || (presetAgent ? 'api' : firstInstalled)
    : firstInstalled;
  const [provider, setProvider] = useState<ProviderId>(
    preset.provider && preset.provider !== sourceScope && (preset.provider !== 'api' || presetAgent) ? preset.provider : fallback,
  );
  const [agentId, setAgentId] = useState(presetAgent);
  const [cwd, setCwdState] = useState(preset.cwd ?? settings.defaultCwd ?? '');
  const [useHistory, setUseHistory] = useState(true);
  const [delegationTargets, setDelegationTargets] = useState(DEFAULT_TARGETS);
  const source = continuation?.source;
  const canTransfer = !!source?.nativeId &&
    ((source.provider === 'claude' && provider === 'codex') || (source.provider === 'codex' && provider === 'claude'));
  const transfer = useHistory && canTransfer;
  // The form opens on the asked profile, else on the default one of its agent.
  const [initial] = useState(() => {
    const mine = profilesFor(readProfiles(settings.sessionProfiles), provider, agentId);
    return mine.find((x) => x.id === preset.profileId) || mine.find((x) => x.isDefault) || null;
  });
  const [choices, setChoices] = useState(() => (initial ? choicesOf(initial) : plainChoices(provider, settings)));
  const [picked, setPicked] = useState<string | null>(initial?.id || null);
  const { model, effort, permissionMode, remoteControl } = choices;
  const toolMode = toolModeOr(provider, choices.toolMode);
  const setChoice = (patch: Partial<SessionChoices>) => setChoices((c) => ({ ...c, ...patch }));
  const [addProject, setAddProject] = useState(!continuation);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cwdRef = useRef<HTMLInputElement>(null);
  const [useWorktree, setUseWorktree] = useState(false);
  const [branch, setBranch] = useState<string | null>(null); // null: the suggested name
  const [base, setBase] = useState(CURRENT);

  const folder = transfer ? source.cwd : cwd.trim();
  // No folder, or the one the app made for the "Sem projeto" session being continued.
  const loose = !folder || (!!preset.noProject && folder === preset.cwd);
  const proj = useMemo(() => (loose ? null : projectFor(folder, projects)), [loose, folder, projects]);
  const subOf = proj && folderKey(proj.path) !== folderKey(folder) ? proj : null;
  const recent = (settings.recentFolders || []).slice(0, 8);
  const manual = provider === 'manual';
  const p = provider === 'api' || manual ? undefined : providers?.[provider];
  const agent = provider === 'api' ? apiAgents.find((a) => a.id === agentId) || null : null;

  // API agents: their model list comes from the API (fetched when the agent is picked).
  const apiModels = useApiModels(provider === 'api' ? agentId : null);
  const gitInfo = useWorktreeInfo(transfer || loose ? '' : folder);
  const repo = gitInfo?.repo ? gitInfo : null;
  const canWorktree = !!repo && !repo.unborn;
  const wantWorktree = useWorktree && canWorktree;
  const [suggested] = useState(suggestBranch);
  const branchName = (branch ?? `${provider === 'api' ? 'agente' : provider}/${suggested}`).trim();
  const existing = repo?.branches.find((b) => b.name === branchName) || null;

  const setCwd = (f: string) => setCwdState(f);
  const applyProfile = (x: SessionProfile) => { setChoices(choicesOf(x)); setPicked(x.id); setError(null); };
  const clearProfile = () => { setChoices(plainChoices(provider, settings)); setPicked(null); };
  // Another agent: its default profile, or its own defaults (keeping permissions chosen by hand).
  const pickProvider = (id: ProviderId, nextAgent = agentId) => {
    setError(null);
    if (scopeOf(id, nextAgent) === scopeOf(provider, agentId)) return;
    setProvider(id);
    setAgentId(nextAgent);
    const def = defaultProfile(readProfiles(settings.sessionProfiles), id, nextAgent);
    if (def) { applyProfile(def); return; }
    setChoices((c) => ({ ...plainChoices(id, settings), ...(picked ? {} : { permissionMode: c.permissionMode, remoteControl: c.remoteControl }) }));
    setPicked(null);
  };
  const pickAgent = (id: string) => pickProvider('api', id);
  const back = { ...preset, provider, agentId: provider === 'api' ? agentId : undefined, cwd: folder, profileId: picked || undefined };
  const newAgent = () => { setApp({ newSession: null, apiAgentDialog: { mode: 'edit', newSession: back } }); };
  const choose = async () => {
    const f = await api.pickFolder(folder || undefined);
    if (f) setCwd(f);
  };

  const create = async () => {
    if (busy) return;
    if (scopeOf(provider, agentId) === sourceScope) { setError('Escolha outro agente.'); return; }
    if (continuation && !transfer && !continuation.draft) { setError('A conversa ainda não tem mensagens de texto para levar como rascunho.'); return; }
    if (provider === 'api' && !agent) { setError('Escolha um agente de API (ou crie um).'); return; }
    if (manual) {
      setBusy(true);
      setError(null);
      try {
        await A.createSession({ provider, cwd: folder, addProject, ...(continuation ? { title: `Continuação de ${continuation.source.title}` } : {}) }, continuation?.draft || undefined);
      } catch (e: any) {
        setBusy(false);
        setError(e?.message || String(e));
      }
      return;
    }
    if (provider === 'api' && model === 'default' && !agent?.model) { setError(`O agente "${agent?.name}" não tem modelo padrão: escolha um modelo.`); return; }
    if (wantWorktree && !branchName) { setError('Informe o nome da branch do worktree.'); return; }
    if (wantWorktree && existing?.inUse) { setError(`A branch "${branchName}" já está aberta em outro worktree: escolha outro nome.`); return; }
    setBusy(true);
    setError(null);
    try {
      if (transfer) {
        await A.transferHistory(source.id, provider, { model, effort, permissionMode, toolMode, remoteControl, delegationTargets });
        return;
      }
      await A.createSession({
        provider, cwd: folder, model, effort, permissionMode, addProject, delegationTargets,
        ...(toolModesFor(provider).length ? { toolMode } : {}),
        ...(provider === 'claude' ? { remoteControl } : {}),
        ...(provider === 'api' ? { agentId } : {}),
        ...(wantWorktree ? { worktree: { branch: branchName, ...(base !== CURRENT && !existing ? { base } : {}) } } : {}),
        ...(continuation ? { title: `Continuação de ${continuation.source.title}` } : {}),
      }, continuation?.draft || undefined);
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
  else if (manual) authHint = 'Sem modelo por trás: cada mensagem que chega (sua, de um agente que delegou ou de uma sessão conectada) fica aguardando, e você leva a resposta de volta. Quem pergunta sabe que o outro lado não tem acesso ao projeto.';
  else if (agent) {
    authHint = agent.kind === 'ollama'
      ? <>Modelo local via Ollama ({agent.baseUrl || 'localhost:11434'}). O app roda o agente: ler, buscar e editar arquivos e rodar comandos na pasta, pedindo permissão conforme o modo.</>
      : <>Usa a API da {API_KIND_META[agent.kind]?.name} com a chave do agente: <b className="font-medium text-text-2">cobrança por token</b>, não pela assinatura. O app roda o agente: ler, buscar e editar arquivos e rodar comandos na pasta, pedindo permissão conforme o modo.</>;
    if (apiModels?.error) authHint = <>{authHint} <span className="text-warn">Não foi possível listar os modelos: {apiModels.error}</span></>;
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">{continuation ? 'Continuar em outro agente' : 'Nova sessão'}</DialogTitle>
        <DialogDescription className="sr-only">Escolha o agente, a pasta de trabalho e as opções da nova sessão.</DialogDescription>
        {continuation && (
          <p className="text-xs text-muted-foreground">
            {transfer
              ? provider === 'codex'
                ? 'O importador do Codex vai abrir uma cópia da conversa do Claude Code na pasta original.'
                : 'As mensagens de texto serão copiadas para uma sessão que o Claude Code pode retomar na pasta original.'
              : 'As mensagens recentes ficarão em um rascunho para você revisar e enviar na nova sessão.'}
          </p>
        )}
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
                  disabled={id === sourceScope}
                  onClick={() => pickProvider(id)}
                  className={cn(
                    'flex min-w-0 flex-col rounded-[10px] border border-border bg-surface-2 px-3 py-2.5 text-left transition-colors outline-none hover:border-border-strong focus-visible:border-ring',
                    sel && 'border-info shadow-[inset_0_0_0_1px_var(--info)] hover:border-info',
                    (id === sourceScope || (info && !info.installed)) && 'opacity-55',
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
            <Button type="button" size="xs" variant="ghost" className="h-6 text-xs text-muted-foreground" onClick={() => setApp({ newSession: null, apiAgentDialog: { mode: 'list', newSession: continuation ? back : undefined } })}>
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
                  disabled={scopeOf('api', a.id) === sourceScope}
                  onClick={() => pickAgent(a.id)}
                  className={cn(
                    'flex min-w-0 flex-col rounded-[10px] border border-border bg-surface-2 px-3 py-2.5 text-left transition-colors outline-none hover:border-border-strong focus-visible:border-ring',
                    sel && 'border-info shadow-[inset_0_0_0_1px_var(--info)] hover:border-info',
                    scopeOf('api', a.id) === sourceScope && 'opacity-55',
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
          <div className={cn(fieldLabel, 'mt-1')}>Manual</div>
          <div role="radiogroup" aria-label="Agente manual" className="grid grid-cols-3 gap-2.5">
            <button
              type="button"
              role="radio"
              aria-checked={manual}
              disabled={sourceScope === 'manual'}
              onClick={() => pickProvider('manual')}
              className={cn(
                'flex min-w-0 flex-col rounded-[10px] border border-border bg-surface-2 px-3 py-2.5 text-left transition-colors outline-none hover:border-border-strong focus-visible:border-ring',
                manual && 'border-info shadow-[inset_0_0_0_1px_var(--info)] hover:border-info',
                sourceScope === 'manual' && 'opacity-55',
              )}
            >
              <span className="flex items-center gap-1.5 font-semibold text-foreground"><ProviderDot provider="manual" />{PROVIDER_META.manual.name}</span>
              <span className="mt-[3px] truncate text-[11px] text-muted-foreground">você responde</span>
              <span className="mt-1.5 truncate text-[11.5px] text-ok">pronto</span>
            </button>
          </div>
          {authHint && <div className={hintCls}>{authHint}</div>}
        </div>

        {/* project */}
        {canTransfer && continuation?.draft && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={useHistory} onCheckedChange={(v) => { setUseHistory(v === true); setError(null); }} />
            Importar histórico para a sessão do agente
          </label>
        )}

        {!transfer && (
          <div className="flex flex-col gap-1.5">
            <Label className={fieldLabel}>Projeto</Label>
            <Select
              value={proj ? proj.id : loose ? NONE : OTHER}
              onValueChange={(v) => {
                const pr = projects.find((x) => x.id === v);
                if (pr) setCwd(pr.path);
                else if (v === NONE) setCwd('');
                else if (loose) void choose();
                else setTimeout(() => cwdRef.current?.focus(), 0);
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
                <SelectItem value={NONE} className="text-[12.5px]"><Inbox />Sem projeto</SelectItem>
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
              value={folder}
              readOnly={transfer}
              spellCheck={false}
              placeholder="Em branco: sem projeto"
              onChange={(e) => setCwd(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !transfer) { e.preventDefault(); create(); } }}
              className="h-8 font-mono text-xs md:text-xs"
            />
            {!transfer && <Button type="button" size="sm" variant="outline" className="h-8 text-[12.5px]" onClick={choose}>Escolher…</Button>}
          </div>
          {!transfer && !folder && <div className={hintCls}>Sem projeto: a sessão trabalha numa pasta vazia, criada pelo app só para ela.</div>}
          {!transfer && recent.length > 0 && (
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
          {!transfer && !proj && !loose && (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Checkbox checked={addProject} onCheckedChange={(v) => setAddProject(v === true)} />
              Criar um projeto para esta pasta (as próximas sessões nela ficam agrupadas)
            </label>
          )}
        </div>

        {repo && !manual && (
          <WorktreeField
            repo={repo}
            enabled={wantWorktree}
            onEnabled={setUseWorktree}
            branch={branchName}
            onBranch={(v) => { setBranch(v); setError(null); }}
            base={base}
            onBase={setBase}
            existing={existing}
          />
        )}

        {!manual && <>
        <ProfilePicker
          provider={provider}
          agentId={provider === 'api' ? agentId : undefined}
          choices={{ ...choices, toolMode }}
          picked={picked}
          onApply={applyProfile}
          onClear={clearProfile}
          back={back}
        />

        {/* options */}
        <div className={cn('grid gap-2.5', toolModesFor(provider).length ? 'grid-cols-2' : 'grid-cols-3')}>
          <ModelField provider={provider} agentId={agentId} value={model} onChange={(v) => setChoice({ model: v })} apiModels={apiModels?.models} />
          <PickField label="Esforço de raciocínio" value={effort} onChange={(v) => setChoice({ effort: v })} options={EFFORTS[provider].map((e) => ({ id: e, label: effortLabel(e) }))} />
          <PickField label="Permissões" value={permissionMode} onChange={(v) => setChoice({ permissionMode: v as PermissionMode })} options={PERMISSION_MODES} />
          <ToolModeField provider={provider} value={toolMode} onChange={(v: ToolModeId) => setChoice({ toolMode: v })} />
        </div>

        {provider === 'claude' && (
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={remoteControl} onCheckedChange={(v) => setChoice({ remoteControl: v === true })} />
            Disponibilizar no Remote Control (continuar pelo claude.ai ou pelo app do Claude no celular)
          </label>
        )}
        <ProfileWarnings provider={provider} model={model} toolMode={toolMode} remoteControl={remoteControl} />
        {provider !== 'gemini' && settings.orchestration?.enabled !== false && (
          <details className="rounded-md border border-border px-3 py-2">
            <summary className="cursor-pointer text-xs font-medium">Delegação</summary>
            <div className="pt-3"><DelegationFields value={delegationTargets} onChange={setDelegationTargets} /></div>
          </details>
        )}
        {permissionMode === 'bypass' && <BypassWarning />}
        </>}
        {error && <div className="rounded-md border border-err/40 bg-err/10 px-2.5 py-2 text-xs break-words text-err">Erro: {error}</div>}
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" className="text-[12.5px]" onClick={() => setApp({ newSession: null })}>Cancelar</Button>
        <Button size="sm" className="text-[12.5px]" disabled={busy} onClick={create}>
          {busy && <Loader2 className="animate-spin" />} {transfer ? 'Importar e abrir' : 'Criar sessão'}
        </Button>
      </DialogFooter>
    </>
  );
}

export function NewSessionDialog() {
  const req = useApp((s) => s.newSession);
  // Keep the last request while the close animation runs.
  const last = useRef<NewSessionPreset | null>(null);
  if (req) last.current = req;
  const shown = req || last.current;
  // A new request (even while open) starts a fresh form.
  const seq = useRef(0);
  const prev = useRef<NewSessionPreset | null>(null);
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
