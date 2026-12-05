// File editor shown when the active center tab is a file path. Monaco (and all its languages) is
// a large chunk, so it is loaded on demand the first time a file is opened (see MonacoPane).
import { Component, lazy, Suspense, useRef, type ReactNode } from 'react';
import { AlertTriangle, ExternalLink, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useApp } from '@/store/app-store';

const MonacoPane = lazy(() => import('./MonacoPane'));

export class EditorBoundary extends Component<{ path: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { console.error('Editor:', error); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-10 text-center text-muted-foreground">
        <AlertTriangle className="size-8 text-warn" />
        <div className="max-w-xl text-sm">O editor não pôde ser carregado: {this.state.error.message}</div>
        <div className="flex gap-2">
          <Button variant="secondary" size="sm" onClick={() => window.api.openPath(this.props.path).catch(() => {})}>
            <ExternalLink /> Abrir com app padrão
          </Button>
          <Button variant="ghost" size="sm" onClick={() => this.setState({ error: null })}>Tentar de novo</Button>
        </div>
      </div>
    );
  }
}

export function EditorView() {
  const activeTab = useApp((s) => s.activeTab);
  const tabs = useApp((s) => s.tabs);
  // While the chat tab is in front this view is hidden but stays mounted on the last file.
  const last = useRef<string | null>(null);
  if (activeTab !== 'chat' && activeTab !== 'kb' && activeTab !== 'diff') last.current = activeTab;
  else if (last.current && !tabs.includes(last.current)) last.current = tabs[tabs.length - 1] || null;
  const path = last.current;
  if (!path) return null;
  return (
    <EditorBoundary path={path}>
      <Suspense fallback={<div className="flex h-full items-center justify-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Carregando editor…</div>}>
        <MonacoPane path={path} />
      </Suspense>
    </EditorBoundary>
  );
}
