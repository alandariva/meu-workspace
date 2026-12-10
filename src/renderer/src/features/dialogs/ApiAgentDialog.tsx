// "Agentes de API": agents that call a model API directly with an API key (OpenAI, Anthropic or
// a local Ollama) instead of a CLI logged in with a subscription. The list (mode 'list') and the
// form for a new or existing agent (mode 'edit'). Keys are encrypted by the main process and
// never come back here: the form only knows whether a key is saved (and its last 4 characters).
import { useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, KeyRound, Loader2, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { API_KIND_META, fmtTokens, parseTokens } from '@/lib/format';
import { api } from '@/store/api';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import type { ApiAgent, ApiKind, ApiModel, NewSessionPreset } from '@/store/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

const KINDS: ApiKind[] = ['openai', 'anthropic', 'ollama'];
const fieldLabel = 'text-[11px] font-medium tracking-[.6px] text-muted-foreground uppercase';
const hintCls = 'text-xs text-muted-foreground [&_code]:rounded [&_code]:bg-surface-3 [&_code]:px-1 [&_code]:font-mono [&_code]:text-[11.5px] [&_code]:text-text-2';

export function agentSummary(a: ApiAgent) {
  const key = a.kind === 'ollama' && !a.hasKey ? '' : a.hasKey ? `chave ••••${a.keyHint || ''}` : 'sem chave';
  return [API_KIND_META[a.kind]?.short || a.kind, a.model || 'sem modelo padrão', a.contextWindow ? `${fmtTokens(a.contextWindow)} ctx` : '', a.maxOutput ? `${fmtTokens(a.maxOutput)} saída` : '', key].filter(Boolean).join(' · ');
}

function KeychainWarning() {
  const keychain = useApp((s) => s.keychain);
  if (keychain) return null;
  return (
    <div className="flex items-start gap-2 rounded-md border border-warn/40 bg-warn/10 px-2.5 py-2 text-xs text-warn">
      <AlertTriangle className="mt-px size-3.5 shrink-0" />
      O sistema não tem um cofre de senhas disponível: as chaves ficam salvas sem criptografia no arquivo api-agents.json da pasta de dados do app.
    </div>
  );
}

// ---- list ---------------------------------------------------------------------------------
function AgentList({ newSession }: { newSession?: NewSessionPreset }) {
  const agents = useApp((s) => s.apiAgents);
  const edit = (id?: string, kind?: ApiKind) => setApp({ apiAgentDialog: { mode: 'edit', id, kind, back: 'list', newSession } });
  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">Agentes de API</DialogTitle>
        <DialogDescription className="text-xs">
          Agentes que chamam a API da OpenAI, da Anthropic ou um Ollama local com uma chave de API (cobrança por token na sua conta da API), em vez da assinatura via CLI.
          O app roda o agente: ele lê, busca e edita arquivos e roda comandos na pasta da sessão, pedindo permissão conforme o modo escolhido.
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto pr-1">
        <KeychainWarning />
        {!agents.length && <div className="rounded-md border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">Nenhum agente ainda. Adicione um abaixo.</div>}
        {agents.map((a) => (
          <div key={a.id} className="flex items-center gap-2.5 rounded-[10px] border border-border bg-surface-2 px-3 py-2">
            <span className="size-2 shrink-0 rounded-full bg-api" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-semibold text-foreground">{a.name}</div>
              <div className="truncate text-[11.5px] text-muted-foreground">{agentSummary(a)}</div>
            </div>
            <Button size="xs" variant="outline" className="text-xs" onClick={() => { setApp({ apiAgentDialog: null }); A.openNewSession({ ...newSession, profileId: undefined, provider: 'api', agentId: a.id }); }}>
              <Plus /> Sessão
            </Button>
            <Button size="icon-xs" variant="ghost" aria-label={`Editar ${a.name}`} title="Editar" onClick={() => edit(a.id)}><Pencil /></Button>
            <Button size="icon-xs" variant="ghost" aria-label={`Remover ${a.name}`} title="Remover" className="hover:text-err" onClick={() => void A.removeApiAgent(a.id)}><Trash2 /></Button>
          </div>
        ))}
      </div>
      <DialogFooter className="sm:justify-between">
        <div className="flex flex-wrap gap-1.5">
          {KINDS.map((k) => (
            <Button key={k} size="sm" variant="outline" className="text-[12.5px]" onClick={() => edit(undefined, k)}>
              <Plus /> {API_KIND_META[k].name}
            </Button>
          ))}
        </div>
        <Button size="sm" className="text-[12.5px]" onClick={() => {
          setApp({ apiAgentDialog: null });
          if (newSession) A.openNewSession(newSession);
        }}>{newSession ? 'Voltar' : 'Fechar'}</Button>
      </DialogFooter>
    </>
  );
}

// ---- form ---------------------------------------------------------------------------------
type Test = { state: 'idle' | 'loading' | 'ok' | 'error'; models: ApiModel[]; error?: string };

function AgentForm({ id, initialKind, back, newSession }: { id?: string; initialKind?: ApiKind; back?: 'list'; newSession?: NewSessionPreset }) {
  const kinds = useApp((s) => s.apiKinds);
  const existing = useApp((s) => (id ? s.apiAgents.find((a) => a.id === id) || null : null));
  const [kind, setKind] = useState<ApiKind>(existing?.kind || initialKind || 'openai');
  const [name, setName] = useState(existing?.name || API_KIND_META[kind].name.replace(/ \(.*\)$/, ''));
  const nameTouched = useRef(!!existing);
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl || '');
  const [apiKey, setApiKey] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [model, setModel] = useState(existing?.model || '');
  const [contextWindow, setContextWindow] = useState(existing?.contextWindow ? String(existing.contextWindow) : '');
  const [maxOutput, setMaxOutput] = useState(existing?.maxOutput ? String(existing.maxOutput) : '');
  const [systemPrompt, setSystemPrompt] = useState(existing?.systemPrompt || '');
  const [test, setTest] = useState<Test>({ state: 'idle', models: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const info = kinds[kind];
  const meta = API_KIND_META[kind];
  const savedKeyUsable = !!existing?.hasKey && existing.kind === kind && !clearKey;
  const needsKey = info?.needsKey !== false;

  const pickKind = (k: ApiKind) => {
    setKind(k);
    setBaseUrl('');
    setTest({ state: 'idle', models: [] });
    if (!nameTouched.current) setName(API_KIND_META[k].name.replace(/ \(.*\)$/, ''));
  };

  const draft = () => ({
    id: existing?.id, name: name.trim(), kind, baseUrl: baseUrl.trim(), model: model.trim(), systemPrompt,
    contextWindow: parseTokens(contextWindow),
    maxOutput: parseTokens(maxOutput),
    apiKey: clearKey ? '' : apiKey.trim() || undefined,
  });

  const loadModels = async () => {
    setTest({ state: 'loading', models: test.models });
    try {
      const models = await api.apiAgentModels(draft());
      setTest({ state: 'ok', models });
    } catch (e: any) {
      setTest({ state: 'error', models: [], error: e?.message || String(e) });
    }
  };

  const shown = useMemo(() => {
    const q = model.trim().toLowerCase();
    const list = test.models;
    if (!q || list.some((m) => m.id.toLowerCase() === q)) return list;
    return list.filter((m) => m.id.toLowerCase().includes(q) || (m.label || '').toLowerCase().includes(q));
  }, [test.models, model]);

  const close = () => {
    if (back === 'list') setApp({ apiAgentDialog: { mode: 'list', newSession } });
    else setApp({ apiAgentDialog: null });
    if (!back && newSession) A.openNewSession(newSession);
  };

  const save = async () => {
    if (!name.trim()) { setError('Dê um nome ao agente.'); return; }
    if (contextWindow.trim() && parseTokens(contextWindow) == null) { setError(`Contexto inválido: "${contextWindow}". Use um número de tokens (ex.: 1048576) ou com sufixo (1M, 128k).`); return; }
    if (maxOutput.trim() && parseTokens(maxOutput) == null) { setError(`Máx. de saída inválido: "${maxOutput}". Use um número de tokens (ex.: 131072) ou com sufixo (128k).`); return; }
    if (needsKey && !savedKeyUsable && !apiKey.trim() && !baseUrl.trim()) { setError(`Informe a chave de API da ${meta.name}.`); return; }
    setBusy(true);
    setError(null);
    try {
      const saved = await A.saveApiAgent(draft());
      if (!back && newSession) {
        setApp({ apiAgentDialog: null });
        A.openNewSession({ ...newSession, profileId: undefined, provider: 'api', agentId: saved.id });
      } else close();
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle className="text-base">{existing ? `Editar "${existing.name}"` : 'Novo agente de API'}</DialogTitle>
        <DialogDescription className="sr-only">Tipo de API, nome, URL, chave, modelo padrão e instruções do agente.</DialogDescription>
      </DialogHeader>

      <div className="flex min-h-0 flex-col gap-4 overflow-y-auto pr-1">
        <div className="flex flex-col gap-1.5">
          <div className={fieldLabel}>API</div>
          <div role="radiogroup" aria-label="Tipo de API" className="grid grid-cols-3 gap-2.5">
            {KINDS.map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                onClick={() => pickKind(k)}
                className={cn(
                  'flex min-w-0 flex-col rounded-[10px] border border-border bg-surface-2 px-3 py-2 text-left transition-colors outline-none hover:border-border-strong focus-visible:border-ring',
                  kind === k && 'border-info shadow-[inset_0_0_0_1px_var(--info)] hover:border-info',
                )}
              >
                <span className="font-semibold text-foreground">{API_KIND_META[k].name}</span>
                <span className="mt-0.5 truncate text-[11px] text-muted-foreground">{k === 'ollama' ? 'modelos locais, sem chave' : 'chave de API'}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="aa-name" className={fieldLabel}>Nome</Label>
            <Input id="aa-name" value={name} onChange={(e) => { nameTouched.current = true; setName(e.target.value); }} className="h-8 text-[12.5px] md:text-[12.5px]" />
          </div>
          <div className="flex min-w-0 flex-col gap-1.5">
            <Label htmlFor="aa-url" className={fieldLabel}>URL da API</Label>
            <Input id="aa-url" value={baseUrl} spellCheck={false} placeholder={info?.defaultBaseUrl || ''} onChange={(e) => { setBaseUrl(e.target.value); setTest({ state: 'idle', models: [] }); }} className="h-8 font-mono text-xs md:text-xs" />
          </div>
        </div>
        <div className={cn(hintCls, '-mt-2')}>{meta.urlHint} Em branco = <code>{info?.defaultBaseUrl}</code></div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="aa-key" className={fieldLabel}>Chave de API{needsKey ? '' : ' (opcional)'}</Label>
          <div className="flex gap-2">
            <Input
              id="aa-key"
              type="password"
              autoComplete="off"
              value={apiKey}
              spellCheck={false}
              disabled={clearKey}
              placeholder={savedKeyUsable ? `•••• ${existing?.keyHint || ''} (salva; deixe em branco para manter)` : meta.keyHint}
              onChange={(e) => { setApiKey(e.target.value); setTest({ state: 'idle', models: [] }); }}
              className="h-8 font-mono text-xs md:text-xs"
            />
            {existing?.hasKey && (
              <Button type="button" size="sm" variant={clearKey ? 'secondary' : 'outline'} className="h-8 text-[12.5px]" onClick={() => { setClearKey(!clearKey); setApiKey(''); }}>
                <KeyRound /> {clearKey ? 'Manter chave' : 'Apagar chave'}
              </Button>
            )}
          </div>
          <div className={hintCls}>A chave fica criptografada pelo cofre do sistema e só é usada pelo processo principal do app; ela nunca aparece nos eventos brutos nem nos logs.</div>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="aa-model" className={fieldLabel}>Modelo padrão</Label>
          <div className="flex gap-2">
            <Input
              id="aa-model"
              value={model}
              spellCheck={false}
              placeholder={kind === 'anthropic' ? 'claude-opus-5-5' : kind === 'ollama' ? 'llama3.2, qwen3, gpt-oss…' : 'gpt-5, gpt-4.1…'}
              onChange={(e) => setModel(e.target.value)}
              className="h-8 font-mono text-xs md:text-xs"
            />
            <Button type="button" size="sm" variant="outline" className="h-8 text-[12.5px]" disabled={test.state === 'loading'} onClick={loadModels}>
              {test.state === 'loading' ? <Loader2 className="animate-spin" /> : <RefreshCw />} Testar e listar modelos
            </Button>
          </div>
          {test.state === 'ok' && (
            <div className="flex items-center gap-1.5 text-xs text-ok"><CheckCircle2 className="size-3.5" />Conexão ok · {test.models.length} modelo{test.models.length === 1 ? '' : 's'}</div>
          )}
          {test.state === 'error' && <div className="text-xs break-words text-err">Falhou: {test.error}</div>}
          {test.models.length > 0 && (
            <div className="max-h-40 overflow-y-auto rounded-md border border-border bg-surface-1 p-1">
              {shown.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setModel(m.id)}
                  className={cn('flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-surface-3', m.id === model && 'bg-surface-3 text-foreground')}
                >
                  <span className="min-w-0 flex-1 truncate font-mono">{m.id}</span>
                  {m.label && m.label !== m.id && <span className="truncate text-muted-foreground">{m.label}</span>}
                  {m.description && <span className="shrink-0 text-muted-foreground">{m.description}</span>}
                  {m.contextWindow ? <span className="shrink-0 text-muted-foreground">{fmtTokens(m.contextWindow)} ctx</span> : null}
                  {m.contextWindow ? (
                    <span
                      role="button"
                      tabIndex={0}
                      title={`Usar ${fmtTokens(m.contextWindow)} (${m.contextWindow.toLocaleString('pt-BR')} tokens) como contexto deste agente`}
                      className="shrink-0 rounded border border-border px-1 text-[10px] text-muted-foreground hover:border-info hover:text-foreground"
                      onClick={(e) => { e.stopPropagation(); setContextWindow(String(m.contextWindow)); }}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setContextWindow(String(m.contextWindow)); } }}
                    >usar</span>
                  ) : null}
                  {m.maxOutput ? (
                    <span
                      role="button"
                      tabIndex={0}
                      title={`Usar ${fmtTokens(m.maxOutput)} (${m.maxOutput.toLocaleString('pt-BR')} tokens) como máximo de saída deste agente`}
                      className="shrink-0 rounded border border-border px-1 text-[10px] text-muted-foreground hover:border-info hover:text-foreground"
                      onClick={(e) => { e.stopPropagation(); setMaxOutput(String(m.maxOutput)); }}
                      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setMaxOutput(String(m.maxOutput)); } }}
                    >{fmtTokens(m.maxOutput)} saída</span>
                  ) : null}
                </button>
              ))}
              {!shown.length && <div className="px-2 py-1 text-xs text-muted-foreground">Nenhum modelo com esse nome (o nome digitado será usado assim mesmo).</div>}
            </div>
          )}
          <div className={hintCls}>Usado quando a sessão fica em "Padrão do agente". Cada sessão pode trocar de modelo no seletor.</div>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="aa-context" className={fieldLabel}>Contexto (tokens) — opcional</Label>
          <div className={cn(test.models.length > 0 ? 'grid grid-cols-[1fr_auto] items-end gap-2' : 'grid grid-cols-[1fr_auto] items-start gap-2')}>
            <Input
              id="aa-context"
              value={contextWindow}
              spellCheck={false}
              inputMode="text"
              placeholder="auto (ex.: 1048576, 1M, 128k)"
              onChange={(e) => setContextWindow(e.target.value)}
              className="h-8 font-mono text-xs md:text-xs"
            />
            {parseTokens(contextWindow) != null && (
              <div className="pb-1 text-xs text-muted-foreground">{parseTokens(contextWindow)!.toLocaleString('pt-BR')} tokens</div>
            )}
          </div>
          <div className={hintCls}>Janela de contexto declarada deste agente, válida para qualquer modelo dele. Vazio = o app detecta sozinho (catálogo da API e tabela embutida) e, sem saber, usa 128k — informe aqui quando a API não anuncia a janela (ex.: <code>muse-ember-1.1</code> = <code>1048576</code>) ou quando quiser limitar abaixo do máximo. Vale também para modelos trocados na sessão. Na lista de modelos acima, “usar” preenche a partir do anunciado.</div>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="aa-max-output" className={fieldLabel}>Máx. de saída (tokens) — opcional</Label>
          <div className="grid grid-cols-[1fr_auto] items-start gap-2">
            <Input
              id="aa-max-output"
              value={maxOutput}
              spellCheck={false}
              inputMode="text"
              placeholder="auto (ex.: 131072, 128k)"
              onChange={(e) => setMaxOutput(e.target.value)}
              className="h-8 font-mono text-xs md:text-xs"
            />
            {parseTokens(maxOutput) != null && (
              <div className="pb-1 text-xs text-muted-foreground">{parseTokens(maxOutput)!.toLocaleString('pt-BR')} tokens</div>
            )}
          </div>
          <div className={hintCls}>Limite de tokens gerados por resposta (o <code>max_tokens</code> enviado à API), incluindo os de raciocínio. Vazio = catálogo do pi nos modelos oficiais e, nos demais, 32k. Aumente quando aparecer “A resposta foi cortada no limite de tokens de saída”. É só um teto: não aumenta o custo; um valor acima do que o modelo aceita faz a API recusar a requisição. Vale também para modelos trocados na sessão.</div>
        </div>

        <div className="flex flex-col gap-1.5">
          <Label htmlFor="aa-system" className={fieldLabel}>Instruções do agente (opcional)</Label>
          <Textarea
            id="aa-system"
            value={systemPrompt}
            placeholder="Ex.: Você é um revisor de código rigoroso. Responda sempre com uma lista de problemas por gravidade."
            onChange={(e) => setSystemPrompt(e.target.value)}
            className="max-h-48 min-h-20 text-[12.5px] md:text-[12.5px]"
          />
          <div className={hintCls}>Somadas ao prompt de sistema do app (pasta, sistema operacional, ferramentas). Um <code>AGENTS.md</code> ou <code>CLAUDE.md</code> na pasta da sessão também é incluído.</div>
        </div>

        <KeychainWarning />
        {error && <div className="rounded-md border border-err/40 bg-err/10 px-2.5 py-2 text-xs break-words text-err">Erro: {error}</div>}
      </div>

      <DialogFooter>
        <Button variant="outline" size="sm" className="text-[12.5px]" onClick={close}>{back === 'list' ? 'Voltar' : 'Cancelar'}</Button>
        <Button size="sm" className="text-[12.5px]" disabled={busy} onClick={save}>
          {busy && <Loader2 className="animate-spin" />} {existing ? 'Salvar' : 'Adicionar agente'}
        </Button>
      </DialogFooter>
    </>
  );
}

export function ApiAgentDialog() {
  const req = useApp((s) => s.apiAgentDialog);
  const last = useRef(req);
  if (req) last.current = req;
  const shown = req || last.current;
  // A new request starts a fresh form.
  const seq = useRef(0);
  const prev = useRef(req);
  if (req && req !== prev.current) seq.current++;
  prev.current = req;
  return (
    <Dialog open={!!req} onOpenChange={(o) => {
      if (!o) {
        setApp({ apiAgentDialog: null });
        if (req?.newSession) A.openNewSession(req.newSession);
      }
    }}>
      <DialogContent className="flex max-h-[calc(100vh-48px)] flex-col gap-4 p-5 text-[13px] sm:max-w-[640px]" onOpenAutoFocus={(e) => e.preventDefault()}>
        {shown?.mode === 'list' && <AgentList key={seq.current} newSession={shown.newSession} />}
        {shown?.mode === 'edit' && <AgentForm key={seq.current} id={shown.id} initialKind={shown.kind} back={shown.back} newSession={shown.newSession} />}
      </DialogContent>
    </Dialog>
  );
}
