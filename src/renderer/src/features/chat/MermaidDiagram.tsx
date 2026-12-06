import { useEffect, useState } from 'react';
import mermaid from 'mermaid';
import { useTheme, type Theme } from '@/theme/theme';

const secure = [...new Set([...(mermaid.mermaidAPI.defaultConfig.secure ?? []),
  'startOnLoad', 'securityLevel', 'maxTextSize', 'maxEdges', 'suppressErrorRendering',
  'htmlLabels', 'themeCSS', 'themeVariables', 'dompurifyConfig',
])];
let nextId = 0;
// Mermaid shares its configuration and temporary DOM between renders.
let renders = Promise.resolve();

function renderDiagram(source: string, theme: Theme, signal: AbortSignal) {
  const task = renders.then(async () => {
    if (signal.aborted) return;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      secure,
      htmlLabels: false,
      suppressErrorRendering: true,
      maxEdges: 500,
      theme: theme === 'dark' ? 'dark' : 'default',
    });
    const scratch = document.createElement('div');
    scratch.style.cssText = 'position:fixed;left:-10000px;top:0;visibility:hidden;pointer-events:none';
    scratch.setAttribute('aria-hidden', 'true');
    document.body.append(scratch);
    try {
      const { svg } = await mermaid.render(`mw-mermaid-${++nextId}`, source, scratch);
      const viewBox = /\bviewBox="([^"]+)"/.exec(svg)?.[1];
      const width = Number(viewBox?.trim().split(/\s+/)[2]);
      return {
        src: `data:image/svg+xml,${encodeURIComponent(svg)}`,
        width: Number.isFinite(width) && width > 0 ? Math.ceil(width) : undefined,
      };
    } finally {
      scratch.remove();
    }
  });
  renders = task.then(() => undefined, () => undefined);
  return task;
}

type Diagram = NonNullable<Awaited<ReturnType<typeof renderDiagram>>>;

export default function MermaidDiagram({ source }: { source: string }) {
  const theme = useTheme();
  const [result, setResult] = useState<{ source: string; theme: Theme; diagram?: Diagram } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void renderDiagram(source, theme, controller.signal).then(
      (diagram) => { if (!controller.signal.aborted) setResult({ source, theme, diagram }); },
      () => { if (!controller.signal.aborted) setResult({ source, theme }); },
    );
    return () => controller.abort();
  }, [source, theme]);

  if (result?.source !== source || result.theme !== theme) {
    return <div role="status" className="text-xs text-muted-foreground">Carregando diagrama…</div>;
  }
  if (!result.diagram) {
    return <div role="status" className="text-xs text-warn">Não foi possível renderizar o diagrama. Consulte o código abaixo.</div>;
  }
  // Keep the generated SVG in image mode, where links and script are inactive.
  return <div className="max-h-[36rem] overflow-auto">
    <img className="mx-auto block h-auto max-w-full" alt="Diagrama Mermaid" src={result.diagram.src} width={result.diagram.width} />
  </div>;
}
