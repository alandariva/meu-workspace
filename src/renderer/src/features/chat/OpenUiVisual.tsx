import { useCallback, useState } from 'react';
import { Renderer, createLibrary, defineComponent, type OpenUIError } from '@openuidev/react-lang';
import { z } from 'zod/v4';

const cell = z.union([z.string(), z.number()]);
const numberFormat = new Intl.NumberFormat('pt-BR');
const display = (value: string | number | null | undefined) =>
  typeof value === 'number' ? numberFormat.format(value) : value ?? '—';

const Metric = defineComponent({
  name: 'Metric',
  description: 'One labeled value with optional context.',
  props: z.object({ label: z.string(), value: cell, detail: z.string().optional() }),
  component: ({ props }) => (
    <dl className="min-w-0 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
      <dt className="text-xs font-medium text-muted-foreground">{props.label}</dt>
      <dd className="text-2xl leading-tight font-semibold text-foreground tabular-nums">{display(props.value)}</dd>
      {props.detail && <dd className="mt-1 text-xs text-muted-foreground">{props.detail}</dd>}
    </dl>
  ),
});

const DataTable = defineComponent({
  name: 'DataTable',
  description: 'Compare rows of text and numbers using named columns.',
  props: z.object({ title: z.string(), columns: z.array(z.string()), rows: z.array(z.array(cell)) }),
  component: ({ props }) => {
    const columns = props.columns ?? [];
    const rows = props.rows ?? [];
    return (
      <div className="col-span-full min-w-0 overflow-auto rounded-lg border border-border">
        <table className="w-full text-left text-xs">
          <caption className="border-b border-border px-3 py-2 text-left font-semibold text-foreground">{props.title}</caption>
          <thead>
            <tr>{columns.map((label, i) => <th key={i} scope="col">{label}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((row, i) => <tr key={i}>{columns.map((_, j) => <td key={j}>{display(row?.[j])}</td>)}</tr>)}
          </tbody>
        </table>
      </div>
    );
  },
});

const BarChart = defineComponent({
  name: 'BarChart',
  description: 'Compare numeric values across equally ordered text labels.',
  props: z.object({ title: z.string(), labels: z.array(z.string()), values: z.array(z.number()) }),
  component: ({ props }) => {
    const data = (props.values ?? []).flatMap((value, i) => {
      const label = props.labels?.[i];
      return label != null && Number.isFinite(value) ? [{ id: i, label, value }] : [];
    });
    const magnitude = Math.max(1, ...data.map(({ value }) => Math.abs(value)));
    const scaled = data.map(({ value }) => value / magnitude);
    const min = Math.min(0, ...scaled);
    const max = Math.max(0, ...scaled);
    const span = max - min || 1;
    const zero = -min / span * 100;
    return (
      <figure className="col-span-full min-w-0 rounded-lg border border-border px-3 py-2.5">
        <figcaption className="mb-2 text-sm font-semibold text-foreground">{props.title}</figcaption>
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,5fr)_auto] items-center gap-x-3 gap-y-2 text-xs">
          {data.map(({ id, label, value }, i) => {
            const x = (scaled[i] - min) / span * 100;
            return (
              <div key={id} className="contents">
                <span>{label}</span>
                <span aria-hidden className="relative h-3 rounded bg-surface-3">
                  <span className="absolute inset-y-0 w-px bg-muted-foreground/70" style={{ left: `${zero}%` }} />
                  <span className="absolute inset-y-0 rounded bg-info" style={{ left: `${Math.min(x, zero)}%`, width: `${Math.abs(x - zero)}%` }} />
                </span>
                <span className="text-right text-foreground tabular-nums">{numberFormat.format(value)}</span>
              </div>
            );
          })}
        </div>
      </figure>
    );
  },
});

const Steps = defineComponent({
  name: 'Steps',
  description: 'An ordered list of steps or milestones.',
  props: z.object({ title: z.string(), items: z.array(z.string()) }),
  component: ({ props }) => (
    <section className="col-span-full min-w-0 rounded-lg border border-border px-3 py-2.5">
      <div className="text-sm font-semibold text-foreground">{props.title}</div>
      <ol className="text-xs">{(props.items ?? []).map((item, i) => <li key={i}>{item}</li>)}</ol>
    </section>
  ),
});

const Dashboard = defineComponent({
  name: 'Dashboard',
  description: 'An inline report containing metrics, tables, bar charts, and ordered lists.',
  props: z.object({ title: z.string(), children: z.array(z.union([Metric.ref, DataTable.ref, BarChart.ref, Steps.ref])) }),
  component: ({ props, renderNode }) => (
    <section aria-label={props.title || undefined} className="flex min-w-0 flex-col gap-2.5">
      {props.title && <div className="text-base font-semibold text-foreground">{props.title}</div>}
      <div className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,11rem),1fr))] gap-2">
        {renderNode(props.children ?? [])}
      </div>
    </section>
  ),
});

export const chatVisualLibrary = createLibrary({
  root: 'Dashboard',
  components: [Dashboard, Metric, DataTable, BarChart, Steps],
});

export default function OpenUiVisual({ source, streaming }: { source: string; streaming: boolean }) {
  const [invalidSource, setInvalidSource] = useState<string | null>(null);
  const report = useCallback((errors: OpenUIError[]) => setInvalidSource(errors.length ? source : null), [source]);
  return (
    <>
      <Renderer library={chatVisualLibrary} response={source} isStreaming={streaming} onError={report} publishObservability={false} />
      {!streaming && invalidSource === source && (
        <div role="status" className="mt-2 text-xs text-warn">Parte da visualização não pôde ser exibida. Consulte o código abaixo.</div>
      )}
    </>
  );
}
