'use strict';
// Pure helpers of the conversation search: what is indexed from a transcript, and how a
// typed query becomes an FTS5 expression.

const MAX = { msg: 100000, think: 40000, cmd: 12000, out: 16000, file: 4000 };
const MAX_DEPTH = 4;

// Long texts keep head and tail: errors are usually at the end of an output.
function clipMiddle(s, max) {
  const t = String(s ?? '');
  if (t.length <= max) return t;
  const head = Math.floor(max * 0.6);
  return `${t.slice(0, head)}\n…\n${t.slice(-(max - head))}`;
}

const str = (v) => (typeof v === 'string' ? v : '');

function safeJson(v) {
  try { return JSON.stringify(v) || ''; } catch { return ''; }
}

/** Files a tool call read or changed, as recorded in its input / structured result. */
function filesOf(part) {
  const out = new Set();
  const add = (p) => { if (typeof p === 'string' && p.trim()) out.add(p.trim()); };
  for (const src of [part.input, part.structured]) {
    if (!src || typeof src !== 'object') continue;
    add(src.file_path); add(src.filePath); add(src.notebook_path); add(src.path);
    if (Array.isArray(src.changes)) for (const c of src.changes) add(c && c.path);
  }
  return [...out];
}

// Input keys shown elsewhere (file column) or too noisy to index.
const SKIP_INPUT = new Set(['file_path', 'filePath', 'notebook_path', 'cwd', 'changes', 'command']);

/** What was asked of a tool: name, title, command and the rest of its input as text. */
function commandText(part) {
  const out = [str(part.name), str(part.title)];
  const input = part.input;
  if (typeof input === 'string') out.push(input);
  else if (input && typeof input === 'object') {
    if (input.command) out.push(Array.isArray(input.command) ? input.command.join(' ') : String(input.command));
    if (Array.isArray(input.changes)) for (const c of input.changes) if (c && c.diff) out.push(String(c.diff));
    for (const [k, v] of Object.entries(input)) {
      if (SKIP_INPUT.has(k) || v == null || typeof v === 'boolean' || typeof v === 'number') continue;
      // Strings go in as they are (real line breaks); structures as JSON.
      out.push(typeof v === 'string' ? v : safeJson(v));
    }
  } else if (part.partial) out.push(str(part.partial));
  return out.filter(Boolean).join('\n');
}

function outputText(part) {
  // A file change's output repeats the diffs already indexed from its input.
  if (part.category === 'edit' && Array.isArray(part.input?.changes) && part.input.changes.some((c) => c && c.diff)) return part.isError ? str(part.output) : '';
  let out = str(part.output) || str(part.liveOutput);
  const stderr = str(part.structured?.stderr);
  if (stderr && !out.includes(stderr.slice(0, 200))) out += `\n${stderr}`;
  return out;
}

// Notices the history import adds about itself: matching them would only be noise.
const isImportNotice = (it) => it.id === 'h_n_imported' || it.id === 'h_n_truncated' || /^Histórico importado d[oe] /.test(it.text || '');

function uiText(item) {
  const out = [str(item.title), str(item.answer)];
  for (const q of Array.isArray(item.questions) ? item.questions : []) {
    out.push(str(q?.question), str(q?.header));
    for (const o of Array.isArray(q?.options) ? q.options : []) out.push(typeof o === 'string' ? o : str(o?.label));
  }
  return out.filter(Boolean).join('\n');
}

/**
 * Search documents of a transcript: one per user message, notice, agent surface and assistant
 * part (text, thinking, tool call), including the activity nested inside tools.
 * @returns {{ item: string, part: string|null, parents: string[], ord: number, kind: string, label: string|null,
 *             ts: number, error: boolean, msg: string, think: string, cmd: string, out: string, file: string }[]}
 */
function docsOfTranscript(items, readDetails) {
  const docs = [];
  const push = (base, cols) => {
    const doc = { part: null, parents: [], label: null, error: false, msg: '', think: '', cmd: '', out: '', file: '', ...base };
    let any = false;
    for (const k of Object.keys(MAX)) {
      const v = clipMiddle(cols[k] || '', MAX[k]);
      doc[k] = v;
      if (v.trim()) any = true;
    }
    if (any) docs.push(doc);
  };
  const walk = (part, base, parents) => {
    if (!part || typeof part !== 'object') return;
    const ts = part.startedAt || base.ts;
    if (part.type === 'text') push({ ...base, ts, kind: 'assistant', part: part.blockId, parents }, { msg: part.text });
    else if (part.type === 'thinking') push({ ...base, ts, kind: 'thinking', part: part.blockId, parents }, { think: part.text });
    else if (part.type === 'tool') {
      const detail = part.detailId && readDetails?.(part.detailId);
      const result = detail ? { ...part, ...detail, output: detail.output || part.output } : part;
      push({ ...base, ts, kind: 'tool', part: part.toolId, parents, label: part.name || null, error: !!part.isError },
        { cmd: commandText(part), out: outputText(result), file: filesOf(result).join('\n') });
      if (parents.length < MAX_DEPTH) for (const c of part.children || []) walk(c, base, [...parents, part.toolId]);
    }
  };
  (Array.isArray(items) ? items : []).forEach((it, ord) => {
    if (!it || typeof it !== 'object' || !it.id) return;
    const base = { item: String(it.id), ord, ts: it.ts || 0 };
    if (it.type === 'user') {
      const files = (it.attachments || []).map((a) => a?.path || a?.name).filter(Boolean);
      push({ ...base, kind: 'user' }, { msg: it.text, file: files.join('\n') });
    } else if (it.type === 'assistant') {
      for (const p of it.parts || []) walk(p, base, []);
    } else if (it.type === 'notice') {
      if (!isImportNotice(it)) push({ ...base, kind: 'notice', error: it.level === 'error' }, { msg: it.text });
    } else if (it.type === 'ui') {
      push({ ...base, kind: 'ui' }, { msg: uiText(it) });
    }
  });
  return docs;
}

const SCOPES = { all: null, msg: ['msg'], think: ['think'], cmd: ['cmd'], out: ['out'], file: ['file'] };

/**
 * A typed query: words (matched from their beginning) and "quoted phrases" (exact), all
 * required. A word with punctuation (src/main.js, ERR_MODULE) matches its pieces in sequence.
 * @returns {{ match: string, terms: { tokens: string[], exact: boolean }[] } | null} null: too short
 */
function parseQuery(q, scope = 'all') {
  const terms = [];
  const re = /"([^"]*)"?|([^\s"]+)/g;
  let m;
  while ((m = re.exec(String(q || ''))) && terms.length < 16) {
    const exact = m[1] != null;
    const tokens = (exact ? m[1] : m[2]).split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean).slice(0, 24);
    if (tokens.length) terms.push({ tokens, exact });
  }
  if (terms.reduce((n, t) => n + t.tokens.join('').length, 0) < 2) return null;
  const expr = terms.map((t) => `"${t.tokens.join(' ')}"${t.exact ? '' : '*'}`).join(' AND ');
  const cols = SCOPES[scope] || null;
  return { match: cols ? `{${cols.join(' ')}} : (${expr})` : expr, terms };
}

// Markers around the matched words in a snippet (control characters never typed by anyone).
const MARK_ON = '\u0002';
const MARK_OFF = '\u0003';
const BEFORE = 60;
const AFTER = 150;

// Lower case without accents, one UTF-16 unit per unit, so offsets stay valid.
const foldSameLength = (s) => s.replace(/[A-Z\u0080-\uffff]/g, (c) => {
  const base = c.normalize('NFD')[0].toLowerCase();
  return base.length === 1 ? base : c;
});

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One expression per searched term, with the same rules as the index.
function termRegexes(terms) {
  return terms.map((t) => new RegExp(`(?<![\\p{L}\\p{N}])${t.tokens.map((x) => escapeRe(foldSameLength(x))).join('[^\\p{L}\\p{N}]+')}${t.exact ? '(?![\\p{L}\\p{N}])' : ''}`, 'gu'));
}

/**
 * A short excerpt of the column that holds most of the searched terms, with the words marked.
 * Built here rather than with FTS5's snippet(), which takes seconds on short, common prefixes.
 * @param {Record<string, string>} cols  the document's text per column
 */
function snippetOf(cols, terms) {
  const res = termRegexes(terms);
  let best = null;
  for (const column of Object.keys(MAX)) {
    const text = cols[column];
    if (!text) continue;
    const hay = foldSameLength(text);
    let found = 0;
    let first = Infinity;
    for (const re of res) {
      re.lastIndex = 0;
      const m = re.exec(hay);
      if (m) { found++; first = Math.min(first, m.index); }
    }
    if (found && (!best || found > best.found)) best = { column, text, hay, first, found };
    if (best?.found === res.length) break;
  }
  if (!best) {
    const column = Object.keys(MAX).find((c) => cols[c]) || 'msg';
    return { column, snippet: String(cols[column] || '').slice(0, BEFORE + AFTER).replace(/\s+/g, ' ').trim() };
  }
  const { column, text, hay, first } = best;
  let from = Math.max(0, first - BEFORE);
  let to = Math.min(text.length, first + AFTER);
  // Cut between words when there is one nearby.
  if (from) { const sp = text.slice(from, first).search(/\s/); if (sp >= 0) from += sp + 1; }
  if (to < text.length) { const sp = text.lastIndexOf(' ', to); if (sp > first + 40) to = sp; }
  const spans = [];
  for (const re of res) {
    re.lastIndex = from; // searches the whole text, so the look-behind sees what precedes the window
    for (let m = re.exec(hay); m && m.index < to; m = re.exec(hay)) spans.push([m.index - from, Math.min(m.index + m[0].length, to) - from]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const raw = text.slice(from, to);
  let out = '';
  let pos = 0;
  for (const [a, b] of spans) {
    if (a < pos) continue;
    out += raw.slice(pos, a) + MARK_ON + raw.slice(a, b) + MARK_OFF;
    pos = b;
  }
  out += raw.slice(pos);
  return { column, snippet: `${from ? '…' : ''}${out.replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}` };
}

module.exports = { docsOfTranscript, parseQuery, snippetOf, filesOf, clipMiddle, SCOPES, MAX, MARK_ON, MARK_OFF };
