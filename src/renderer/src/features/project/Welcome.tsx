// Start screen (no session and no project open): what the app is, the CLIs found, and the
// two ways to begin.
import { Bot, FolderOpen, Plus } from 'lucide-react';
import { PROVIDER_META } from '@/lib/format';
import { setApp, useApp } from '@/store/app-store';
import * as A from '@/store/actions';
import { Button } from '@/components/ui/button';
import { ShortcutKeys } from '@/features/shortcuts/ShortcutKeys';
import { useShortcutKeys } from '@/features/shortcuts/keymap';
import { PROVIDERS, ProviderDot } from './shared';
import type { CliId, ProviderInfo } from '@/store/types';

function ProviderCard({ id, p }: { id: CliId; p: ProviderInfo | undefined }) {
  const pm = PROVIDER_META[id];
  const login = p?.auth?.loggedIn
    ? `logado${p.auth.plan ? ' · plano ' + p.auth.plan : p.auth.method ? ' · ' + p.auth.method : ''}`
    : p?.auth?.loggedIn === false ? `não logado — rode: ${p.loginHint}` : '';
  return (
    <button
      type="button"
      onClick={() => { if (p) setApp({ providerDialog: id }); }}
      title="Detalhes do CLI"
      className="flex min-w-0 flex-col gap-0.5 rounded-[10px] border border-border bg-surface-1 p-3.5 text-left transition-colors hover:border-border-strong"
    >
      <h3 className="mb-1 flex items-center gap-2 text-sm font-semibold text-foreground"><ProviderDot provider={id} />{pm.name}</h3>
      <div className="truncate text-xs text-muted-foreground">{!p ? 'verificando…' : !p.installed ? 'CLI não instalado' : p.version || ''}</div>
      {p?.installed
        ? login && <div className={p.auth?.loggedIn === false ? 'text-xs text-warn' : 'text-xs text-muted-foreground'}>{login}</div>
        : p && <div className="text-xs text-muted-foreground">instale: <code className="font-mono text-[11px] text-text-2">{p.installHint}</code></div>}
    </button>
  );
}

export function Welcome() {
  const providers = useApp((s) => s.providers);
  const apiAgents = useApp((s) => s.apiAgents);
  const newKeys = useShortcutKeys('session.new');
  const paletteKeys = useShortcutKeys('palette.toggle');
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto mt-[8vh] max-w-[720px] px-6 pb-10 text-text-2">
        <h1 className="mb-1.5 text-[22px] font-semibold text-foreground">Meu Workspace</h1>
        <p>
          Uma IDE para trabalhar com as suas assinaturas do Claude, ChatGPT e Google através dos CLIs oficiais — mostrando tudo:
          raciocínio, ferramentas, contexto, tokens e limites do plano.
        </p>
        <div className="mt-[18px] grid grid-cols-3 gap-3 max-md:grid-cols-1">
          {PROVIDERS.map((id) => <ProviderCard key={id} id={id} p={providers?.[id]} />)}
        </div>
        <button
          type="button"
          onClick={() => setApp({ apiAgentDialog: apiAgents.length ? { mode: 'list' } : { mode: 'edit' } })}
          className="mt-3 flex w-full min-w-0 items-center gap-3 rounded-[10px] border border-border bg-surface-1 p-3.5 text-left transition-colors hover:border-border-strong"
        >
          <Bot className="size-5 shrink-0 text-api" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-semibold text-foreground">Agentes de API</span>
            <span className="block truncate text-xs text-muted-foreground">
              {apiAgents.length
                ? apiAgents.map((a) => a.name).join(' · ')
                : 'OpenAI, Anthropic ou Ollama local com chave de API (cobrança por token), sem precisar de CLI'}
            </span>
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">{apiAgents.length ? 'gerenciar' : 'adicionar'}</span>
        </button>
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button onClick={() => A.addProjectFromFolder()}><FolderOpen /> Abrir pasta como projeto</Button>
          <Button variant="outline" onClick={() => A.openNewSession()}><Plus /> Nova sessão</Button>
          {newKeys.length > 0 && <span className="inline-flex items-center gap-1.5 text-muted-foreground">ou <ShortcutKeys id="session.new" /></span>}
        </div>
        {paletteKeys.length > 0 && (
          <p className="mt-4 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <ShortcutKeys id="palette.toggle" /> abre a paleta de comandos: sessões, projetos, arquivos abertos e ações.
          </p>
        )}
      </div>
    </div>
  );
}
