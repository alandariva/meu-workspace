// A2UI v1.0 model layer. Pure logic: no DOM and no imports, so it runs both in the
// renderer (browser ES module) and in plain Node (see test/a2ui-model.test.mjs).
//
//  - JSON Pointer helpers for the data model
//  - normalizeMessages(): accepts v1.0, v0.9 and v0.8 payloads (object, array, JSONL text)
//  - validateMessages(): structural checks against the basic catalog
//  - dynamic values ({"@path"} / {"@call"}), basic-catalog functions, @checks
//  - SurfaceState / SurfaceStore: components by id + data model per surface

export const PROTOCOL_VERSION = '1.0';
export const BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';
export const DEFAULT_LOCALE = 'pt-BR';
export const MESSAGE_TYPES = Object.freeze([
  'createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface', 'callRendererFunction', 'agentFunctionResponse',
]);
const V08_TYPES = ['surfaceUpdate', 'beginRendering', 'dataModelUpdate'];
const MAX_DEPTH = 40;

// Basic catalog v1: required props and the props that reference other components.
// child: single component id · childList: ChildList (array or template) · tabs: Tabs.tabs[].child
export const CATALOG = Object.freeze({
  Text: { required: ['text'] },
  Image: { required: ['url'] },
  Icon: { required: ['name'] },
  Video: { required: ['url'] },
  AudioPlayer: { required: ['url'] },
  Row: { required: ['children'], childList: ['children'] },
  Column: { required: ['children'], childList: ['children'] },
  List: { required: ['children'], childList: ['children'] },
  Card: { required: ['child'], child: ['child'] },
  Tabs: { required: ['tabs'], tabs: true },
  Modal: { required: ['trigger', 'content'], child: ['trigger', 'content'] },
  Divider: { required: [] },
  Button: { required: ['child', 'action'], child: ['child'] },
  TextField: { required: ['label', 'value'] },
  CheckBox: { required: ['label', 'value'] },
  ChoicePicker: { required: ['options', 'value'] },
  Slider: { required: ['value', 'max'] },
  DateTimeInput: { required: ['value'] },
});
export const CATALOG_FUNCTIONS = Object.freeze([
  'required', 'regex', 'length', 'numeric', 'email', 'formatString', 'formatNumber', 'formatCurrency',
  'formatDate', 'pluralize', 'openUrl', 'and', 'or', 'not',
]);

// Component ids must be UAX #31 identifiers ("user_card" ok, "user-card" / "1st" not).
const ID_RE = /^[\p{XID_Start}_][\p{XID_Continue}]*$/u;
export function isValidId(id) { return typeof id === 'string' && ID_RE.test(id); }

// Messages shared by validation and rendering (identical text lets the host de-duplicate).
export const MSG = {
  unknownType: (t) => `Tipo de componente desconhecido "${t}" (não existe no catálogo básico).`,
  missingType: (id) => `O componente "${id}" não tem tipo ("component").`,
  reservedSurface: (id) => `O componente "${id}" usa o tipo reservado "Surface".`,
  circular: (id) => `Referência circular envolvendo o componente "${id}".`,
  invalid: 'Valor inválido.',
};

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
export function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
export function isBinding(v) { return isPlainObject(v) && typeof v['@path'] === 'string'; }
export function isCall(v) { return isPlainObject(v) && typeof v['@call'] === 'string'; }
export function isDynamic(v) { return isBinding(v) || isCall(v); }
export function containsDynamic(v, depth = 0) {
  if (v === null || typeof v !== 'object' || depth > MAX_DEPTH) return false;
  if (Array.isArray(v)) return v.some((x) => containsDynamic(x, depth + 1));
  if (isDynamic(v)) return true;
  return Object.values(v).some((x) => containsDynamic(x, depth + 1));
}

export function deepClone(v) {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  try { return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)); } catch {
    try { return JSON.parse(JSON.stringify(v)); } catch { return v; }
  }
}

// ---------------------------------------------------------------------------
// JSON Pointer (RFC 6901). "" and "/" both mean the whole data model (A2UI convention).

export function parsePointer(path) {
  if (path == null || path === '' || path === '/') return [];
  if (typeof path !== 'string') throw new TypeError('JSON Pointer deve ser uma string');
  const s = path.startsWith('/') ? path.slice(1) : path;
  return s.split('/').map((t) => t.replace(/~1/g, '/').replace(/~0/g, '~'));
}
export function escapeToken(t) { return String(t).replace(/~/g, '~0').replace(/\//g, '~1'); }
export function joinPointer(base, ...tokens) {
  let out = base && base !== '/' ? base.replace(/\/$/, '') : '';
  for (const t of tokens) out += '/' + escapeToken(t);
  return out || '/';
}

const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const isIndex = (t) => /^(0|[1-9]\d*)$/.test(t);
// Intermediate containers created by setPointer become arrays only for small indexes / "-".
const looksLikeIndex = (t) => t === '-' || /^(0|[1-9]\d{0,2})$/.test(t);

export function getPointer(obj, path) {
  let cur = obj;
  for (const t of parsePointer(path)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) { if (!isIndex(t)) return undefined; cur = cur[Number(t)]; } else cur = hasOwn(cur, t) ? cur[t] : undefined;
  }
  return cur;
}

function writeChild(cur, t, value) {
  if (UNSAFE_KEYS.has(t)) throw new Error(`chave proibida "${t}"`);
  if (Array.isArray(cur)) {
    if (t === '-') cur.push(value);
    else if (isIndex(t)) cur[Number(t)] = value;
    else throw new Error(`"${t}" não é um índice de lista válido`);
  } else cur[t] = value;
}

// Sets `value` at `path`, creating intermediate objects/arrays. Returns the (possibly new) root.
export function setPointer(root, path, value) {
  const tokens = parsePointer(path);
  if (!tokens.length) return value;
  if (root === null || typeof root !== 'object') root = looksLikeIndex(tokens[0]) ? [] : {};
  let cur = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    const t = tokens[i];
    let next = Array.isArray(cur) ? (isIndex(t) ? cur[Number(t)] : undefined) : (hasOwn(cur, t) ? cur[t] : undefined);
    if (next === null || typeof next !== 'object') {
      next = looksLikeIndex(tokens[i + 1]) ? [] : {};
      writeChild(cur, t, next);
    }
    cur = next;
  }
  writeChild(cur, tokens[tokens.length - 1], value);
  return root;
}

// Removes the value at `path` (array items are spliced). Returns the (possibly new) root.
export function deletePointer(root, path) {
  const tokens = parsePointer(path);
  if (!tokens.length) return {};
  const parent = getPointer(root, '/' + tokens.slice(0, -1).map(escapeToken).join('/'));
  const last = tokens[tokens.length - 1];
  if (Array.isArray(parent)) { if (isIndex(last) && Number(last) < parent.length) parent.splice(Number(last), 1); } else if (isPlainObject(parent) && hasOwn(parent, last)) delete parent[last];
  return root;
}

// ---------------------------------------------------------------------------
// Scopes: a template instance gets { base: "/items/3", index: 3, parent }.

export function makeScope(parent, base, index) { return { base, index, parent: parent || null }; }

// Absolute paths start with "/"; anything else is relative to the innermost template item
// ("" or "." means the item itself). Outside templates the base is the root.
export function resolvePath(path, scope) {
  if (typeof path !== 'string') return '/';
  if (path.startsWith('/')) return path;
  const base = scope && scope.base && scope.base !== '/' ? scope.base : '';
  const rel = path.startsWith('./') ? path.slice(2) : path;
  if (rel === '' || rel === '.') return base || '/';
  return `${base}/${rel}`;
}

// ---------------------------------------------------------------------------
// Coercions

export function stringifyValue(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  try { return JSON.stringify(v); } catch { return String(v); }
}

// Accepts numbers and numeric strings ("1.5", "1,5", "1.234,56").
export function toNumber(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'string') return NaN;
  let s = v.trim();
  if (!s) return NaN;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  return Number(s);
}

// DynamicBoolean coercion table from the spec.
export function toBoolean(v) {
  if (typeof v === 'boolean') return v;
  if (isPlainObject(v) && typeof v.valid === 'boolean') return v.valid;
  if (typeof v === 'string') return v.toLowerCase() === 'true';
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  return false;
}

// ---------------------------------------------------------------------------
// Formatting helpers (Intl, pt-BR by default)

export function formatNumberValue(value, { decimals, grouping, currency } = {}, locale = DEFAULT_LOCALE) {
  const n = toNumber(value);
  if (!Number.isFinite(n)) return '';
  const opts = { useGrouping: grouping === undefined || grouping === null ? true : toBoolean(grouping) };
  const dec = toNumber(decimals);
  if (Number.isFinite(dec)) {
    const k = Math.min(20, Math.max(0, Math.round(dec)));
    opts.minimumFractionDigits = k;
    opts.maximumFractionDigits = k;
  }
  if (currency) { opts.style = 'currency'; opts.currency = String(currency).trim().toUpperCase(); }
  try { return new Intl.NumberFormat(locale, opts).format(n); } catch {
    try {
      delete opts.style; delete opts.currency;
      return `${currency ? String(currency) + ' ' : ''}${new Intl.NumberFormat(locale, opts).format(n)}`;
    } catch { return String(n); }
  }
}

// Date-only "YYYY-MM-DD" is read as a local date (not UTC); "HH:MM" as today at that time.
export function toDate(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') return Number.isFinite(v) ? new Date(v) : null;
  if (typeof v !== 'string' || !v.trim()) return null;
  const s = v.trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (m) { const d = new Date(); d.setHours(Number(m[1]), Number(m[2]), Number(m[3] || 0), 0); return d; }
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t);
}

const pad = (n, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, '0');

function dateToken(d, c, n, fmt) {
  switch (c) {
    case 'y': case 'Y': case 'u': { const y = d.getFullYear(); return n === 2 ? pad(y % 100, 2) : pad(y, n); }
    case 'M': case 'L':
      if (n === 1) return String(d.getMonth() + 1);
      if (n === 2) return pad(d.getMonth() + 1);
      return fmt({ month: n === 3 ? 'short' : n === 4 ? 'long' : 'narrow' });
    case 'd': return n === 1 ? String(d.getDate()) : pad(d.getDate());
    case 'E': case 'e': case 'c': return fmt({ weekday: n <= 3 ? 'short' : n === 4 ? 'long' : 'narrow' });
    case 'H': return n === 1 ? String(d.getHours()) : pad(d.getHours());
    case 'k': { const hh = d.getHours() || 24; return n === 1 ? String(hh) : pad(hh); }
    case 'h': { const hh = d.getHours() % 12 || 12; return n === 1 ? String(hh) : pad(hh); }
    case 'K': { const hh = d.getHours() % 12; return n === 1 ? String(hh) : pad(hh); }
    case 'm': return n === 1 ? String(d.getMinutes()) : pad(d.getMinutes());
    case 's': return n === 1 ? String(d.getSeconds()) : pad(d.getSeconds());
    case 'S': return pad(d.getMilliseconds(), 3).slice(0, n).padEnd(n, '0');
    case 'a': case 'b': case 'B': return d.getHours() < 12 ? 'AM' : 'PM';
    case 'Z': case 'X': case 'x': case 'z': case 'O': {
      const off = -d.getTimezoneOffset();
      return `${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
    }
    default: return c.repeat(n);
  }
}

// Unicode TR35 subset: y M L d E H h k K m s S a Z, quoted literals ('...', '' = quote).
export function formatDateValue(value, pattern, locale = DEFAULT_LOCALE) {
  const d = toDate(value);
  if (!d) return '';
  const fmt = (opts) => { try { return new Intl.DateTimeFormat(locale, opts).format(d); } catch { return ''; } };
  if (typeof pattern !== 'string' || !pattern) {
    const dateOnly = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
    return fmt(dateOnly ? { dateStyle: 'medium' } : { dateStyle: 'medium', timeStyle: 'short' });
  }
  let out = '';
  for (let i = 0; i < pattern.length;) {
    const c = pattern[i];
    if (c === "'") {
      if (pattern[i + 1] === "'") { out += "'"; i += 2; continue; }
      let j = i + 1;
      while (j < pattern.length) {
        if (pattern[j] === "'") { if (pattern[j + 1] === "'") { out += "'"; j += 2; continue; } break; }
        out += pattern[j++];
      }
      i = j + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(c)) { out += c; i++; continue; }
    let n = 1;
    while (pattern[i + n] === c) n++;
    out += dateToken(d, c, n, fmt);
    i += n;
  }
  return out;
}

// ---------------------------------------------------------------------------
// regex: A2UI dialect (Unicode mode, no flags) plus a static safety check. Rules 1-2 of
// the spec's safety check and the forbidden constructs are enforced; rules 3-4 are not.

const regexCache = new Map();

function skipClass(p, i) {
  i++;
  if (p[i] === '^') i++;
  if (p[i] === ']') i++;
  while (i < p.length && p[i] !== ']') { if (p[i] === '\\') i++; i++; }
  return i;
}
function quantifierAt(p, i) {
  const c = p[i];
  if (c === '*' || c === '+') return { max: Infinity, len: 1 };
  if (c === '?') return { max: 1, len: 1 };
  if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}/.exec(p.slice(i));
    if (m) return { max: m[2] === undefined ? Number(m[1]) : m[3] === '' ? Infinity : Number(m[3]), len: m[0].length };
  }
  return null;
}
// True when a group containing an unbounded quantifier is itself repeated (e.g. "(a+)+").
function hasNestedUnboundedQuantifier(p) {
  const stack = [false];
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') { i++; continue; }
    if (c === '[') { i = skipClass(p, i); continue; }
    if (c === '(') { stack.push(false); continue; }
    if (c === ')') {
      const inner = stack.length > 1 ? stack.pop() : false;
      const q = quantifierAt(p, i + 1);
      if (inner && q && q.max > 1) return true;
      if (inner) stack[stack.length - 1] = true;
      continue;
    }
    if (c === '*' || c === '+') stack[stack.length - 1] = true;
    else if (c === '{') {
      const q = quantifierAt(p, i);
      if (q) { if (q.max === Infinity) stack[stack.length - 1] = true; i += q.len - 1; }
    }
  }
  return false;
}

export function compileSafeRegex(pattern) {
  if (regexCache.has(pattern)) return regexCache.get(pattern);
  let res;
  if (typeof pattern !== 'string') res = { error: 'padrão ausente' };
  else if ([...pattern].length > 256) res = { error: 'padrão com mais de 256 caracteres' };
  else if (/\\[1-9]|\\k<|\(\?<[=!]|\(\?<[A-Za-z_]|\\[pP]\{|\\c[A-Za-z]|\(\?[a-z-]+[:)]/.test(pattern)) res = { error: 'construção não permitida no dialeto de regex do A2UI' };
  else if (hasNestedUnboundedQuantifier(pattern)) res = { error: 'padrão com risco de backtracking catastrófico' };
  else { try { res = { re: new RegExp(pattern, 'u') }; } catch (e) { res = { error: e.message }; } }
  if (regexCache.size > 200) regexCache.clear();
  regexCache.set(pattern, res);
  return res;
}

// ---------------------------------------------------------------------------
// Basic catalog functions. Validators return a ValidationResult; they never set `message`
// (that would override CheckRule.message), only a `defaultMessage` used as last fallback.

const fail = (code, defaultMessage) => ({ valid: false, code, defaultMessage });
const OK = () => ({ valid: true });

function isEmptyValue(v) {
  if (v === null || v === undefined || v === false) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (Array.isArray(v)) return v.length === 0;
  if (isPlainObject(v)) return Object.keys(v).length === 0;
  return typeof v === 'number' && Number.isNaN(v);
}

const fmtN = (n) => formatNumberValue(n);

export const FUNCTIONS = {
  required: ({ value }) => (isEmptyValue(value) ? fail('REQUIRED', 'Campo obrigatório.') : OK()),
  regex: ({ value, pattern }, ctx) => {
    const c = compileSafeRegex(pattern);
    if (c.error) {
      report(ctx, 'EXPRESSION_ERROR', `Padrão de regex rejeitado (${c.error}): ${stringifyValue(pattern)}`);
      return fail('EXPRESSION_ERROR', 'Formato inválido.');
    }
    const s = stringifyValue(value);
    if ([...s].length > 4096) return fail('PATTERN_MISMATCH', 'Formato inválido.');
    return c.re.test(s) ? OK() : fail('PATTERN_MISMATCH', 'Formato inválido.');
  },
  length: ({ value, min, max }) => {
    const n = Array.isArray(value) ? value.length : [...stringifyValue(value)].length;
    const lo = toNumber(min);
    const hi = toNumber(max);
    const hasLo = Number.isFinite(lo);
    const hasHi = Number.isFinite(hi);
    if ((!hasLo || n >= lo) && (!hasHi || n <= hi)) return OK();
    const pl = (k) => (k === 1 ? 'caractere' : 'caracteres');
    return fail('LENGTH', hasLo && hasHi ? `Deve ter entre ${lo} e ${hi} caracteres.`
      : hasLo ? `Deve ter pelo menos ${lo} ${pl(lo)}.` : `Deve ter no máximo ${hi} ${pl(hi)}.`);
  },
  numeric: ({ value, min, max }) => {
    const n = toNumber(value);
    if (!Number.isFinite(n)) return fail('NOT_A_NUMBER', 'Informe um número válido.');
    const lo = toNumber(min);
    const hi = toNumber(max);
    const hasLo = Number.isFinite(lo);
    const hasHi = Number.isFinite(hi);
    if ((!hasLo || n >= lo) && (!hasHi || n <= hi)) return OK();
    return fail('OUT_OF_RANGE', hasLo && hasHi ? `Deve estar entre ${fmtN(lo)} e ${fmtN(hi)}.`
      : hasLo ? `Deve ser no mínimo ${fmtN(lo)}.` : `Deve ser no máximo ${fmtN(hi)}.`);
  },
  email: ({ value }) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(stringifyValue(value).trim()) ? OK() : fail('INVALID_EMAIL', 'E-mail inválido.')),
  formatString: ({ value }, ctx) => interpolate(stringifyValue(value), ctx),
  formatNumber: ({ value, decimals, grouping }, ctx) => formatNumberValue(value, { decimals, grouping }, ctx.locale || DEFAULT_LOCALE),
  formatCurrency: ({ value, currency, decimals, grouping }, ctx) => formatNumberValue(value, { decimals, grouping, currency: stringifyValue(currency) || 'BRL' }, ctx.locale || DEFAULT_LOCALE),
  formatDate: ({ value, format }, ctx) => formatDateValue(value, typeof format === 'string' ? format : '', ctx.locale || DEFAULT_LOCALE),
  pluralize: (args, ctx) => {
    const n = toNumber(args.value);
    // 0 uses `zero` when given, else `other` (CLDR pt maps 0 to "one", which reads wrong).
    if (n === 0) return stringifyValue(args.zero ?? args.other);
    let cat = 'other';
    if (Number.isFinite(n)) { try { cat = new Intl.PluralRules(ctx.locale || DEFAULT_LOCALE).select(n); } catch { /* keep other */ } }
    return stringifyValue(args[cat] ?? args.other);
  },
  openUrl: () => undefined, // side effect only; the host runs it on a user action
  and: ({ values }) => Array.isArray(values) && values.every(toBoolean),
  or: ({ values }) => Array.isArray(values) && values.some(toBoolean),
  not: ({ value }) => !toBoolean(value),
  now: () => new Date().toISOString(), // convenience for formatString ("${now()}")
};

function report(ctx, code, message) {
  if (ctx && typeof ctx.report === 'function') { try { ctx.report({ code, message }); } catch { /* ignore */ } }
}

// Calls a function with already-resolved args. `@index` reads the innermost template scope.
export function invokeFunction(name, args, ctx = {}) {
  const depth = (ctx.depth || 0) + 1;
  if (depth > MAX_DEPTH) { report(ctx, 'EXPRESSION_ERROR', 'Expressão aninhada demais (possível recursão).'); return undefined; }
  if (name === '@index') {
    if (!ctx.scope || typeof ctx.scope.index !== 'number') {
      report(ctx, 'EXPRESSION_ERROR', '@index só pode ser usada dentro de um template de lista.');
      return undefined;
    }
    const off = toNumber(args && args.offset);
    return ctx.scope.index + (Number.isFinite(off) ? off : 0);
  }
  if (name === 'openUrl' && !ctx.userActivation) {
    report(ctx, 'EXPRESSION_ERROR', 'openUrl só pode ser usada em ações disparadas pelo usuário.');
    return undefined;
  }
  const fn = typeof name === 'string' && hasOwn(FUNCTIONS, name) ? FUNCTIONS[name] : null;
  if (!fn) { report(ctx, 'EXPRESSION_ERROR', `Função desconhecida "${name}".`); return undefined; }
  try { return fn(args || {}, { ...ctx, depth }); } catch (e) {
    report(ctx, 'EXPRESSION_ERROR', `Erro ao avaliar ${name}: ${e.message}`);
    return undefined;
  }
}

// Resolves a dynamic value: literal | {"@path"} | {"@call", args}. Literal arrays/objects are
// copied (nested bindings inside them are resolved too, and "@@key" unescapes to "@key").
// ctx: { model, scope, locale?, report?, userActivation? }
export function resolveDynamic(value, ctx = {}, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(value)) return value.map((v) => resolveDynamic(v, ctx, depth + 1));
  if (typeof value['@path'] === 'string') return getPointer(ctx.model, resolvePath(value['@path'], ctx.scope));
  if (typeof value['@call'] === 'string') {
    const args = {};
    if (isPlainObject(value.args)) for (const [k, v] of Object.entries(value.args)) args[k] = resolveDynamic(v, ctx, depth + 1);
    return invokeFunction(value['@call'], args, ctx);
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k.startsWith('@@') ? k.slice(1) : k] = resolveDynamic(v, ctx, depth + 1);
  return out;
}

// ---------------------------------------------------------------------------
// formatString interpolation: "${/abs/path}", "${rel/path}", "${fn(arg: value, ...)}" where a
// value is 'string' | "string" | number | true/false/null | ${nested} | fn(...) | path.
// "\${" is a literal "${".

class ExprParser {
  constructor(src, pos) { this.src = src; this.pos = pos; }
  ws() { while (this.pos < this.src.length && /\s/.test(this.src[this.pos])) this.pos++; }
  expect(ch) {
    this.ws();
    if (this.src[this.pos] !== ch) throw new Error(`esperado "${ch}"`);
    this.pos++;
  }
  // Body of ${...} including the closing brace.
  parseExpr() {
    this.ws();
    const call = this.tryCall();
    if (call) { this.expect('}'); return call; }
    const start = this.pos;
    while (this.pos < this.src.length && this.src[this.pos] !== '}') this.pos++;
    if (this.pos >= this.src.length) throw new Error('"}" ausente');
    const path = this.src.slice(start, this.pos).trim();
    this.pos++;
    return { type: 'path', path };
  }
  tryCall() {
    const m = /^(@?[A-Za-z_]\w*)\s*\(/.exec(this.src.slice(this.pos));
    if (!m) return null;
    this.pos += m[0].length;
    const args = {};
    this.ws();
    if (this.src[this.pos] === ')') { this.pos++; return { type: 'call', name: m[1], args }; }
    for (;;) {
      this.ws();
      const am = /^[A-Za-z_]\w*/.exec(this.src.slice(this.pos));
      if (!am) throw new Error('nome de argumento esperado');
      this.pos += am[0].length;
      this.expect(':');
      args[am[0]] = this.parseValue();
      this.ws();
      if (this.src[this.pos] === ',') { this.pos++; continue; }
      this.expect(')');
      return { type: 'call', name: m[1], args };
    }
  }
  parseValue() {
    this.ws();
    const ch = this.src[this.pos];
    if (ch === "'" || ch === '"') return { type: 'lit', value: this.parseString(ch) };
    if (ch === '$' && this.src[this.pos + 1] === '{') { this.pos += 2; return this.parseExpr(); }
    const call = this.tryCall();
    if (call) return call;
    const m = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)(?=\s*[,)])/.exec(this.src.slice(this.pos));
    if (m) { this.pos += m[0].length; return { type: 'lit', value: JSON.parse(m[0]) }; }
    const start = this.pos;
    while (this.pos < this.src.length && !',)'.includes(this.src[this.pos])) this.pos++;
    const path = this.src.slice(start, this.pos).trim();
    if (!path) throw new Error('valor de argumento esperado');
    return { type: 'path', path };
  }
  parseString(q) {
    this.pos++;
    let s = '';
    while (this.pos < this.src.length) {
      const c = this.src[this.pos++];
      if (c === '\\') { const n = this.src[this.pos++]; s += n === 'n' ? '\n' : n === 't' ? '\t' : (n ?? ''); continue; }
      if (c === q) return s;
      s += c;
    }
    throw new Error('string sem fechamento');
  }
}

function evalNode(node, ctx) {
  if (node.type === 'lit') return node.value;
  if (node.type === 'path') return getPointer(ctx.model, resolvePath(node.path, ctx.scope));
  const args = {};
  for (const [k, v] of Object.entries(node.args)) args[k] = evalNode(v, ctx);
  return invokeFunction(node.name, args, ctx);
}

export function interpolate(template, ctx = {}) {
  const src = String(template ?? '');
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && src[i + 1] === '$' && src[i + 2] === '{') { out += '${'; i += 3; continue; }
    if (ch === '$' && src[i + 1] === '{') {
      const p = new ExprParser(src, i + 2);
      try {
        const node = p.parseExpr();
        out += stringifyValue(evalNode(node, ctx));
        i = p.pos;
      } catch (e) {
        report(ctx, 'EXPRESSION_ERROR', `Expressão inválida em formatString (${e.message}): ${src.slice(i, i + 60)}`);
        const end = src.indexOf('}', i);
        out += end < 0 ? src.slice(i) : src.slice(i, end + 1);
        i = end < 0 ? src.length : end + 1;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// @checks

// Returns one ValidationResult per rule: { valid, message?, severity?, code? }.
export function evaluateCheckResults(checks, ctx = {}) {
  if (!Array.isArray(checks)) return [];
  return checks.map((rule) => {
    if (!isPlainObject(rule) || rule.condition === undefined) return { valid: true };
    const r = resolveDynamic(rule.condition, ctx);
    if (isPlainObject(r) && typeof r.valid === 'boolean') {
      if (r.valid) return { ...r };
      return { ...r, message: r.message || rule.message || r.defaultMessage || MSG.invalid, severity: r.severity || 'error' };
    }
    return toBoolean(r) ? { valid: true } : { valid: false, message: rule.message || MSG.invalid, severity: 'error' };
  });
}

// List of messages of the failing checks.
export function evaluateChecks(checks, ctx = {}) {
  return evaluateCheckResults(checks, ctx).filter((r) => !r.valid).map((r) => r.message);
}

// Resolves Button action.event.context at click time (missing values become null).
export function resolveActionContext(component, ctx = {}) {
  const ev = isPlainObject(component) && isPlainObject(component.action) ? component.action.event : undefined;
  const raw = isPlainObject(ev) && isPlainObject(ev.context) ? ev.context : {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const r = resolveDynamic(v, ctx);
    out[k.startsWith('@@') ? k.slice(1) : k] = r === undefined ? null : r;
  }
  return deepClone(out);
}

// ---------------------------------------------------------------------------
// Component helpers

// Ids a component references: [{ id, path }] with path relative to the component.
export function childRefs(comp) {
  const refs = [];
  if (!isPlainObject(comp)) return refs;
  const spec = hasOwn(CATALOG, comp.component) ? CATALOG[comp.component] : null;
  if (!spec) return refs;
  for (const k of spec.child || []) if (typeof comp[k] === 'string') refs.push({ id: comp[k], path: `/${k}` });
  for (const k of spec.childList || []) {
    const v = comp[k];
    if (Array.isArray(v)) v.forEach((id, i) => { if (typeof id === 'string') refs.push({ id, path: `/${k}/${i}` }); });
    else if (isPlainObject(v) && typeof v.componentId === 'string') refs.push({ id: v.componentId, path: `/${k}/componentId`, template: true });
  }
  if (spec.tabs && Array.isArray(comp.tabs)) {
    comp.tabs.forEach((t, i) => { if (isPlainObject(t) && typeof t.child === 'string') refs.push({ id: t.child, path: `/tabs/${i}/child` }); });
  }
  return refs;
}

// Null when the component type is renderable, otherwise the problem description.
export function componentTypeProblem(comp) {
  const t = isPlainObject(comp) ? comp.component : undefined;
  if (typeof t !== 'string' || !t) return MSG.missingType(isPlainObject(comp) ? comp.id : '?');
  if (t === 'Surface') return MSG.reservedSurface(comp.id);
  if (!hasOwn(CATALOG, t)) return MSG.unknownType(t);
  return null;
}

// ---------------------------------------------------------------------------
// normalizeMessages: v0.8 / v0.9 / lenient v1.0 → v1.0

const V08_LITERAL_KEYS = ['literalString', 'literalNumber', 'literalBoolean', 'literalArray', 'literalObject'];
const CALL_KEYS = new Set(['call', 'args', 'returnType', 'catalogId']);
const LEGACY_TYPES = { MultipleChoice: 'ChoicePicker' };

// Converts legacy dynamic shapes found inside component props:
//  v0.8 {"literalString": x} → x, {"path": p} / {"path": p, "literalString": x} → {"@path": p}
//  v0.9 {"path": p} → {"@path": p}, {"call": f, "args": a} → {"@call": f, "args": a}
// Only those exact shapes are rewritten (also on v1.0 messages, a common LLM slip).
function convertLegacyDynamic(v, inits, depth = 0) {
  if (depth > MAX_DEPTH) return v;
  if (Array.isArray(v)) return v.map((x) => convertLegacyDynamic(x, inits, depth + 1));
  if (!isPlainObject(v)) return v;
  const keys = Object.keys(v);
  const litKey = V08_LITERAL_KEYS.find((k) => hasOwn(v, k));
  if (litKey && keys.every((k) => k === litKey || k === 'path')) {
    if (typeof v.path === 'string') {
      // v0.8: path + literal means "bind, and initialise the path with the literal".
      if (inits && v.path.startsWith('/')) inits.push({ path: v.path, value: v[litKey] });
      return { '@path': v.path };
    }
    return convertLegacyDynamic(v[litKey], inits, depth + 1);
  }
  if (keys.length === 1 && typeof v.path === 'string') return { '@path': v.path };
  if (typeof v.call === 'string' && keys.every((k) => CALL_KEYS.has(k))) {
    const out = { '@call': v.call };
    if (v.args !== undefined) out.args = convertLegacyDynamic(v.args, inits, depth + 1);
    if (v.catalogId !== undefined) out.catalogId = v.catalogId;
    return out;
  }
  const out = {};
  for (const k of keys) out[k] = convertLegacyDynamic(v[k], inits, depth + 1);
  return out;
}

function normalizeChildList(v) {
  if (typeof v === 'string') return [v];
  if (!isPlainObject(v)) return v;
  if (Array.isArray(v.explicitList)) return v.explicitList.slice();
  const t = isPlainObject(v.template) ? v.template : v;
  if (typeof t.componentId === 'string') {
    let p = t.path ?? t.dataBinding;
    if (isPlainObject(p)) p = p['@path'] ?? p.path;
    return { componentId: t.componentId, path: p };
  }
  return v;
}

function rename(comp, from, to) {
  if (!hasOwn(comp, from)) return;
  if (!hasOwn(comp, to)) comp[to] = comp[from];
  delete comp[from];
}

function contextToObject(list) {
  const out = {};
  for (const e of list) if (isPlainObject(e) && typeof e.key === 'string') out[e.key] = e.value;
  return out;
}

// v0.8 {name, context:[{key,value}]} and similar → {event:{name, context:{…}}}.
function normalizeAction(a) {
  if (!isPlainObject(a)) return a;
  if (isPlainObject(a.event)) {
    return Array.isArray(a.event.context) ? { ...a, event: { ...a.event, context: contextToObject(a.event.context) } } : a;
  }
  if (a.functionCall !== undefined) return a;
  if (typeof a['@call'] === 'string') return { functionCall: a };
  if (typeof a.name === 'string') {
    const ev = { name: a.name };
    if (a.userMessage !== undefined) ev.userMessage = a.userMessage;
    if (a.context !== undefined) ev.context = Array.isArray(a.context) ? contextToObject(a.context) : a.context;
    return { event: ev };
  }
  return a;
}

const CHOICE_ALIASES = { single: 'mutuallyExclusive', radio: 'mutuallyExclusive', multiple: 'multipleSelection', multi: 'multipleSelection' };

// Renames legacy props per component type (after dynamic values were converted).
function fixupComponent(comp) {
  if (hasOwn(LEGACY_TYPES, comp.component)) comp.component = LEGACY_TYPES[comp.component];
  switch (comp.component) {
    case 'Text': {
      rename(comp, 'usageHint', 'variant');
      const m = typeof comp.variant === 'string' ? /^h([1-6])$/.exec(comp.variant) : null;
      if (m) {
        const marks = '#'.repeat(Number(m[1]));
        if (typeof comp.text === 'string') {
          if (!/^#{1,6}\s/.test(comp.text)) comp.text = `${marks} ${comp.text}`;
          delete comp.variant;
        } else if (isBinding(comp.text) && Object.keys(comp.text).length === 1) {
          comp.text = { '@call': 'formatString', args: { value: `${marks} \${${comp.text['@path']}}` } };
          delete comp.variant;
        } // otherwise keep the legacy variant: the renderer styles h1..h6 as headings
      }
      break;
    }
    case 'Image': rename(comp, 'usageHint', 'variant'); break;
    case 'Row': case 'Column': case 'List': rename(comp, 'distribution', 'justify'); rename(comp, 'alignment', 'align'); break;
    case 'Tabs': rename(comp, 'tabItems', 'tabs'); break;
    case 'Modal': rename(comp, 'entryPointChild', 'trigger'); rename(comp, 'contentChild', 'content'); break;
    case 'Slider': rename(comp, 'minValue', 'min'); rename(comp, 'maxValue', 'max'); break;
    case 'TextField': {
      rename(comp, 'text', 'value');
      rename(comp, 'textFieldType', 'variant');
      if (comp.variant === 'date') comp.variant = 'shortText';
      if (typeof comp.validationRegexp === 'string') {
        const rule = { condition: { '@call': 'regex', args: { value: comp.value, pattern: comp.validationRegexp } }, message: 'Formato inválido.' };
        comp['@checks'] = [...(Array.isArray(comp['@checks']) ? comp['@checks'] : []), rule];
        delete comp.validationRegexp;
      }
      break;
    }
    case 'ChoicePicker': {
      rename(comp, 'selections', 'value');
      for (const k of ['type', 'variant']) {
        if (comp[k] === 'chips' || comp[k] === 'checkbox') { if (comp.displayStyle === undefined) comp.displayStyle = comp[k]; delete comp[k]; }
      }
      if (hasOwn(CHOICE_ALIASES, comp.variant)) comp.variant = CHOICE_ALIASES[comp.variant];
      if (comp.variant === undefined && typeof comp.maxAllowedSelections === 'number') {
        comp.variant = comp.maxAllowedSelections === 1 ? 'mutuallyExclusive' : 'multipleSelection';
      }
      break;
    }
    case 'Button': {
      if (comp.primary === true && comp.variant === undefined) comp.variant = 'primary';
      delete comp.primary;
      comp.action = normalizeAction(comp.action);
      break;
    }
    default: break;
  }
}

// Normalizes one component to the flat v1.0 shape. `inits` collects v0.8 path initialisers.
export function normalizeComponent(c, inits) {
  if (!isPlainObject(c)) return c;
  let comp = { ...c };
  // v0.8: {id, weight?, component: {Type: {...props}}}
  if (isPlainObject(comp.component) && Object.keys(comp.component).length === 1) {
    const type = Object.keys(comp.component)[0];
    const props = isPlainObject(comp.component[type]) ? comp.component[type] : {};
    const { component: _legacy, ...envelope } = comp;
    comp = { ...envelope, component: type, ...props };
  }
  if (comp.component === undefined && typeof comp.type === 'string' && (hasOwn(CATALOG, comp.type) || hasOwn(LEGACY_TYPES, comp.type))) {
    comp.component = comp.type;
    delete comp.type;
  }
  // Legacy bare envelope keys (v0.9 and early v1.0 drafts) → "@"-prefixed mixins.
  for (const k of ['checks', 'accessibility', 'metadata', 'catalogId']) {
    if (hasOwn(comp, k) && !hasOwn(comp, '@' + k)) { comp['@' + k] = comp[k]; delete comp[k]; }
  }
  for (const k of Object.keys(comp)) {
    if (k === 'id' || k === 'component' || k === '@catalogId' || k === '@metadata') continue;
    comp[k] = k === 'children' ? normalizeChildList(comp[k]) : convertLegacyDynamic(comp[k], inits);
  }
  fixupComponent(comp);
  return comp;
}

function v08EntryValue(e) {
  if (hasOwn(e, 'valueString')) return e.valueString;
  if (hasOwn(e, 'valueNumber')) return e.valueNumber;
  if (hasOwn(e, 'valueBoolean')) return e.valueBoolean;
  if (hasOwn(e, 'valueMap')) {
    if (!Array.isArray(e.valueMap)) return e.valueMap;
    const out = {};
    for (const x of e.valueMap) if (isPlainObject(x) && typeof x.key === 'string' && !UNSAFE_KEYS.has(x.key)) out[x.key] = v08EntryValue(x);
    return out;
  }
  for (const k of ['valueArray', 'valueList']) {
    if (hasOwn(e, k)) return Array.isArray(e[k]) ? e[k].map((x) => (isPlainObject(x) && Object.keys(x).some((kk) => kk.startsWith('value')) ? v08EntryValue(x) : x)) : e[k];
  }
  return hasOwn(e, 'value') ? e.value : null;
}

// Top-level keys of a legacy message that are not its type key (kept on the output).
function extrasOf(m, drop) {
  const out = {};
  for (const [k, v] of Object.entries(m)) if (!drop.includes(k) && k !== 'version') out[k] = v;
  return out;
}

function convertV08(m, out, ensureSurface) {
  const extras = extrasOf(m, V08_TYPES);
  if (isPlainObject(m.beginRendering)) ensureSurface(m.beginRendering.surfaceId, m.beginRendering.catalogId);
  if (isPlainObject(m.surfaceUpdate)) {
    const su = m.surfaceUpdate;
    ensureSurface(su.surfaceId);
    const inits = [];
    const components = Array.isArray(su.components) ? su.components.map((c) => normalizeComponent(c, inits)) : su.components;
    out.push({ ...extras, version: PROTOCOL_VERSION, updateComponents: { surfaceId: su.surfaceId, components } });
    // Initialisers only fill paths that are still empty (flag read by SurfaceStore.apply).
    for (const it of inits) out.push({ version: PROTOCOL_VERSION, updateDataModel: { surfaceId: su.surfaceId, path: it.path, value: it.value }, _a2uiIfMissing: true });
  }
  if (isPlainObject(m.dataModelUpdate)) {
    const du = m.dataModelUpdate;
    ensureSurface(du.surfaceId);
    const base = typeof du.path === 'string' && du.path !== '/' ? du.path.replace(/\/$/, '') : '';
    const push = (path, value) => out.push({ version: PROTOCOL_VERSION, updateDataModel: { surfaceId: du.surfaceId, path, value } });
    if (Array.isArray(du.contents)) {
      // One update per top-level key: merges into the model instead of replacing it.
      for (const e of du.contents) if (isPlainObject(e) && typeof e.key === 'string') push(`${base}/${escapeToken(e.key)}`, v08EntryValue(e));
    } else if (hasOwn(du, 'contents')) push(base || '/', du.contents);
    else if (hasOwn(du, 'value')) push(base || '/', du.value);
  }
  if (isPlainObject(m.beginRendering)) {
    const br = m.beginRendering;
    // v1.0 needs the root to be called "root": wrap a differently named v0.8 root.
    if (typeof br.root === 'string' && br.root && br.root !== 'root') {
      out.push({ version: PROTOCOL_VERSION, updateComponents: { surfaceId: br.surfaceId, components: [{ id: 'root', component: 'Column', children: [br.root] }] } });
    }
  }
}

function convertModern(m) {
  const legacy = typeof m.version === 'string' && /^v?0\./.test(m.version);
  const out = { ...m, version: PROTOCOL_VERSION };
  if (hasOwn(out, 'callFunction') && !hasOwn(out, 'callRendererFunction')) { out.callRendererFunction = out.callFunction; delete out.callFunction; }
  for (const key of ['createSurface', 'updateComponents']) {
    if (isPlainObject(out[key]) && Array.isArray(out[key].components)) {
      out[key] = { ...out[key], components: out[key].components.map((c) => normalizeComponent(c)) };
    }
  }
  if (isPlainObject(out.updateDataModel)) {
    const u = { ...out.updateDataModel };
    if (u.op === 'remove' || u.op === 'delete') { u.value = null; delete u.op; } else if (legacy && !hasOwn(u, 'value')) u.value = null; // v0.9: no value = delete
    out.updateDataModel = u;
  }
  return out;
}

function scanJsonEnd(s, start) {
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (c === '\\') i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

const lineOf = (s, i) => s.slice(0, i).split('\n').length;
const parseError = (line, msg) => ({ code: 'PARSE_ERROR', surfaceId: null, path: `/line/${line}`, message: `JSON inválido na linha ${line}: ${msg}` });

// JSON, JSONL, concatenated objects or ```json fenced blocks.
function parseJsonText(text, errors) {
  const s = text.trim();
  if (!s) return [];
  try { return [JSON.parse(s)]; } catch { /* not a single JSON value */ }
  const lines = s.split(/\r?\n/);
  const values = [];
  let allParsed = true;
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('```')) continue;
    try { values.push(JSON.parse(t)); } catch { allParsed = false; break; }
  }
  if (allParsed) return values;
  // Pretty-printed or mixed text: scan for balanced top-level JSON values.
  const out = [];
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch !== '{' && ch !== '[') { i++; continue; }
    const end = scanJsonEnd(s, i);
    if (end < 0) { errors.push(parseError(lineOf(s, i), 'objeto incompleto')); break; }
    try { out.push(JSON.parse(s.slice(i, end + 1))); } catch (e) { errors.push(parseError(lineOf(s, i), e.message)); }
    i = end + 1;
  }
  return out;
}

function flattenMessages(v) {
  if (Array.isArray(v)) return v.flatMap(flattenMessages);
  // Sample wrapper {name, description, messages:[…]}.
  if (isPlainObject(v) && Array.isArray(v.messages) && !MESSAGE_TYPES.some((k) => hasOwn(v, k))) return flattenMessages(v.messages);
  return [v];
}

// Accepts a message, an array of messages or JSONL text, in v1.0, v0.9 or v0.8 shape.
// opts.knownSurfaces: ids already created on the host (avoids duplicate implicit creates).
// opts.errors: array that receives PARSE_ERROR entries for unreadable JSON.
export function normalizeMessages(input, opts = {}) {
  const errors = Array.isArray(opts.errors) ? opts.errors : [];
  let raw;
  if (input === null || input === undefined) raw = [];
  else if (typeof input === 'string') raw = parseJsonText(input, errors).flatMap(flattenMessages);
  else raw = flattenMessages(input);

  const out = [];
  const created = new Set(opts.knownSurfaces || []);
  // v0.8 has no createSurface: synthesise one, flagged so an existing surface is not an error.
  const ensureSurface = (sid, catalogId) => {
    if (typeof sid !== 'string' || !sid || created.has(sid)) return;
    created.add(sid);
    out.push({ version: PROTOCOL_VERSION, createSurface: { surfaceId: sid, catalogId: typeof catalogId === 'string' ? catalogId : BASIC_CATALOG_ID }, _a2uiImplicit: true });
  };
  for (const m of raw) {
    if (!isPlainObject(m)) { out.push(m); continue; } // validateMessages reports it
    if (V08_TYPES.some((k) => hasOwn(m, k))) { convertV08(m, out, ensureSurface); continue; }
    const msg = convertModern(m);
    if (isPlainObject(msg.createSurface) && typeof msg.createSurface.surfaceId === 'string') created.add(msg.createSurface.surfaceId);
    if (isPlainObject(msg.deleteSurface) && typeof msg.deleteSurface.surfaceId === 'string') created.delete(msg.deleteSurface.surfaceId);
    out.push(msg);
  }
  return out;
}

// ---------------------------------------------------------------------------
// validateMessages: structural problems → [{ code, surfaceId, path, message, componentId? }]
// `path` is a JSON Pointer relative to the message payload (e.g. "/components/2/children/0").
// Dangling references and the missing root are checked at the end of the batch, so forward
// references across messages are fine. opts.store (SurfaceStore) supplies components that
// earlier batches already defined. Surface lifecycle errors (unknown surface, duplicate
// createSurface) are reported by SurfaceStore.apply instead.

function walkDynamic(v, path, visit, depth = 0) {
  if (depth > MAX_DEPTH || v === null || typeof v !== 'object') return;
  if (Array.isArray(v)) { v.forEach((x, i) => walkDynamic(x, `${path}/${i}`, visit, depth + 1)); return; }
  visit(v, path);
  for (const [k, x] of Object.entries(v)) walkDynamic(x, `${path}/${escapeToken(k)}`, visit, depth + 1);
}

export function validateMessages(messages, opts = {}) {
  const errors = [];
  const store = opts.store;
  const list = Array.isArray(messages) ? messages : [messages];
  const push = (code, surfaceId, path, message, componentId) => {
    const e = { code, surfaceId: surfaceId ?? null, path, message };
    if (componentId !== undefined) e.componentId = componentId;
    errors.push(e);
  };
  // Simulated component maps per surface touched by this batch.
  const sims = new Map();
  const sim = (sid, fresh) => {
    let s = sims.get(sid);
    if (!s || fresh) {
      const existing = !fresh && store && typeof store.get === 'function' ? store.get(sid) : null;
      s = {
        components: new Map(existing ? existing.components : []),
        touched: new Map(), // id → { comp, path } for components defined in this batch
        alive: true,
        known: !!fresh || !!existing || !store, // without a store we cannot know: assume it exists
      };
      sims.set(sid, s);
    }
    return s;
  };

  const checkComponents = (components, sid, s) => {
    if (!Array.isArray(components)) { push('VALIDATION_FAILED', sid, '/components', '"components" deve ser uma lista.'); return; }
    if (!components.length) push('VALIDATION_FAILED', sid, '/components', 'A lista de componentes está vazia.');
    const ids = new Set();
    components.forEach((c, j) => {
      const path = `/components/${j}`;
      if (!isPlainObject(c)) { push('VALIDATION_FAILED', sid, path, 'Cada componente deve ser um objeto JSON.'); return; }
      const id = c.id;
      if (typeof id !== 'string' || !id) { push('VALIDATION_FAILED', sid, `${path}/id`, 'Componente sem "id".'); return; }
      if (!isValidId(id)) push('VALIDATION_FAILED', sid, `${path}/id`, `id inválido "${id}": use letras, dígitos e "_" (sem começar por dígito, sem "-" ou espaços).`, id);
      if (ids.has(id)) push('VALIDATION_FAILED', sid, `${path}/id`, `id duplicado "${id}" na mesma lista de componentes.`, id);
      ids.add(id);
      const typeProblem = componentTypeProblem(c);
      if (typeProblem) push('VALIDATION_FAILED', sid, `${path}/component`, typeProblem, id);
      else {
        const type = c.component;
        for (const prop of CATALOG[type].required) {
          if (c[prop] === undefined) push('VALIDATION_FAILED', sid, `${path}/${prop}`, `${type} "${id}": propriedade obrigatória "${prop}" ausente.`, id);
        }
        const spec = CATALOG[type];
        for (const k of spec.childList || []) {
          const v = c[k];
          if (v === undefined) continue;
          const okList = Array.isArray(v) && v.every((x) => typeof x === 'string');
          const okTpl = isPlainObject(v) && typeof v.componentId === 'string' && typeof v.path === 'string';
          if (!okList && !okTpl) push('VALIDATION_FAILED', sid, `${path}/${k}`, `${type} "${id}": "${k}" deve ser uma lista de ids ou um template {componentId, path}.`, id);
        }
        for (const k of spec.child || []) {
          if (c[k] !== undefined && typeof c[k] !== 'string') push('VALIDATION_FAILED', sid, `${path}/${k}`, `${type} "${id}": "${k}" deve ser o id de um componente.`, id);
        }
        if (spec.tabs && c.tabs !== undefined && (!Array.isArray(c.tabs) || !c.tabs.length)) push('VALIDATION_FAILED', sid, `${path}/tabs`, `Tabs "${id}": "tabs" deve ser uma lista não vazia de {title, child}.`, id);
        if (type === 'Button' && c.action !== undefined) {
          const a = c.action;
          const okEvent = isPlainObject(a) && isPlainObject(a.event) && typeof a.event.name === 'string' && a.event.name;
          const okCall = isPlainObject(a) && isCall(a.functionCall);
          if (!okEvent && !okCall) push('VALIDATION_FAILED', sid, `${path}/action`, `Button "${id}": "action" deve ser {event:{name, context?}} ou {functionCall:{"@call": …}}.`, id);
        }
        if (type === 'ChoicePicker' && c.options !== undefined && !Array.isArray(c.options) && !isDynamic(c.options)) {
          push('VALIDATION_FAILED', sid, `${path}/options`, `ChoicePicker "${id}": "options" deve ser uma lista de {label, value}.`, id);
        }
      }
      if (c['@checks'] !== undefined && !Array.isArray(c['@checks'])) push('VALIDATION_FAILED', sid, `${path}/@checks`, `"@checks" de "${id}" deve ser uma lista de {condition, message}.`, id);
      for (const [k, v] of Object.entries(c)) {
        if (k === 'id' || k === 'component' || k === 'children') continue;
        walkDynamic(v, `${path}/${escapeToken(k)}`, (o, p) => {
          if (hasOwn(o, '@call')) {
            const name = o['@call'];
            if (typeof name !== 'string' || (name !== '@index' && !CATALOG_FUNCTIONS.includes(name))) {
              push('VALIDATION_FAILED', sid, `${p}/@call`, `Função desconhecida "${stringifyValue(name)}" em "${id}".`, id);
            }
          }
          if (hasOwn(o, '@path') && typeof o['@path'] !== 'string') push('VALIDATION_FAILED', sid, `${p}/@path`, `"@path" deve ser uma string (JSON Pointer) em "${id}".`, id);
        });
      }
      s.components.set(id, c);
      s.touched.set(id, { comp: c, path });
    });
  };

  list.forEach((m, i) => {
    if (!isPlainObject(m)) { push('VALIDATION_FAILED', null, `/${i}`, 'Cada mensagem deve ser um objeto JSON.'); return; }
    const types = MESSAGE_TYPES.filter((k) => hasOwn(m, k));
    if (!types.length) { push('VALIDATION_FAILED', null, `/${i}`, `Mensagem sem tipo conhecido (esperado um de: ${MESSAGE_TYPES.slice(0, 4).join(', ')}).`); return; }
    if (types.length > 1) { push('VALIDATION_FAILED', null, `/${i}`, `A mensagem deve ter exatamente um tipo; encontrados: ${types.join(', ')}.`); return; }
    const type = types[0];
    if (type === 'callRendererFunction' || type === 'agentFunctionResponse') return; // host reports UNSUPPORTED
    const p = m[type];
    if (!isPlainObject(p)) { push('VALIDATION_FAILED', null, `/${type}`, `"${type}" deve ser um objeto.`); return; }
    const sid = p.surfaceId;
    if (typeof sid !== 'string' || !sid) { push('VALIDATION_FAILED', null, '/surfaceId', `"${type}" sem surfaceId.`); return; }
    if (type === 'createSurface') {
      const s = sim(sid, true);
      if (p.components !== undefined) checkComponents(p.components, sid, s);
      if (p.dataModel !== undefined && !isPlainObject(p.dataModel)) push('VALIDATION_FAILED', sid, '/dataModel', '"dataModel" deve ser um objeto.');
    } else if (type === 'updateComponents') {
      checkComponents(p.components, sid, sim(sid, false));
    } else if (type === 'updateDataModel') {
      if (!hasOwn(p, 'value')) push('VALIDATION_FAILED', sid, '/value', '"value" é obrigatório em updateDataModel (use null para apagar).');
      if (p.path !== undefined && (typeof p.path !== 'string' || (p.path !== '' && !p.path.startsWith('/')))) {
        push('VALIDATION_FAILED', sid, '/path', `"path" deve ser um JSON Pointer começando com "/": ${stringifyValue(p.path)}`);
      }
    } else if (type === 'deleteSurface') {
      const s = sims.get(sid);
      if (s) s.alive = false;
    }
  });

  // End of batch: missing root, dangling references, cycles.
  for (const [sid, s] of sims) {
    if (!s.alive || !s.known || !s.touched.size) continue;
    if (!s.components.has('root')) push('VALIDATION_FAILED', sid, '/components', 'Nenhum componente tem id "root": a superfície não pode ser exibida.');
    for (const [id, { comp, path }] of s.touched) {
      for (const ref of childRefs(comp)) {
        if (!s.components.has(ref.id)) push('VALIDATION_FAILED', sid, `${path}${ref.path}`, `"${id}" referencia o componente inexistente "${ref.id}".`, id);
      }
    }
    // Depth-first walk from root: a reference back to a component on the stack is a cycle.
    if (s.components.has('root')) {
      const state = new Map(); // id → 1 (on stack) | 2 (done)
      const stack = [{ id: 'root', refs: null, i: 0 }];
      state.set('root', 1);
      let found = false;
      while (stack.length && !found) {
        const top = stack[stack.length - 1];
        if (!top.refs) top.refs = childRefs(s.components.get(top.id));
        if (top.i >= top.refs.length) { state.set(top.id, 2); stack.pop(); continue; }
        const ref = top.refs[top.i++];
        if (!s.components.has(ref.id)) continue;
        const st = state.get(ref.id);
        if (st === 1) {
          const at = s.touched.get(top.id);
          push('VALIDATION_FAILED', sid, at ? `${at.path}${ref.path}` : '/components', MSG.circular(ref.id), ref.id);
          found = true;
        } else if (!st) { state.set(ref.id, 1); stack.push({ id: ref.id, refs: null, i: 0 }); }
      }
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Surface state

export class SurfaceState {
  constructor(surfaceId, init = {}) {
    this.surfaceId = surfaceId;
    this.catalogId = typeof init.catalogId === 'string' ? init.catalogId : BASIC_CATALOG_ID;
    this.sendDataModel = !!init.sendDataModel;
    this.metadata = isPlainObject(init.metadata) ? init.metadata : undefined;
    this.locale = DEFAULT_LOCALE;
    this.components = new Map();
    this.dataModel = {};
  }

  get hasRoot() { return this.components.has('root'); }

  // Adds or replaces components by id. Returns the ids that changed.
  updateComponents(list) {
    const ids = [];
    for (const c of Array.isArray(list) ? list : []) {
      if (isPlainObject(c) && typeof c.id === 'string' && c.id) { this.components.set(c.id, c); ids.push(c.id); }
    }
    return ids;
  }

  // Upsert at path; null deletes; no path / "/" replaces the whole model.
  updateDataModel(path, value) {
    if (path === undefined || path === null || path === '' || path === '/') {
      this.dataModel = value === null || value === undefined ? {} : deepClone(value);
      return;
    }
    if (value === null) this.dataModel = deletePointer(this.dataModel, path);
    else this.dataModel = setPointer(this.dataModel, path, deepClone(value));
  }

  getData(path, scope) { return getPointer(this.dataModel, resolvePath(path, scope)); }
  setData(path, value, scope) { this.dataModel = setPointer(this.dataModel, resolvePath(path, scope), value); }

  context(scope, reportFn) { return { model: this.dataModel, scope: scope || null, locale: this.locale, report: reportFn }; }
  resolve(value, scope, reportFn) { return resolveDynamic(value, this.context(scope, reportFn)); }
  checkResults(checks, scope, reportFn) { return evaluateCheckResults(checks, this.context(scope, reportFn)); }
  checks(checks, scope, reportFn) { return evaluateChecks(checks, this.context(scope, reportFn)); }
  resolveActionContext(component, scope, reportFn) { return resolveActionContext(component, this.context(scope, reportFn)); }
  snapshot() { return deepClone(this.dataModel); }
}

// Holds every surface of a host and applies v1.0 messages to them.
// apply() never throws; it returns null (not a message) or
// { type, surfaceId, state?, ignored?, error? }.
export class SurfaceStore {
  constructor() { this.surfaces = new Map(); }
  get(surfaceId) { return this.surfaces.get(surfaceId); }
  has(surfaceId) { return this.surfaces.has(surfaceId); }

  apply(msg) {
    if (!isPlainObject(msg)) return null;
    const type = MESSAGE_TYPES.find((k) => hasOwn(msg, k));
    if (!type) return null;
    const p = msg[type];
    const sid = isPlainObject(p) && typeof p.surfaceId === 'string' ? p.surfaceId : null;
    if (type === 'callRendererFunction' || type === 'agentFunctionResponse') {
      return { type, surfaceId: sid, error: { code: 'UNSUPPORTED', surfaceId: sid, path: `/${type}`, message: `Mensagem "${type}" não é suportada por este renderizador (ignorada).` } };
    }
    if (!sid) return { type, surfaceId: null, ignored: true }; // reported by validateMessages
    const notFound = () => ({ type, surfaceId: sid, error: { code: 'SURFACE_NOT_FOUND', surfaceId: sid, path: '/surfaceId', message: `A superfície "${sid}" não existe: envie createSurface antes de ${type}.` } });
    try {
      switch (type) {
        case 'createSurface': {
          if (this.surfaces.has(sid)) {
            if (msg._a2uiImplicit) return { type, surfaceId: sid, ignored: true };
            return { type, surfaceId: sid, error: { code: 'INTEGRITY_ERROR', surfaceId: sid, path: '/surfaceId', message: `A superfície "${sid}" já existe (apague-a com deleteSurface antes de recriar).` } };
          }
          const st = new SurfaceState(sid, p);
          if (isPlainObject(p.dataModel)) st.dataModel = deepClone(p.dataModel); // data first, then components
          if (Array.isArray(p.components)) st.updateComponents(p.components);
          this.surfaces.set(sid, st);
          return { type, surfaceId: sid, state: st };
        }
        case 'updateComponents': {
          const st = this.surfaces.get(sid);
          if (!st) return notFound();
          if (!Array.isArray(p.components)) return { type, surfaceId: sid, ignored: true };
          st.updateComponents(p.components);
          return { type, surfaceId: sid, state: st };
        }
        case 'updateDataModel': {
          const st = this.surfaces.get(sid);
          if (!st) return notFound();
          if (!hasOwn(p, 'value')) return { type, surfaceId: sid, ignored: true };
          if (msg._a2uiIfMissing && st.getData(p.path) !== undefined) return { type, surfaceId: sid, ignored: true };
          st.updateDataModel(p.path, p.value);
          return { type, surfaceId: sid, state: st };
        }
        case 'deleteSurface': {
          if (!this.surfaces.has(sid)) return notFound();
          this.surfaces.delete(sid);
          return { type, surfaceId: sid };
        }
        default: return null;
      }
    } catch (e) {
      return { type, surfaceId: sid, error: { code: 'VALIDATION_FAILED', surfaceId: sid, path: type === 'updateDataModel' ? '/path' : '', message: `Falha ao aplicar ${type}: ${e.message}` } };
    }
  }
}
