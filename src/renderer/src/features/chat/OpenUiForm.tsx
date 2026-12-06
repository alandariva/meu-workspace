import { createContext, Fragment, useContext, useId, useState } from 'react';
import { FormNameContext, Renderer, createLibrary, defineComponent, useGetFieldValue, useSetDefaultValue, useStateField, useTriggerAction, type OpenUIError } from '@openuidev/react-lang';
import { z } from 'zod/v4';
import { Button } from '@/components/ui/button';
import { Markdown } from './markdown';

export interface SurfaceAction {
  name: string;
  context: Record<string, unknown>;
}

export type ValidateForm = (name: string, getValue: (name: string) => unknown) => string[];

const FORM_NAME = 'workspace';
const SUBMIT = 'workspace_submit';
const ValidationContext = createContext<ValidateForm | undefined>(undefined);
const INPUT = 'w-full min-w-0 rounded-md border border-border bg-surface-1 px-2 py-1.5 text-foreground outline-none focus:border-ring disabled:opacity-60';
const FIELD = 'flex min-w-0 flex-col gap-1';
const EMPTY: string[] = [];
const validName = (name: unknown): name is string =>
  typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) && !(name in Object.prototype);

function useFormField<T extends string | boolean | string[]>(name: string, initial: T) {
  const field = useStateField<T>(name);
  useSetDefaultValue({
    formName: FORM_NAME, name, componentType: typeof initial,
    existingValue: field.value, defaultValue: name ? initial : undefined,
  });
  return { value: field.value ?? initial, setValue: field.setValue };
}

const pad = (value: number) => String(value).padStart(2, '0');

function toLocalDateInput(value: string, kind: string) {
  if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(value)) {
    return value.slice(0, kind === 'date' ? 10 : 16);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return kind === 'date' ? day : `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function withLocalOffset(value: string) {
  const offset = -new Date(value).getTimezoneOffset();
  if (!Number.isFinite(offset)) return value;
  const time = value.length === 16 ? `${value}:00` : value;
  return `${time}${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

function TextControl({ name, label, initial, kind, placeholder }: {
  name: string; label: string; initial?: string; kind?: string; placeholder?: string;
}) {
  const id = useId();
  const field = useFormField(validName(name) ? name : '', initial ?? '');
  if (!validName(name)) return null;
  const value = kind === 'date' || kind === 'datetime-local' ? toLocalDateInput(field.value, kind) : field.value;
  const input = { id, value, placeholder, className: INPUT, autoComplete: kind === 'password' ? 'off' : undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      field.setValue(kind === 'datetime-local' ? withLocalOffset(e.target.value) : e.target.value) };
  return <div className={FIELD}>
    <label htmlFor={id} className="font-medium">{label}</label>
    {kind === 'textarea' ? <textarea {...input} rows={3} /> : <input {...input}
      type={kind === 'decimal' ? 'text' : kind || 'text'} inputMode={kind === 'decimal' ? 'decimal' : undefined} />}
  </div>;
}

const InputField = defineComponent({
  name: 'InputField',
  description: 'A text, password, decimal, date, datetime or multiline field.',
  props: z.object({ name: z.string(), label: z.string(), initial: z.string(),
    kind: z.enum(['text', 'password', 'decimal', 'date', 'datetime-local', 'textarea']), placeholder: z.string() }),
  component: ({ props }) => <TextControl {...props} />,
});

const Toggle = defineComponent({
  name: 'Toggle',
  description: 'A boolean checkbox.',
  props: z.object({ name: z.string(), label: z.string(), initial: z.boolean().optional() }),
  component: ({ props }) => {
    const field = useFormField(validName(props.name) ? props.name : '', props.initial ?? false);
    if (!validName(props.name)) return null;
    return <label className="flex items-center gap-2">
      <input type="checkbox" checked={field.value} onChange={(e) => field.setValue(e.target.checked)} />{props.label}
    </label>;
  },
});

const ChoiceGroup = defineComponent({
  name: 'ChoiceGroup',
  description: 'Radio buttons or checkboxes with labels, values and descriptions.',
  props: z.object({ name: z.string(), label: z.string(), options: z.array(z.tuple([z.string(), z.string(), z.string()])),
    initial: z.array(z.string()).optional(), multiple: z.boolean().optional(), hideLabel: z.boolean().optional() }),
  component: ({ props }) => {
    const id = useId();
    const field = useFormField(validName(props.name) ? props.name : '', props.initial ?? EMPTY);
    if (!validName(props.name)) return null;
    const selected = Array.isArray(field.value) ? field.value : EMPTY;
    return <fieldset className={FIELD}>
      <legend className={props.hideLabel ? 'sr-only' : 'font-medium'}>{props.label}</legend>
      {(props.options ?? []).map(([label, value, detail], i) => (
        <label key={i} className="flex items-start gap-2 rounded-md border border-border bg-surface-1 px-2 py-1.5 has-checked:border-ring">
          <input className="mt-0.5" name={id} type={props.multiple ? 'checkbox' : 'radio'} checked={selected.includes(value)}
            onChange={(event) => {
              if (!props.multiple) field.setValue([value]);
              else if (event.target.checked) field.setValue([...selected, value]);
              else field.setValue(selected.filter((item) => item !== value));
            }} />
          <span>{label}{detail && <span className="block text-xs text-muted-foreground">{detail}</span>}</span>
        </label>
      ))}
    </fieldset>;
  },
});

const Details = defineComponent({
  name: 'Details',
  description: 'Markdown content for a request, with an optional caption style.',
  props: z.object({ text: z.string(), caption: z.boolean().optional() }),
  component: ({ props }) => <Markdown text={props.text} allowImages={false}
    className={props.caption ? 'text-xs text-muted-foreground' : 'min-w-0 break-words'} />,
});

const Submit = defineComponent({
  name: 'Submit',
  description: 'Send the form values and the action name back to the agent.',
  props: z.object({ label: z.string(), name: z.string(), style: z.enum(['primary', 'secondary', 'danger']).optional() }),
  component: ({ props }) => {
    const trigger = useTriggerAction();
    const validate = useContext(ValidationContext);
    const getField = useGetFieldValue();
    const errors = validate?.(props.name, (name) => getField(FORM_NAME, name)) ?? [];
    return <div>
      <Button type="button" size="sm" variant={props.style === 'danger' ? 'destructive' : props.style === 'secondary' ? 'secondary' : 'default'}
        disabled={!validName(props.name) || errors.length > 0}
        onClick={() => void trigger(props.label, FORM_NAME, { type: SUBMIT, params: { name: props.name } })}>
        {props.label}
      </Button>
      {errors.length > 0 && <ul className="mt-1 text-xs text-warn" aria-live="polite">
        {errors.map((error, i) => <li key={i}>{error}</li>)}
      </ul>}
    </div>;
  },
});

const Form = defineComponent({
  name: 'Form',
  description: 'A form with a title and its fields and buttons.',
  props: z.object({ title: z.string(), children: z.array(z.union([
    InputField.ref, Toggle.ref, ChoiceGroup.ref, Details.ref,
  ])), actions: z.array(Submit.ref) }),
  component: ({ props, renderNode }) => (
    <FormNameContext.Provider value={FORM_NAME}>
      <section className="flex min-w-0 flex-col gap-2.5" aria-label={props.title || undefined}>
        {props.title && <div className="font-semibold">{props.title}</div>}
        {(props.children ?? []).map((child, i) => <Fragment key={i}>{renderNode(child)}</Fragment>)}
        {!!props.actions?.length && <div className="flex flex-wrap items-start gap-2">
          {props.actions.map((child, i) => <Fragment key={i}>{renderNode(child)}</Fragment>)}
        </div>}
      </section>
    </FormNameContext.Provider>
  ),
});

export const formLibrary = createLibrary({
  root: Form.name, components: [Form, Details, InputField, Toggle, ChoiceGroup, Submit],
});

export interface FormView { state: Record<string, unknown> }

export function OpenUiForm({ source, view, readOnly, validate, onAction, onError }: {
  source: string;
  view: FormView;
  readOnly: boolean;
  validate?: ValidateForm;
  onAction: (action: SurfaceAction) => void;
  onError: (errors: OpenUIError[]) => void;
}) {
  const [initialState] = useState(() => view.state);
  return <ValidationContext.Provider value={validate}>
    <fieldset disabled={readOnly} className="min-w-0 border-0 p-0 text-[13px]">
      <Renderer library={formLibrary} response={source} initialState={initialState} publishObservability={false}
        onStateUpdate={(state) => { view.state = state; }} onError={onError}
        onAction={(event) => {
          const name = event.params?.name;
          if (readOnly || event.type !== SUBMIT || !validName(name)) return;
          const fields = event.formState?.[FORM_NAME] ?? {};
          const context = Object.fromEntries(Object.entries(fields).flatMap(([key, field]) =>
            validName(key) && field && typeof field === 'object' && 'value' in field ? [[key, field.value]] : []));
          if (validate?.(name, (key) => context[key]).length) return;
          onAction({ name, context });
        }} />
    </fieldset>
  </ValidationContext.Provider>;
}
