// "Configurações": a window with the sections on the left (and a search over every setting) and
// the chosen section on the right. Every change is saved as it is made; there is no "Salvar".
// Opened from the gear in the sidebar, the command palette or the settings.open shortcut (Ctrl+,).
import { useEffect, useMemo, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useApp, useBindings, type SettingsSection } from '@/store/app-store';
import * as A from '@/store/actions';
import { shortcutsSuspended } from '@/features/shortcuts/keymap';
import { SECTIONS, buildIndex, searchIndex } from './settings-index';
import { SettingsFilter } from './settings-ui';
import { AppearanceSection } from './AppearanceSection';
import { ConversationSection } from './ConversationSection';
import { AgentsSection } from './AgentsSection';
import { ShortcutsSection } from './ShortcutsSection';
import { StorageSection } from './StorageSection';

const SEARCH_ID = 'settings-search';

const CONTENT: Record<SettingsSection, () => React.JSX.Element | null> = {
  appearance: AppearanceSection,
  conversation: ConversationSection,
  agents: AgentsSection,
  shortcuts: ShortcutsSection,
  storage: StorageSection,
};

function SettingsBody({ section }: { section: SettingsSection }) {
  const [query, setQuery] = useState('');
  const bindings = useBindings();
  const index = useMemo(() => buildIndex(bindings), [bindings]);
  const matches = useMemo(() => searchIndex(index, query), [index, query]);
  const scroller = useRef<HTMLDivElement>(null);
  const counts = useMemo(() => {
    const out = new Map<SettingsSection, number>();
    if (matches) for (const e of index) if (matches.has(e.id)) out.set(e.section, (out.get(e.section) || 0) + 1);
    return out;
  }, [index, matches]);

  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); }, [section]);

  const go = (id: SettingsSection) => { setQuery(''); A.openSettings(id); };
  const shown = matches ? SECTIONS.filter((s) => counts.get(s.id)) : SECTIONS.filter((s) => s.id === section);

  return (
    <div className="flex min-h-0 flex-1">
      <nav aria-label="Seções das configurações" className="flex w-[232px] shrink-0 flex-col gap-0.5 border-r border-border bg-surface-1 p-3">
        <label className="relative mb-3 block">
          <span className="sr-only">Procurar nas configurações</span>
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            id={SEARCH_ID}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); } }}
            placeholder="Procurar"
            className="h-8 w-full rounded-md border border-transparent bg-surface-3 pr-7 pl-8 text-[13px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40"
          />
          {query && (
            <button
              type="button"
              aria-label="Limpar a busca"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          )}
        </label>
        {SECTIONS.map((s) => {
          const Icon = s.icon;
          const count = counts.get(s.id) || 0;
          const current = !matches && s.id === section;
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => go(s.id)}
              aria-current={current ? 'page' : undefined}
              className={cn(
                'flex h-8 items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40',
                current ? 'bg-surface-3 font-medium text-foreground' : 'text-text-2 hover:bg-surface-2 hover:text-foreground',
                matches && !count && 'opacity-45',
              )}
            >
              <Icon className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{s.label}</span>
              {matches && count > 0 && <span className="rounded-full bg-primary/15 px-1.5 text-[10.5px] leading-4 font-medium text-primary tabular-nums">{count}</span>}
            </button>
          );
        })}
        <p className="mt-auto px-1 pt-3 text-[11px] leading-relaxed text-muted-foreground">As mudanças são salvas na hora.</p>
      </nav>
      <div ref={scroller} className="min-w-0 flex-1 overflow-y-auto">
        <SettingsFilter.Provider value={matches}>
          <div className="mx-auto max-w-[720px] px-8 pt-6 pb-10">
            {shown.length === 0 && (
              <div className="py-16 text-center text-sm text-muted-foreground">
                Nada encontrado para “{query.trim()}”.
              </div>
            )}
            {shown.map((s) => {
              const Body = CONTENT[s.id];
              return (
                <div key={s.id} className={cn(matches && 'mb-10 last:mb-0')}>
                  <header className="mb-5">
                    <h2 className="text-[17px] font-semibold text-foreground">{s.label}</h2>
                    {!matches && <p className="mt-1 text-xs text-muted-foreground">{s.description}</p>}
                  </header>
                  <Body />
                </div>
              );
            })}
          </div>
        </SettingsFilter.Provider>
      </div>
    </div>
  );
}

export function SettingsDialog() {
  const state = useApp((s) => s.settingsDialog);
  return (
    <Dialog open={!!state} onOpenChange={(open) => { if (!open) A.closeSettings(); }}>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(e) => { if (shortcutsSuspended()) e.preventDefault(); }}
        onOpenAutoFocus={(e) => { e.preventDefault(); document.getElementById(SEARCH_ID)?.focus(); }}
        className="flex h-[min(700px,calc(100vh-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[960px]"
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-border pr-3 pl-5">
          <DialogTitle className="text-[15px] font-semibold">Configurações</DialogTitle>
          <DialogDescription className="sr-only">Preferências e armazenamento do Meu Workspace.</DialogDescription>
          <DialogClose
            aria-label="Fechar"
            className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-surface-3 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
          >
            <X className="size-4" />
          </DialogClose>
        </div>
        {state && <SettingsBody section={state.section} />}
      </DialogContent>
    </Dialog>
  );
}
