// Read view of a note body: Markdown (GFM) with [[wikilinks]] that open notes and task
// checkboxes that toggle the task line in the file.
import { memo, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@/lib/utils';
import { api } from '@/store/api';
import type { KbNote } from '@/store/types';
import { CodeBlock } from '@/features/chat/markdown';
import { noteBySlug, unlink } from './kb-store';

const REMARK = [remarkGfm];
const WIKILINK = /(!?)\[\[([^\]\n]+?)\]\]/g;

// [[target|alias]] -> [alias](#kb:target); without an alias the label is the note's title.
function linkify(body: string, notes: KbNote[]): string {
  return body.replace(WIKILINK, (_m, bang: string, inner: string) => {
    const [target, alias] = inner.split('|');
    const label = (alias || noteBySlug(notes, target)?.titulo || target).replace(/[[\]]/g, '').trim();
    return `${bang ? '📎 ' : ''}[${label}](#kb:${encodeURIComponent(unlink(target))})`;
  });
}

interface Props {
  body: string;
  notes: KbNote[];
  onOpen: (path: string) => void;
  onToggleTask?: (bodyLine: number, done: boolean) => void;
  className?: string;
}

export const KbMarkdown = memo(function KbMarkdown({ body, notes, onOpen, onToggleTask, className }: Props) {
  const text = useMemo(() => linkify(body, notes), [body, notes]);
  const components = useMemo<Components>(() => ({
    a: ({ href, children }) => {
      if (href?.startsWith('#kb:')) {
        const target = decodeURIComponent(href.slice(4));
        const n = noteBySlug(notes, target);
        return (
          <a
            href={href}
            className={cn('mw-wikilink', !n && 'mw-wikilink-missing')}
            title={n ? `${n.titulo}${n.resumo ? ` — ${n.resumo}` : ''}` : `"${target}" ainda não tem nota`}
            onClick={(e) => { e.preventDefault(); if (n) onOpen(n.path); }}
          >
            {children}
          </a>
        );
      }
      return (
        <a href={href} title={href} onClick={(e) => { e.preventDefault(); if (href && /^https?:/.test(href)) void api.openExternal(href); }}>
          {children}
        </a>
      );
    },
    li: ({ node, className: cls, children }) => {
      const task = String(cls || '').includes('task-list-item');
      if (!task) return <li className={cls}>{children}</li>;
      const checked = !!(node as any)?.children?.find((c: any) => c.tagName === 'input')?.properties?.checked;
      const line = ((node as any)?.position?.start?.line ?? 1) - 1;
      const rest = (Array.isArray(children) ? children : [children]).filter((c: any) => !(c && typeof c === 'object' && c.type === 'input'));
      return (
        <li className={cn(cls, 'mw-task', checked && 'mw-task-done')}>
          <input type="checkbox" checked={checked} disabled={!onToggleTask} onChange={() => onToggleTask?.(line, !checked)} />
          {rest as ReactNode}
        </li>
      );
    },
    pre: ({ children }) => <>{children}</>,
    code: ({ className: cls, children, node }) => {
      const lang = /(?:^|\s)language-(\S+)/.exec(cls || '')?.[1];
      const block = lang || String(children ?? '').includes('\n');
      return block ? <CodeBlock language={lang || ''} code={String(children ?? '').replace(/\n$/, '')} node={node} /> : <code className="mw-inline-code">{children}</code>;
    },
  }), [notes, onOpen, onToggleTask]);
  return (
    <div className={cn('mw-md mw-kb-md', className)}>
      <ReactMarkdown remarkPlugins={REMARK} components={components}>{text}</ReactMarkdown>
    </div>
  );
});
