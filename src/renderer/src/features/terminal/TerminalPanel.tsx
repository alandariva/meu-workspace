// Terminal area of the bottom drawer (lazy-loaded with xterm). One host per terminal; only the
// active one is visible. Hosts adopt the persistent xterm element of their terminal, so closing
// the drawer or switching drawer tabs never destroys a running shell.
import { memo, useEffect, useRef } from 'react';
import { Plus, TerminalSquare } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useTerms } from './term-store';
import { attachTerminal, fitTerminal, focusTerminal, newTerminal } from './terminal-runtime';

const TermHost = memo(function TermHost({ termKey, active, visible }: { termKey: string; active: boolean; visible: boolean }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = ref.current!;
    attachTerminal(termKey, host);
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => attachTerminal(termKey, host));
    });
    ro.observe(host);
    return () => { ro.disconnect(); cancelAnimationFrame(raf); };
  }, [termKey]);

  useEffect(() => {
    if (!active || !visible) return;
    const host = ref.current!;
    const raf = requestAnimationFrame(() => { attachTerminal(termKey, host); fitTerminal(termKey); focusTerminal(termKey); });
    return () => cancelAnimationFrame(raf);
  }, [termKey, active, visible]);

  return <div ref={ref} className={cn('absolute inset-0 overflow-hidden', !active && 'hidden')} />;
});

export default function TerminalPanel({ visible }: { visible: boolean }) {
  const list = useTerms((s) => s.list);
  const active = useTerms((s) => s.active);

  // Opening the terminal tab with no terminal starts one (closing the last one does not).
  const wasVisible = useRef(false);
  useEffect(() => {
    if (visible && !wasVisible.current && useTerms.getState().list.length === 0) newTerminal();
    wasVisible.current = visible;
  }, [visible]);

  return (
    <div className="relative h-full bg-background">
      {list.map((t) => <TermHost key={t.key} termKey={t.key} active={t.key === active} visible={visible} />)}
      {list.length === 0 && (
        <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
          <TerminalSquare className="size-7 text-faint" />
          <div className="text-xs">Nenhum terminal aberto.</div>
          <Button size="sm" variant="secondary" onClick={() => newTerminal()}><Plus /> Novo terminal</Button>
        </div>
      )}
    </div>
  );
}
