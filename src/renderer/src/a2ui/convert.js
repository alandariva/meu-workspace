// A2UI v1.0 converters.
//
// Turn the app's approval / question / MCP-elicitation requests into A2UI v1.0
// surfaces (basic catalog), and turn the user's A2UI action back into the
// response objects the providers' respondPermission() accepts.
//
// Pure ESM with no imports: runs in the renderer and in plain Node (tests).
//
// Data model layout (one surface per request):
//   /answers/<qkey>/choice   string[]  ChoicePicker selection (option value = option label)
//   /answers/<qkey>/text     string    free-text answer ("Resposta" / "Outra resposta")
//   /values/<fkey>           elicitation field: string (TextField / DateTimeInput),
//                            boolean (CheckBox) or string[] (ChoicePicker)
// Action context keys (flat, resolved by the renderer at click time):
//   <qkey>_choice, <qkey>_text, <fkey>
// Keys are derived deterministically from the position and the original id
// (qkey = "q<i>_<slug(id)>", fkey = "f<i>_<slug(name)>"), so the reverse
// mapping is rebuilt from the same questions / schema without keeping state.

export const A2UI_VERSION = '1.0';
export const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';

const DETAIL_MAX = 6000;     // code / diff / JSON detail
const PLAN_MAX = 20000;      // plan markdown
const NEGATIVE = new Set(['deny', 'abort', 'cancel', 'decline', 'skip']); // buttons that skip validation

// ---------------------------------------------------------------------------
// Identifiers

const stripMarks = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '');

/** Lowercase ASCII slug made of [a-z0-9_]; may be ''. */
function slug(raw, max = 32) {
  let s = stripMarks(raw).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_{2,}/g, '_').replace(/^_+|_+$/g, '');
  if (s.length > max) s = s.slice(0, max).replace(/_+$/, '');
  return s;
}

function hash36(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/** A UAX#31-safe (ASCII) identifier derived from any value. */
export function toIdentifier(raw, fallback = 'id') {
  const s = slug(raw, 40) || fallback;
  return /^[a-z_]/i.test(s) ? s : `_${s}`;
}

/** Surface id from an external id: keeps it readable, appends a hash when characters were replaced. */
export function surfaceIdFor(prefix, raw) {
  const src = String(raw ?? '');
  let core = stripMarks(src).replace(/[^A-Za-z0-9_]+/g, '_').slice(0, 80);
  if (core !== src || !core) core = `${core}_${hash36(src)}`;
  return `${prefix}_${core}`;
}

// ---------------------------------------------------------------------------
// Small helpers

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (v == null ? '' : String(v));

function toArray(v) {
  if (Array.isArray(v)) return v;
  if (v == null || v === '') return [];
  return [v];
}

function cut(s, max) {
  s = str(s);
  if (s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--; // do not split a surrogate pair
  return `${s.slice(0, end)}\n… (${s.length - end} caracteres omitidos)`;
}

function short(s, max) {
  s = str(s).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function json(v) {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, null, 2) ?? str(v); } catch { return str(v); }
}

/** Escape text so Markdown renders it literally. */
function md(s) {
  return str(s)
    .replace(/([\\`*_[\]<>~])/g, '\\$1')
    .replace(/^(\s*)([#>+-]|\d+[.)])/gm, '$1\\$2');
}

function codeSpan(s) {
  s = str(s).replace(/\n/g, ' ');
  const longest = Math.max(0, ...(s.match(/`+/g) || []).map((r) => r.length));
  const tick = '`'.repeat(longest + 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${tick}${pad}${s}${pad}${tick}`;
}

function fence(body, lang = '') {
  const s = str(body).replace(/\n+$/, '');
  const longest = Math.max(0, ...(s.match(/`+/g) || []).map((r) => r.length));
  const f = '`'.repeat(Math.max(3, longest + 1));
  return `${f}${lang}\n${s}\n${f}`;
}

function prefixLines(text, mark) {
  const s = str(text).replace(/\n$/, '');
  return s === '' ? mark : s.split('\n').map((l) => mark + l).join('\n');
}

function commandText(cmd) {
  if (Array.isArray(cmd)) {
    return cmd.map((a) => {
      const s = str(a);
      return /^[\w@%+=:,./\\-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
    }).join(' ');
  }
  return str(cmd);
}

const bind = (path) => ({ '@path': path });
const requiredCheck = (path, message) => ({ condition: { '@call': 'required', args: { value: bind(path) } }, message });

function readPointer(obj, path) {
  if (!path || path === '/') return obj;
  let cur = obj;
  for (const raw of path.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

/** The surface data model an action may carry (`action.dataModel`), in either the flat or `{surfaces:{id:…}}` form. */
function modelOf(action) {
  let dm = action && action.dataModel;
  if (isObj(dm) && isObj(dm.surfaces) && action.surfaceId && isObj(dm.surfaces[action.surfaceId])) dm = dm.surfaces[action.surfaceId];
  return isObj(dm) ? dm : {};
}

/** Value for a context key, falling back to the data model path (also when the binding came back unresolved). */
function pick(action, ctxKey, path) {
  const ctx = action && action.context;
  if (isObj(ctx) && Object.prototype.hasOwnProperty.call(ctx, ctxKey)) {
    const v = ctx[ctxKey];
    if (v !== undefined && !(isObj(v) && typeof v['@path'] === 'string')) return v;
    if (isObj(v) && typeof v['@path'] === 'string') return readPointer(modelOf(action), v['@path']);
  }
  return readPointer(modelOf(action), path);
}

// ---------------------------------------------------------------------------
// Component tree builder: keeps insertion order (root first, parents before
// children) and guarantees unique ids.

class Tree {
  constructor() { this.components = []; this.ids = new Set(); }

  add(comp, parent) {
    const base = comp.id;
    let id = base;
    for (let n = 2; this.ids.has(id); n++) id = `${base}_${n}`;
    comp.id = id;
    this.ids.add(id);
    this.components.push(comp);
    if (parent) parent.children.push(id);
    return comp;
  }

  column(id, parent) { return this.add({ id, component: 'Column', children: [] }, parent); }

  text(id, text, parent, variant) {
    const c = { id, component: 'Text', text: str(text) };
    if (variant) c.variant = variant;
    return this.add(c, parent);
  }

  button(id, label, parent, { name, context, primary = false, tone = null, checks = null }) {
    const btn = { id, component: 'Button', child: '', variant: primary ? 'primary' : 'default', action: { event: { name, context: context || {} } } };
    if (checks && checks.length) btn['@checks'] = checks;
    if (tone) btn['@metadata'] = { tone };
    this.add(btn, parent);
    btn.child = this.text(`${btn.id}_label`, label, null).id;
    return btn;
  }
}

function surfaceMessages(surfaceId, dataModel, components) {
  return [
    { version: A2UI_VERSION, createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID, sendDataModel: true, dataModel } },
    { version: A2UI_VERSION, updateComponents: { surfaceId, components } },
  ];
}

// ---------------------------------------------------------------------------
// Questions

function normQuestions(questions, { defaultFreeText = false } = {}) {
  return (Array.isArray(questions) ? questions : []).map((q, i) => {
    if (!isObj(q)) q = { question: str(q) };
    const id = q.id != null && q.id !== '' ? String(q.id) : String(i);
    const s = slug(id);
    const key = s ? `q${i}_${s}` : `q${i}`;
    const seen = new Set();
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o) => (isObj(o) ? o : { label: o }))
      .filter((o) => str(o.label) !== '' && !seen.has(str(o.label)) && seen.add(str(o.label)))
      .map((o) => ({ label: str(o.label), description: str(o.description) }));
    const ft = q.allowFreeText ?? q.allow_free_text ?? q.allowOther ?? q.allow_other ?? q.isOther;
    return {
      id, key, options,
      header: str(q.header).trim(),
      question: str(q.question).trim(),
      multi: !!(q.multiSelect ?? q.multi_select),
      secret: !!(q.secret ?? q.isSecret),
      freeText: options.length === 0 || (ft == null ? defaultFreeText : !!ft),
      choicePath: `/answers/${key}/choice`,
      textPath: `/answers/${key}/text`,
      choiceCtx: `${key}_choice`,
      textCtx: `${key}_text`,
    };
  });
}

/** Mapping from the generated question key (data model / component prefix) back to the original question id. */
export function questionMap(questions) {
  return Object.fromEntries(normQuestions(questions).map((q) => [q.key, q.id]));
}

function addQuestions(tree, parent, qs, dataModel) {
  const answers = (dataModel.answers = {});
  const context = {};
  const checks = [];
  for (const q of qs) {
    const box = tree.column(q.key, parent);
    if (q.header) tree.text(`${q.key}_header`, md(q.header), box, 'caption');
    if (q.question) tree.text(`${q.key}_question`, q.question, box);
    const slot = (answers[q.key] = {});
    if (q.options.length) {
      slot.choice = [];
      tree.add({
        id: `${q.key}_choice`,
        component: 'ChoicePicker',
        variant: q.multi ? 'multipleSelection' : 'mutuallyExclusive',
        options: q.options.map((o) => ({ label: o.description ? `${o.label} — ${short(o.description, 300)}` : o.label, value: o.label })),
        value: bind(q.choicePath),
        '@accessibility': { label: short(q.header || q.question || q.id, 80) },
      }, box);
      context[q.choiceCtx] = bind(q.choicePath);
      if (!q.freeText) checks.push(requiredCheck(q.choicePath, `Escolha uma opção: ${short(q.header || q.question || q.id, 80)}`));
    }
    if (q.freeText) {
      slot.text = '';
      const other = q.options.length > 0;
      tree.add({
        id: `${q.key}_text`,
        component: 'TextField',
        label: other ? 'Outra resposta' : 'Resposta',
        value: bind(q.textPath),
        variant: q.secret ? 'obscured' : other ? 'shortText' : 'longText',
        placeholder: q.secret ? 'Valor secreto' : other ? 'Digite outra resposta (opcional)…' : 'Digite sua resposta…',
      }, box);
      context[q.textCtx] = bind(q.textPath);
    }
  }
  return { context, checks };
}

function collectAnswers(action, qs) {
  const out = {};
  for (const q of qs) {
    const list = [];
    for (const v of toArray(pick(action, q.choiceCtx, q.choicePath))) {
      const s = str(v);
      if (s !== '' && !list.includes(s)) list.push(s);
    }
    const raw = pick(action, q.textCtx, q.textPath);
    const t = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join(', ') : str(raw);
    if (t.trim()) {
      const v = q.secret ? t : t.trim();
      if (!list.includes(v)) list.push(v);
    }
    out[q.id] = list;
  }
  return out;
}

/**
 * Questions (workspace_ui ask_user, AskUserQuestion…) → A2UI messages.
 * questions: [{ id, header?, question, options?: [{label, description?}], multiSelect?|multi_select?,
 *               allowFreeText?|allow_free_text?, secret? }]
 */
export function questionsToA2UI({ surfaceId, title, questions, submitLabel = 'Enviar', cancelLabel = null } = {}) {
  const sid = surfaceId ? String(surfaceId) : 'ask';
  const tree = new Tree();
  const dataModel = {};
  const root = tree.column('root', null);
  if (title) tree.text('title', `**${md(title)}**`, root);
  const qs = normQuestions(questions);
  const { context, checks } = addQuestions(tree, root, qs, dataModel);
  const row = tree.add({ id: 'actions', component: 'Row', children: [] }, root);
  tree.button('submit_btn', submitLabel || 'Enviar', row, { name: 'submit', context, primary: true, checks });
  if (cancelLabel) tree.button('cancel_btn', cancelLabel, row, { name: 'cancel', context: {} });
  return surfaceMessages(sid, dataModel, tree.components);
}

/** The user's action on a questions surface → `{ [originalQuestionId]: string[] }`, or null when cancelled. */
export function answersFromAction(action, questions) {
  if (!action || action.name === 'cancel') return null;
  return collectAnswers(action, normQuestions(questions));
}

// ---------------------------------------------------------------------------
// Elicitation forms (JSON Schema object, MCP elicitation subset)

function enumOptions(s) {
  if (!isObj(s)) return null;
  if (Array.isArray(s.enum) && s.enum.length) {
    const names = Array.isArray(s.enumNames) ? s.enumNames : [];
    return s.enum.map((v, i) => ({ value: str(v), label: str(names[i] ?? v), raw: v }));
  }
  const alt = Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : null;
  if (alt && alt.length && alt.every((o) => isObj(o) && 'const' in o)) {
    return alt.map((o) => ({ value: str(o.const), label: str(o.title ?? o.const), raw: o.const }));
  }
  return null;
}

function schemaFields(schema) {
  const props = isObj(schema) && isObj(schema.properties) ? schema.properties : {};
  const required = new Set(isObj(schema) && Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(props).map(([name, s], i) => {
    if (!isObj(s)) s = {};
    const sl = slug(name);
    const key = sl ? `f${i}_${sl}` : `f${i}`;
    const type = Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type;
    let kind;
    let options = null;
    if (type === 'boolean') kind = 'boolean';
    else if (type === 'array') {
      options = enumOptions(s.items);
      kind = options ? 'multi' : 'list';
    } else if ((options = enumOptions(s))) kind = 'enum';
    else if (type === 'number' || type === 'integer') kind = 'number';
    else if (s.format === 'date') kind = 'date';
    else if (s.format === 'date-time') kind = 'datetime';
    else kind = 'text';
    return {
      name, key, kind, options, schema: s,
      integer: type === 'integer',
      required: required.has(name),
      label: str(s.title || name),
      description: str(s.description).trim(),
      path: `/values/${key}`,
    };
  });
}

function initialValue(f) {
  const d = f.schema.default;
  switch (f.kind) {
    case 'boolean': return typeof d === 'boolean' ? d : false;
    case 'enum': return d != null ? [str(d)] : [];
    case 'multi': return Array.isArray(d) ? d.map(str) : [];
    case 'list': return Array.isArray(d) ? d.map(str).join('\n') : '';
    default: return d != null ? str(d) : '';
  }
}

function numberHint(s, integer) {
  const parts = [];
  if (s.minimum != null && s.maximum != null) parts.push(`entre ${s.minimum} e ${s.maximum}`);
  else if (s.minimum != null) parts.push(`mín. ${s.minimum}`);
  else if (s.maximum != null) parts.push(`máx. ${s.maximum}`);
  if (integer) parts.push('número inteiro');
  return parts.length ? parts.join(', ') : 'Número';
}

function addSchemaForm(tree, parent, fields, dataModel) {
  const values = (dataModel.values = {});
  const context = {};
  const checks = [];
  for (const f of fields) {
    values[f.key] = initialValue(f);
    context[f.key] = bind(f.path);
    const label = f.required && f.kind !== 'boolean' ? `${f.label} *` : f.label;
    const s = f.schema;
    let comp;
    switch (f.kind) {
      case 'boolean':
        comp = { id: f.key, component: 'CheckBox', label, value: bind(f.path) };
        break;
      case 'enum':
      case 'multi':
        comp = {
          id: f.key, component: 'ChoicePicker', label,
          variant: f.kind === 'multi' ? 'multipleSelection' : 'mutuallyExclusive',
          options: f.options.map((o) => ({ label: o.label, value: o.value })),
          value: bind(f.path),
        };
        break;
      case 'date':
      case 'datetime':
        comp = { id: f.key, component: 'DateTimeInput', label, value: bind(f.path), enableDate: true, enableTime: f.kind === 'datetime' };
        break;
      case 'number':
        comp = { id: f.key, component: 'TextField', label, value: bind(f.path), variant: 'number', placeholder: numberHint(s, f.integer) };
        break;
      case 'list':
        comp = { id: f.key, component: 'TextField', label, value: bind(f.path), variant: 'longText', placeholder: 'Um item por linha' };
        break;
      default:
        comp = {
          id: f.key, component: 'TextField', label, value: bind(f.path),
          variant: (s.maxLength ?? 0) > 200 ? 'longText' : 'shortText',
        };
        if (s.format === 'email') comp.placeholder = 'nome@exemplo.com';
        else if (s.format === 'uri') comp.placeholder = 'https://…';
    }
    tree.add(comp, parent);
    if (f.description) tree.text(`${f.key}_help`, md(f.description), parent, 'caption');

    if (f.required && f.kind !== 'boolean') checks.push(requiredCheck(f.path, `Preencha “${short(f.label, 60)}”`));
    if (f.kind === 'text') {
      if (f.required && s.format === 'email') {
        checks.push({ condition: { '@call': 'email', args: { value: bind(f.path) } }, message: `E-mail inválido em “${short(f.label, 60)}”` });
      }
      const args = { value: bind(f.path) };
      if (Number.isInteger(s.maxLength) && s.maxLength >= 0) args.max = s.maxLength;
      if (f.required && Number.isInteger(s.minLength) && s.minLength > 0) args.min = s.minLength;
      if ('min' in args || 'max' in args) {
        const range = 'min' in args && 'max' in args ? `entre ${args.min} e ${args.max}` : 'min' in args ? `ao menos ${args.min}` : `no máximo ${args.max}`;
        checks.push({ condition: { '@call': 'length', args }, message: `“${short(f.label, 60)}” deve ter ${range} caracteres` });
      }
    }
  }
  return { context, checks };
}

function rawOf(options, value) {
  const o = (options || []).find((x) => x.value === value);
  return o ? o.raw : value;
}

function collectValues(action, fields) {
  const out = {};
  for (const f of fields) {
    const raw = pick(action, f.key, f.path);
    let v;
    switch (f.kind) {
      case 'boolean':
        v = raw === true || raw === 'true';
        break;
      case 'number': {
        let s = str(Array.isArray(raw) ? raw[0] : raw).trim().replace(/\s+/g, '');
        if (/^[-+]?\d+,\d+$/.test(s)) s = s.replace(',', '.'); // "1,5" (pt-BR)
        const n = s === '' ? NaN : Number(s);
        v = Number.isFinite(n) ? (f.integer ? Math.round(n) : n) : undefined;
        break;
      }
      case 'enum': {
        const first = toArray(raw)[0];
        v = first == null || first === '' ? undefined : rawOf(f.options, str(first));
        break;
      }
      case 'multi': {
        const list = toArray(raw).map(str).filter(Boolean).map((x) => rawOf(f.options, x));
        v = list.length || f.required ? list : undefined;
        break;
      }
      case 'list': {
        const list = (Array.isArray(raw) ? raw.map(str) : str(raw).split(/\r?\n/)).map((x) => x.trim()).filter(Boolean);
        v = list.length || f.required ? list : undefined;
        break;
      }
      default: {
        let s = Array.isArray(raw) ? raw.map(str).join(', ') : str(raw);
        if (f.kind === 'date' && /^\d{4}-\d{2}-\d{2}T/.test(s)) s = s.slice(0, 10);
        v = s.trim() === '' ? undefined : s;
      }
    }
    if (v !== undefined) out[f.name] = v;
  }
  return out;
}

/** JSON-Schema object (MCP elicitation) → A2UI form messages; the submit button fires action `submit`. */
export function schemaToA2UI(schema, { surfaceId, title, submitLabel = 'Enviar', cancelLabel = null } = {}) {
  const sid = surfaceId ? String(surfaceId) : 'form';
  const tree = new Tree();
  const dataModel = {};
  const root = tree.column('root', null);
  if (title) tree.text('title', `**${md(title)}**`, root);
  const { context, checks } = addSchemaForm(tree, root, schemaFields(schema), dataModel);
  const row = tree.add({ id: 'actions', component: 'Row', children: [] }, root);
  tree.button('submit_btn', submitLabel || 'Enviar', row, { name: 'submit', context, primary: true, checks });
  if (cancelLabel) tree.button('cancel_btn', cancelLabel, row, { name: 'cancel', context: {} });
  return surfaceMessages(sid, dataModel, tree.components);
}

/** The user's action on a schema form → values typed per schema (empty optional fields omitted), or null when cancelled. */
export function valuesFromAction(action, schema) {
  if (!action || action.name === 'cancel') return null;
  return collectValues(action, schemaFields(schema));
}

// ---------------------------------------------------------------------------
// Permission requests

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function permQuestions(p) {
  const qs = Array.isArray(p.questions) && p.questions.length ? p.questions
    : Array.isArray(p.input && p.input.questions) ? p.input.questions : [];
  // Claude's AskUserQuestion always offers "Other"; Codex says so explicitly (isOther).
  return normQuestions(qs, { defaultFreeText: true });
}

function changeList(changes) {
  const norm = (path, c) => {
    if (!isObj(c)) c = {};
    let type = typeof c.kind === 'string' ? c.kind : (isObj(c.kind) && c.kind.type) || c.type;
    let movePath = (isObj(c.kind) && (c.kind.move_path || c.kind.movePath)) || c.move_path || c.movePath;
    let body = c.diff ?? c.unified_diff ?? c.content;
    if (!type) {
      if (isObj(c.add)) { type = 'add'; body = c.add.content; }
      else if (isObj(c.delete)) { type = 'delete'; body = c.delete.content; }
      else if (isObj(c.update)) { type = 'update'; body = c.update.unified_diff ?? c.update.diff; movePath = c.update.move_path || movePath; }
    }
    return { path: str(path ?? c.path) || '?', type: type || 'update', movePath: movePath || null, body: str(body) };
  };
  if (Array.isArray(changes)) return changes.map((c) => norm(isObj(c) ? c.path : null, c));
  if (isObj(changes)) return Object.entries(changes).map(([path, c]) => norm(path, c));
  return [];
}

function diffBody(type, body) {
  if (/^(@@ |--- |diff --git )/.test(body)) return body;
  if (type === 'add') return prefixLines(body, '+');
  if (type === 'delete') return prefixLines(body, '-');
  return body;
}

/** Codex `changes` (v2 array or legacy path map) → Markdown with a ```diff fence per file. */
function patchMarkdown(changes) {
  const list = changeList(changes);
  if (!list.length) return null;
  const kindLabel = { add: 'Novo arquivo', delete: 'Excluir', update: 'Alterar' };
  let budget = DETAIL_MAX;
  const parts = [];
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (budget <= 0) { parts.push(`… e mais ${list.length - i} arquivo(s)`); break; }
    const head = `**${kindLabel[c.type] || md(c.type)}** ${codeSpan(c.path)}${c.movePath ? ` → ${codeSpan(c.movePath)}` : ''}`;
    const body = diffBody(c.type, c.body);
    const shown = cut(body, budget);
    budget -= Math.min(body.length, budget);
    parts.push(body.trim() ? `${head}\n\n${fence(shown, 'diff')}` : head);
  }
  return parts.join('\n\n');
}

/** Claude Edit / Write / MultiEdit / NotebookEdit input → diff-like Markdown. */
function claudeEditMarkdown(tool, input) {
  const path = input.file_path || input.notebook_path || input.path;
  if (!path) return null;
  let head;
  let body;
  if (tool === 'Write' && input.content != null) {
    head = `**Escrever** ${codeSpan(path)}`;
    body = prefixLines(input.content, '+');
  } else if (tool === 'Edit' && (input.old_string != null || input.new_string != null)) {
    head = `**Editar** ${codeSpan(path)}${input.replace_all ? ' (todas as ocorrências)' : ''}`;
    body = `${prefixLines(input.old_string, '-')}\n${prefixLines(input.new_string, '+')}`;
  } else if (tool === 'MultiEdit' && Array.isArray(input.edits)) {
    head = `**Editar** ${codeSpan(path)} (${input.edits.length} ${input.edits.length === 1 ? 'edição' : 'edições'})`;
    body = input.edits.map((e, i) => `@@ edição ${i + 1}${e && e.replace_all ? ' (todas as ocorrências)' : ''} @@\n${prefixLines(e && e.old_string, '-')}\n${prefixLines(e && e.new_string, '+')}`).join('\n');
  } else if (tool === 'NotebookEdit') {
    const mode = input.edit_mode === 'insert' ? 'inserir célula' : input.edit_mode === 'delete' ? 'excluir célula' : 'substituir célula';
    head = `**Editar notebook** ${codeSpan(path)} (${mode}${input.cell_id ? ` ${md(input.cell_id)}` : ''})`;
    body = input.edit_mode === 'delete' ? '' : prefixLines(input.new_source, '+');
  } else {
    return null;
  }
  return body ? `${head}\n\n${fence(cut(body, DETAIL_MAX), 'diff')}` : head;
}

function suggestionText(sugs) {
  const list = toArray(sugs);
  if (!list.length) return '';
  const rules = [];
  for (const s of list) {
    if (isObj(s) && Array.isArray(s.rules)) {
      for (const r of s.rules) if (isObj(r) && r.toolName) rules.push(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName);
    } else if (isObj(s) && s.type === 'setMode' && s.mode) rules.push(`modo ${s.mode}`);
    else if (isObj(s) && Array.isArray(s.directories)) rules.push(...s.directories.map((d) => `diretório ${d}`));
  }
  return short(rules.length ? rules.join(', ') : json(list).replace(/\s+/g, ' '), 200);
}

/** The detail Markdown for a permission request: { title?, body?, captions[] }. */
function permissionDetail(p) {
  const kind = p.permKind;
  const tool = str(p.toolName);
  const input = p.input;
  const captions = [];
  let body = null;
  let titleRedundantWith = null;

  if (kind === 'question' || kind === 'elicitation') {
    // body comes from the questions / form
  } else if (kind === 'plan') {
    const plan = isObj(input) && typeof input.plan === 'string' ? input.plan : null;
    body = plan != null ? cut(plan, PLAN_MAX) : fence(cut(json(input), DETAIL_MAX), 'json');
  } else if (kind === 'url') {
    const url = str(isObj(input) ? input.url : input);
    let host = '';
    try { host = new URL(url).host; } catch { /* not a URL */ }
    body = url ? `${host ? `**${md(host)}**\n\n` : ''}${codeSpan(url)}` : null;
    if (url) captions.push('O link será aberto no navegador.');
    titleRedundantWith = url;
  } else if (isObj(input) && (input.changes != null) && changeList(input.changes).length) {
    body = patchMarkdown(input.changes);
    if (input.grantRoot) captions.push(`Também concede escrita em ${codeSpan(input.grantRoot)}`);
    titleRedundantWith = changeList(input.changes).map((c) => c.path).join(', ');
  } else if (isObj(input) && EDIT_TOOLS.has(tool) && (body = claudeEditMarkdown(tool, input))) {
    titleRedundantWith = str(input.file_path || input.notebook_path || input.path);
  } else if (isObj(input) && input.command != null && (kind === 'command' || /^(bash|powershell|shell)$/i.test(tool))) {
    const cmd = commandText(input.command);
    if (cmd.trim()) body = fence(cut(cmd, DETAIL_MAX), /powershell/i.test(tool) ? 'powershell' : 'bash');
    if (typeof input.description === 'string' && input.description.trim()) captions.push(md(short(input.description, 300)));
    if (input.cwd) captions.push(`Diretório: ${codeSpan(input.cwd)}`);
    titleRedundantWith = cmd;
  } else if (input != null && !(isObj(input) && !Object.keys(input).length)) {
    body = fence(cut(json(input), DETAIL_MAX), typeof input === 'string' ? '' : 'json');
  }

  // Title: skip what the card header (tool name / generic text) or the detail already shows.
  let title = str(p.title).trim();
  if (title) {
    const generic = new Set([tool, 'O agente fez uma pergunta', 'Abrir link', 'O servidor MCP pede informações']);
    const tail = title.startsWith(`${tool}: `) ? title.slice(tool.length + 2).replace(/…$/, '') : title.replace(/…$/, '');
    if (generic.has(title)) title = '';
    else if (titleRedundantWith && tail && titleRedundantWith.startsWith(tail)) title = '';
  }
  return { title, body, captions };
}

/** Normalized provider `permission` event → A2UI messages (surface id derived from requestId). */
export function permissionToA2UI(p) {
  p = isObj(p) ? p : {};
  const surfaceId = surfaceIdFor('perm', p.requestId ?? '');
  const tree = new Tree();
  const dataModel = {};
  const root = tree.column('root', null);

  const { title, body, captions } = permissionDetail(p);
  if (title) tree.text('title', md(short(title, 500)), root);
  if (body) tree.text('detail', body, root);
  captions.forEach((c, i) => tree.text(`note${i}`, c, root, 'caption'));
  if (p.reason) {
    const reason = typeof p.reason === 'string' ? p.reason : json(p.reason);
    if (reason.trim()) tree.text('reason', `Motivo: ${md(short(reason, 1000))}`, root, 'caption');
  }
  const sug = suggestionText(p.suggestions);
  if (sug && (p.options || []).some((o) => o && o.id === 'always')) tree.text('suggestion', `Regra sugerida: ${codeSpan(sug)}`, root, 'caption');

  let form = { context: {}, checks: [] };
  if (p.permKind === 'question') form = addQuestions(tree, root, permQuestions(p), dataModel);
  else if (p.permKind === 'elicitation') form = addSchemaForm(tree, root, schemaFields(p.schema), dataModel);

  const options = (Array.isArray(p.options) ? p.options : []).filter((o) => isObj(o) && o.id != null);
  if (options.length) {
    const row = tree.add({ id: 'actions', component: 'Row', children: [] }, root);
    options.forEach((o, i) => {
      const id = String(o.id);
      tree.button(`btn${i}_${slug(id, 24) || 'opcao'}`, str(o.label) || id, row, {
        name: id,
        context: { ...form.context },
        primary: o.style === 'primary',
        tone: o.style === 'danger' ? 'danger' : null,
        checks: NEGATIVE.has(id) ? null : form.checks.slice(),
      });
    });
  }
  return surfaceMessages(surfaceId, dataModel, tree.components);
}

/**
 * The user's action on a permission surface → the object respondPermission expects:
 * `{ decision, answers? (question), values? (elicitation) }`, or null for an unknown action.
 */
export function responseFromAction(p, action) {
  if (!isObj(p) || !action || typeof action.name !== 'string') return null;
  const options = Array.isArray(p.options) ? p.options : [];
  if (!options.some((o) => isObj(o) && String(o.id) === action.name)) return null;
  const res = { decision: action.name };
  if (p.permKind === 'question') res.answers = collectAnswers(action, permQuestions(p));
  else if (p.permKind === 'elicitation') res.values = collectValues(action, schemaFields(p.schema));
  return res;
}
