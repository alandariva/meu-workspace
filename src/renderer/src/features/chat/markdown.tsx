// Markdown for assistant text (react-markdown + remark-gfm). Inside a message part it renders
// through assistant-ui's MarkdownTextPrimitive (reads the part text from the runtime and
// memoizes the parse); elsewhere (plan approvals) through react-markdown directly. Code blocks
// are highlighted by shiki once complete, with a copy button; links open in the browser. Paths of
// files (in text, inline code or a link target) become file links once found on disk (FileRef).
import { Component, createContext, lazy, memo, Suspense, useContext, useEffect, useMemo, useState, type ComponentPropsWithoutRef, type CSSProperties, type ReactNode } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MarkdownTextPrimitive, type SyntaxHighlighterProps } from '@assistant-ui/react-markdown';
import { Check, Copy } from 'lucide-react';
import { api } from '@/store/api';
import { cn } from '@/lib/utils';
import { looksLikePath, remarkFileRefs } from '@/lib/file-refs.js';
import { FileRef, InLinkContext } from '@/features/files/file-actions';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { ZoomableImage } from '@/features/files/ZoomableImage';
import { useHighlight } from './highlight';

const REMARK = [remarkGfm, remarkFileRefs];
const OpenUiVisual = lazy(() => import('./OpenUiVisual'));
const MermaidDiagram = lazy(() => import('./MermaidDiagram'));
const MAX_VISUAL_SOURCE = 20_000;

/** Keeps link targets that are local paths ("C:\\x\\a.ts", file:///…), which the default drops. */
export const urlTransform = (url: string) => (/^[A-Za-z]:[\\/]/.test(url) || /^file:\/\//i.test(url) ? url : defaultUrlTransform(url));

const decode = (s: string) => { try { return decodeURI(s); } catch { return s; } };

/** The full text being rendered and whether it is final (to know if the last fence is open). */
const MdStreamCtx = createContext<{ text: string; done: boolean }>({ text: '', done: true });

const FENCE = /^ {0,3}(`{3,}|~{3,})/gm;
function blockIsOpen(text: string, done: boolean, node: any): boolean {
  if (done) return false;
  const fences = text.match(FENCE)?.length || 0;
  if (fences % 2 === 0) return false;
  const end = node?.position?.end?.offset;
  return end == null || end >= text.trimEnd().length;
}

export function CopyButton({ text, className, label }: { text: string; className?: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  if (!navigator.clipboard) return null;
  return (
    <button
      type="button"
      className={cn('inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-surface-hover hover:text-foreground', className)}
      title="Copiar"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {});
      }}
    >
      {copied ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
      {label !== undefined ? label : copied ? 'copiado' : 'copiar'}
    </button>
  );
}

/** A fenced code block: language label + copy, shiki colors once the fence is closed. */
export const CodeBlock = memo(function CodeBlock({ language, code, node }: { language: string; code: string; node?: any }) {
  const stream = useContext(MdStreamCtx);
  const src = code.endsWith('\n') ? code.slice(0, -1) : code;
  const open = blockIsOpen(stream.text, stream.done, node);
  const hl = useHighlight(src, language, !open);
  return (
    <div className="mw-code group/code relative my-2 overflow-hidden rounded-lg border border-border bg-code">
      <div className="flex h-6 items-center justify-between border-b border-border/70 pr-1 pl-2.5 text-[11px] text-muted-foreground">
        <span className="font-mono">{language || 'texto'}</span>
        <CopyButton text={src} className="opacity-60 group-hover/code:opacity-100" />
      </div>
      <pre className="m-0 overflow-x-auto px-3 py-2 font-mono text-[12.5px] leading-[1.55]">
        <code>
          {hl
            ? hl.tokens.map((line, i) => (
              <span key={i}>
                {line.map((t, j) => (
                  <span key={j} className="mw-token" style={t.htmlStyle as CSSProperties}>{t.content}</span>
                ))}
                {i < hl.tokens.length - 1 ? '\n' : null}
              </span>
            ))
            : src}
        </code>
      </pre>
    </div>
  );
});

export function MdLink({ href, children, node: _node, ...rest }: ComponentPropsWithoutRef<'a'> & { node?: unknown }) {
  // a path found in plain text (remarkFileRefs) or a link to a local file: [x](src/a.ts:12)
  const marked = (rest as Record<string, unknown>)['data-mw-file'];
  if (typeof marked === 'string') return <FileRef raw={marked} variant="text">{children}</FileRef>;
  if (href && !/^(https?:|mailto:|#)/i.test(href) && looksLikePath(decode(href))) {
    return <FileRef raw={decode(href)} variant="text"><InLinkContext.Provider value={true}>{children}</InLinkContext.Provider></FileRef>;
  }
  if (!api) {
    return href && /^(https?:|mailto:)/i.test(href)
      ? <a className="text-info underline" href={href} target="_blank" rel="noopener noreferrer">{children}</a>
      : <>{children}</>;
  }
  return (
    <InLinkContext.Provider value={true}>
    <a
      {...rest}
      href={href}
      title={href}
      className="text-info underline-offset-2 hover:underline"
      onClick={(e) => {
        e.preventDefault();
        if (href && /^https?:\/\//i.test(href)) void api.openExternal(href);
      }}
    >
      {children}
    </a>
    </InLinkContext.Provider>
  );
}

/** Inline code holding a path of a file (`src/a.ts:12`, `package.json`) is a file link once found. */
function codeText(children: ReactNode): string | null {
  const t = Array.isArray(children) && children.length === 1 ? children[0] : children;
  return typeof t === 'string' && looksLikePath(t) ? t : null;
}

function InlineCode({ node: _node, className, children, ...rest }: ComponentPropsWithoutRef<'code'> & { node?: unknown }) {
  const p = codeText(children);
  if (p) return <FileRef raw={p} variant="code" className={className}>{children}</FileRef>;
  return <code {...rest} className={cn('mw-inline-code', className)}>{children}</code>;
}

function PartSyntaxHighlighter({ language, code, node }: SyntaxHighlighterProps) {
  return <CodeBlock language={language} code={code} node={node} />;
}

class VisualBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed
      ? <div role="status" className="text-xs text-warn">Não foi possível abrir a visualização. Consulte o código abaixo.</div>
      : this.props.children;
  }
}

function OpenUiFence({ language, code, node }: SyntaxHighlighterProps) {
  const stream = useContext(MdStreamCtx);
  const source = code.trim();
  const streaming = blockIsOpen(stream.text, stream.done, node);
  if (source.length > MAX_VISUAL_SOURCE) return <CodeBlock language={language} code={code} node={node} />;
  return (
    <div className="mw-openui my-2 min-w-0 rounded-xl border border-border bg-background px-3 py-3">
      <VisualBoundary>
        <Suspense fallback={<div className="text-xs text-muted-foreground">Carregando visualização…</div>}>
          <OpenUiVisual source={source} streaming={streaming} />
        </Suspense>
      </VisualBoundary>
      <details className="mt-2 text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer hover:text-foreground">Código OpenUI</summary>
        <CodeBlock language={language} code={code} node={node} />
      </details>
    </div>
  );
}

function MermaidFence({ language, code, node }: Pick<SyntaxHighlighterProps, 'language' | 'code' | 'node'>) {
  const { text, done } = useContext(MdStreamCtx);
  const source = code.trim();
  if (!source || source.length > MAX_VISUAL_SOURCE || blockIsOpen(text, done, node)) {
    return <CodeBlock language={language} code={code} node={node} />;
  }
  return (
    <div className="my-2 min-w-0 rounded-xl border border-border bg-background px-3 py-3">
      <VisualBoundary>
        <Suspense fallback={<div className="text-xs text-muted-foreground">Carregando diagrama…</div>}>
          <MermaidDiagram source={source} />
        </Suspense>
      </VisualBoundary>
      <details className="mt-2 text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer hover:text-foreground">Código Mermaid</summary>
        <CodeBlock language={language} code={code} node={node} />
      </details>
    </div>
  );
}

const NoHeader = () => null;

const PART_COMPONENTS = { a: MdLink, code: InlineCode, SyntaxHighlighter: PartSyntaxHighlighter, CodeHeader: NoHeader };
const FENCED_COMPONENTS = {
  openui: { SyntaxHighlighter: OpenUiFence },
  'openui-lang': { SyntaxHighlighter: OpenUiFence },
  mermaid: { SyntaxHighlighter: MermaidFence },
};

/**
 * Markdown of the current assistant-ui text part (must render inside MessagePrimitive.Parts).
 * `text` / `done` come from our own part so open code fences stay plain until they close.
 */
export function PartMarkdown({ text, done, className }: { text: string; done: boolean; className?: string }) {
  const ctx = useMemo(() => ({ text, done }), [text, done]);
  return (
    <MdStreamCtx.Provider value={ctx}>
      <MarkdownTextPrimitive
        className={cn('mw-md', !done && 'mw-cursor', className)}
        smooth={false}
        remarkPlugins={REMARK}
        urlTransform={urlTransform}
        components={PART_COMPONENTS}
        componentsByLanguage={FENCED_COMPONENTS}
      />
    </MdStreamCtx.Provider>
  );
}

// ---- standalone (outside a message part) ----------------------------------------------
const InPre = createContext(false);
function StandalonePre({ children }: { children?: ReactNode }) {
  return <InPre.Provider value={true}>{children}</InPre.Provider>;
}
function StandaloneCode({ className, children, node, ...rest }: ComponentPropsWithoutRef<'code'> & { node?: any }) {
  const inPre = useContext(InPre);
  if (!inPre) return <InlineCode {...rest} className={className}>{children}</InlineCode>;
  const lang = /(?:^|\s)language-(\S+)/.exec(className || '')?.[1] || '';
  if (lang.toLowerCase() === 'mermaid') return <MermaidFence language={lang} code={String(children ?? '')} node={node} />;
  return <CodeBlock language={lang} code={String(children ?? '')} node={node} />;
}
export const STANDALONE_COMPONENTS: Components = { a: MdLink as any, pre: StandalonePre as any, code: StandaloneCode as any };
const TEXT_ONLY_COMPONENTS: Components = { ...STANDALONE_COMPONENTS, img: ({ alt }) => <>{alt}</> };
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,[a-z0-9+/=\s]+$/i;
const mobileUrlTransform: UrlTransform = (url, key, node) =>
  key === 'src' && node.tagName === 'img' ? url : urlTransform(url);
type MarkdownImageLoader = (source: string, signal: AbortSignal) => Promise<Blob>;
const MarkdownImageContext = createContext<MarkdownImageLoader | undefined>(undefined);

function LocalMarkdownImage({ source, label, load }: { source: string; label: string; load: MarkdownImageLoader }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ url?: string; error?: string }>();
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    let url: string | undefined;
    setResult(undefined);
    load(source, abort.signal).then((blob) => {
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setResult({ url });
    }, (error: Error) => { if (!abort.signal.aborted) setResult({ error: error.message }); });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [open, source, load]);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <button type="button" className="my-1 inline-flex rounded-md border bg-surface-2 px-2 py-1 text-info">Abrir imagem · {label}</button>
    </DialogTrigger>
    <DialogContent aria-describedby={undefined} className="w-[94vw] sm:max-w-4xl">
      <DialogTitle className="mr-5 break-all">{label}</DialogTitle>
      <div className="h-[60dvh] overflow-hidden rounded-md bg-black/40">
        {result?.url ? <ZoomableImage src={result.url} alt={label} onError={() => setResult({ error: 'Não foi possível abrir a imagem.' })} />
          : <p role="status" className="p-4 text-sm text-muted-foreground">{result?.error || 'Carregando imagem…'}</p>}
      </div>
    </DialogContent>
  </Dialog>;
}

const MOBILE_COMPONENTS: Components = {
  ...STANDALONE_COMPONENTS,
  img: function MobileImage({ src, alt }) {
    const load = useContext(MarkdownImageContext);
    if (src && (/^https:\/\//i.test(src) || INLINE_IMAGE.test(src))) {
      return <img src={src} alt={alt || 'Imagem'} loading="lazy" referrerPolicy="no-referrer" className="my-2 max-h-[70dvh] max-w-full rounded-md object-contain" />;
    }
    if (load && src && /\.(png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i.test(src) && !/^(?:[a-z][\w+.-]+:|\/\/)/i.test(src.replace(/^file:\/\/|^[a-z]:[\\/]/i, ''))) {
      return <LocalMarkdownImage source={src} label={alt || src.split(/[\\/]/).pop() || 'Imagem'} load={load} />;
    }
    return <>{alt}</>;
  },
};

export const Markdown = memo(function Markdown({ text, className, allowImages = true, imageLoader }: {
  text: string; className?: string; allowImages?: boolean; imageLoader?: MarkdownImageLoader;
}) {
  return (
    <div className={cn('mw-md', className)}>
      <MarkdownImageContext.Provider value={imageLoader}>
        <ReactMarkdown remarkPlugins={REMARK} urlTransform={api ? urlTransform : mobileUrlTransform}
          components={allowImages ? (api ? STANDALONE_COMPONENTS : MOBILE_COMPONENTS) : TEXT_ONLY_COMPONENTS}>{text}</ReactMarkdown>
      </MarkdownImageContext.Provider>
    </div>
  );
});
