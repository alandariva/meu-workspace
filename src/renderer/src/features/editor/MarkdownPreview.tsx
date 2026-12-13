// Read view of a .md file open in the editor: the text of the editor's model (saved or not) as a
// formatted document. Links and images are resolved from the file's folder; raw HTML is left out.
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type MouseEvent, type RefObject } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api } from '@/store/api';
import { remarkFileRefs } from '@/lib/file-refs.js';
import { HEADING_PREFIX, folderOf, localTarget, rehypeHeadingIds, splitFrontmatter } from '@/lib/md-preview.js';
import { MdLink, STANDALONE_COMPONENTS, urlTransform } from '@/features/chat/markdown';
import { FileBaseContext, FileRef, InLinkContext } from '@/features/files/file-actions';
import '@/features/chat/chat.css';
import type { monaco } from './monaco-setup';

const REMARK = [remarkGfm, remarkFileRefs];
const REHYPE = [rehypeHeadingIds];
const INLINE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp|svg\+xml)[;,]/i;
const WEB = /^(https?:|mailto:)/i;

/** Where each document was scrolled to, so switching tabs or modes comes back to the same place. */
const scrolls = new Map<string, number>();

const transform = (url: string, key: string) =>
  (key === 'src' && INLINE_IMAGE.test(url)) || /^[A-Za-z]:%5C/i.test(url) ? url : urlTransform(url);

function PreviewLink({ href = '', children, node, ...rest }: ComponentPropsWithoutRef<'a'> & { node?: unknown }) {
  // a path written in the text (remarkFileRefs), not a link of the document
  if ((rest as Record<string, unknown>)['data-mw-file']) return <MdLink {...rest} href={href} node={node}>{children}</MdLink>;
  const local = localTarget(href);
  if (local) {
    return (
      <FileRef raw={local.line ? `${local.path}:${local.line}` : local.path} variant="text">
        <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
      </FileRef>
    );
  }
  const anchor = href.startsWith('#');
  if (!anchor && !WEB.test(href)) return <>{children}</>;
  return (
    <InLinkContext.Provider value={true}>
      <a
        {...rest}
        href={href}
        title={anchor ? undefined : href}
        className="text-info underline-offset-2 hover:underline"
        onClick={(e) => {
          e.preventDefault();
          if (anchor) jumpTo(e, href.slice(1));
          else if (/^https?:\/\//i.test(href)) void api.openExternal(href);
        }}
      >
        {children}
      </a>
    </InLinkContext.Provider>
  );
}

/** Scrolls the document (only it) to a heading or footnote. */
function jumpTo(e: MouseEvent<HTMLElement>, fragment: string) {
  const scroller = e.currentTarget.closest<HTMLElement>('[data-md-scroll]');
  if (!scroller) return;
  let id = fragment;
  try { id = decodeURIComponent(fragment); } catch { /* keep as written */ }
  const target = id
    ? scroller.querySelector(`[id="${CSS.escape(HEADING_PREFIX + id.toLowerCase())}"], [id="${CSS.escape(id)}"]`)
    : null;
  scroller.scrollTop = target ? scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 12 : 0;
}

function PreviewImage({ src, alt, title }: ComponentPropsWithoutRef<'img'>) {
  const dir = useContext(FileBaseContext);
  const source = typeof src === 'string' ? src : '';
  const direct = /^https:/i.test(source) || INLINE_IMAGE.test(source) ? source : null;
  const local = direct ? null : localTarget(source)?.path ?? null;
  const [loaded, setLoaded] = useState<{ url?: string; failed?: boolean }>({});
  useEffect(() => {
    if (!local) return;
    let live = true;
    let url: string | undefined;
    setLoaded({});
    (async () => {
      const found = await api.locate(dir, local);
      const img = found && !found.dir ? await api.readImage(found.path) : null;
      if (!live) return;
      if (!img?.data) { setLoaded({ failed: true }); return; }
      url = URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mime }));
      setLoaded({ url });
    })().catch(() => { if (live) setLoaded({ failed: true }); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [local, dir]);
  const shown = direct || loaded.url;
  if (shown) return <img src={shown} alt={alt || ''} title={title} referrerPolicy="no-referrer" />;
  if (local && !loaded.failed) return <span className="text-xs text-faint">Carregando imagem…</span>;
  return <span className="rounded border border-border px-1.5 py-0.5 text-xs text-muted-foreground" title={source}>Imagem indisponível{alt ? `: ${alt}` : ''}</span>;
}

const COMPONENTS: Components = { ...STANDALONE_COMPONENTS, a: PreviewLink as any, img: PreviewImage as any };

const Document = memo(function Document({ text }: { text: string }) {
  const { fields, body } = useMemo(() => splitFrontmatter(text), [text]);
  return (
    <article className="mw-md mw-doc">
      {fields.length > 0 && (
        <dl className="mw-doc-meta">
          {fields.map(([key, value], i) => (
            <div key={i}><dt>{key}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      )}
      <ReactMarkdown remarkPlugins={REMARK} rehypePlugins={REHYPE} skipHtml urlTransform={transform} components={COMPONENTS}>{body}</ReactMarkdown>
      {!text.trim() && <p className="text-muted-foreground">Arquivo vazio.</p>}
    </article>
  );
});

export function MarkdownPreview({ path, model, scrollRef }: { path: string; model: monaco.editor.ITextModel; scrollRef: RefObject<HTMLDivElement | null> }) {
  const [text, setText] = useState(() => model.getValue());
  // Changes arrive when the file is reloaded from disk (an agent edited it).
  useEffect(() => {
    setText(model.getValue());
    const sub = model.onDidChangeContent(() => setText(model.getValue()));
    return () => sub.dispose();
  }, [model]);
  const restored = useRef(false);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!restored.current) { restored.current = true; el.scrollTop = scrolls.get(path) || 0; }
    el.focus({ preventScroll: true }); // arrows and Page Down scroll; the shortcuts keep working
  }, [path, scrollRef]);
  return (
    <div ref={scrollRef} data-md-scroll tabIndex={-1} className="h-full overflow-auto bg-background outline-none"
      onScroll={(e) => scrolls.set(path, e.currentTarget.scrollTop)}>
      <FileBaseContext.Provider value={folderOf(path)}>
        <Document text={text} />
      </FileBaseContext.Provider>
    </div>
  );
}
