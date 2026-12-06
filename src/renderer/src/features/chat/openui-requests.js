const DETAIL_MAX = 6000;     // code / diff / JSON detail
const PLAN_MAX = 20000;      // plan markdown
const NEGATIVE = new Set(['deny', 'abort', 'cancel', 'decline', 'skip']);

const stripMarks = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '');

/** Lowercase ASCII slug made of [a-z0-9_]; may be ''. */
function slug(raw, max = 32) {
  let s = stripMarks(raw).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_{2,}/g, '_').replace(/^_+|_+$/g, '');
  if (s.length > max) s = s.slice(0, max).replace(/_+$/, '');
  return s;
}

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
      choiceCtx: `${key}_choice`,
      textCtx: `${key}_text`,
    };
  });
}

function collectAnswers(action, qs) {
  const entries = [];
  for (const q of qs) {
    const list = [];
    for (const v of toArray(action.context?.[q.choiceCtx])) {
      const s = str(v);
      if (s !== '' && !list.includes(s)) list.push(s);
    }
    const raw = action.context?.[q.textCtx];
    const t = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join(', ') : str(raw);
    if (t.trim()) {
      const v = q.secret ? t : t.trim();
      if (!list.includes(v)) list.push(v);
    }
    entries.push([q.id, list]);
  }
  return Object.fromEntries(entries);
}

export function answersFromAction(action, questions) {
  if (!action || action.name === 'cancel') return null;
  return collectAnswers(action, normQuestions(questions));
}

function form(title, build) {
  const statements = [];
  const fields = [];
  const actions = [];
  const rules = [];
  const append = (target, component, args) => {
    const ref = `item${statements.length}`;
    statements.push(`${ref} = ${component}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`);
    target.push(ref);
  };
  build({
    field: (component, ...args) => append(fields, component, args),
    details: (text, caption = false) => append(fields, 'Details', [text, caption]),
    submit: (label, name, style) => append(actions, 'Submit', [label, name, style]),
    check: (field, matches, message) => rules.push({ field, matches, message }),
  });
  const root = `root = Form(${JSON.stringify(str(title))}, [${fields.join(', ')}], [${actions.join(', ')}])`;
  return {
    source: [root, ...statements].join('\n'),
    validate: (name, getValue) => NEGATIVE.has(name)
      ? [] : rules.filter((rule) => !rule.matches(getValue(rule.field))).map((rule) => rule.message),
  };
}

function addQuestions(ui, questions) {
  for (const q of questions) {
    if (q.header) ui.details(md(q.header), true);
    if (q.question) ui.details(q.question);
    if (q.options.length) {
      const label = short(q.header || q.question || q.id, 80);
      const options = q.options.map((o) => [o.label, o.label, short(o.description, 300)]);
      ui.field('ChoiceGroup', q.choiceCtx, label, options, [], q.multi, true);
      if (!q.freeText) ui.check(q.choiceCtx, (value) => toArray(value).length > 0, `Escolha uma opção: ${label}`);
    }
    if (q.freeText) {
      const other = q.options.length > 0;
      ui.field('InputField', q.textCtx, other ? 'Outra resposta' : 'Resposta', '',
        q.secret ? 'password' : other ? 'text' : 'textarea',
        q.secret ? 'Valor secreto' : other ? 'Digite outra resposta (opcional)…' : 'Digite sua resposta…');
    }
  }
}

export function questionsToOpenUi({ title = '', questions }) {
  return form(title, (ui) => {
    addQuestions(ui, normQuestions(questions));
    ui.submit('Enviar', 'submit', 'primary');
  });
}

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

function parseNumber(value) {
  const text = str(value).trim().replace(/\s+/g, '');
  const normalized = text.includes(',') ? text.replace(/\./g, '').replace(',', '.') : text;
  return normalized ? Number(normalized) : NaN;
}

function addSchemaForm(ui, fields) {
  for (const f of fields) {
    const s = f.schema;
    const label = f.required && f.kind !== 'boolean' ? `${f.label} *` : f.label;
    const initial = initialValue(f);
    if (f.kind === 'boolean') ui.field('Toggle', f.key, label, initial);
    else if (f.options) ui.field('ChoiceGroup', f.key, label, f.options.map((o) => [o.label, o.value, '']), initial, f.kind === 'multi');
    else {
      const multiline = f.kind === 'list' || (s.maxLength ?? 0) > 200;
      const kinds = { number: 'decimal', date: 'date', datetime: 'datetime-local' };
      const hints = { number: numberHint(s, f.integer), list: 'Um item por linha' };
      ui.field('InputField', f.key, label, initial, kinds[f.kind] ?? (multiline ? 'textarea' : 'text'),
        hints[f.kind] ?? (s.format === 'email' ? 'nome@exemplo.com' : s.format === 'uri' ? 'https://…' : ''));
    }
    if (f.description) ui.details(md(f.description), true);
    if (f.required && f.kind !== 'boolean') ui.check(f.key, (v) => Array.isArray(v) ? v.length > 0 : str(v).trim() !== '',
      `Preencha “${short(f.label, 60)}”`);
    if (f.kind === 'text') {
      if (f.required && s.format === 'email') ui.check(f.key, (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(v).trim()),
        `E-mail inválido em “${short(f.label, 60)}”`);
      const min = f.required && Number.isInteger(s.minLength) && s.minLength > 0 ? s.minLength : 0;
      const max = Number.isInteger(s.maxLength) && s.maxLength >= 0 ? s.maxLength : Infinity;
      if (min || Number.isFinite(max)) ui.check(f.key, (v) => {
        const n = [...str(v)].length;
        return (!n && !f.required) || (n >= min && n <= max);
      }, `Quantidade de caracteres inválida em “${short(f.label, 60)}”`);
    }
  }
}

function rawOf(options, value) {
  const o = (options || []).find((x) => x.value === value);
  return o ? o.raw : value;
}

function collectValues(action, fields) {
  const entries = [];
  for (const f of fields) {
    const raw = action.context?.[f.key];
    let v;
    switch (f.kind) {
      case 'boolean':
        v = raw === true || raw === 'true';
        break;
      case 'number': {
        const n = parseNumber(raw);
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
    if (v !== undefined) entries.push([f.name, v]);
  }
  return Object.fromEntries(entries);
}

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

export function permissionToOpenUi(permission) {
  return form('', (ui) => {
    const { title, body, captions } = permissionDetail(permission);
    if (title) ui.details(md(short(title, 500)));
    if (body) ui.details(body);
    for (const caption of captions) ui.details(caption, true);
    if (permission.reason) ui.details(`Motivo: ${md(short(typeof permission.reason === 'string' ? permission.reason : json(permission.reason), 1000))}`, true);
    const options = (permission.options ?? []).filter((option) => option?.id != null);
    const suggestion = suggestionText(permission.suggestions);
    if (suggestion && options.some((option) => option.id === 'always')) ui.details(`Regra sugerida: ${codeSpan(suggestion)}`, true);
    if (permission.permKind === 'question') addQuestions(ui, permQuestions(permission));
    if (permission.permKind === 'elicitation') addSchemaForm(ui, schemaFields(permission.schema));
    for (const option of options) ui.submit(option.label || String(option.id), String(option.id), option.style || 'secondary');
  });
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
