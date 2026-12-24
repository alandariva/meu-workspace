'use strict';
// Minimal YAML frontmatter for knowledge-base notes. Understands the subset the KB writes
// (scalars, quoted strings, inline lists, block lists) and keeps every other line verbatim,
// so editing one field never reformats what the user (or Obsidian) wrote.

const FENCE = /^---\s*$/;

// Splits a note into { entries | null, body, eol }. Entries keep their raw lines; the body has '\n'
// line ends and `eol` is what the file uses.
function split(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const lines = src.split(/\r?\n/);
  if (!FENCE.test(lines[0] || '')) return { entries: null, body: lines.join('\n'), eol: detectEol(src) };
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (FENCE.test(lines[i])) { end = i; break; }
  if (end < 0) return { entries: null, body: lines.join('\n'), eol: detectEol(src) };
  return { entries: parseEntries(lines.slice(1, end)), body: lines.slice(end + 1).join('\n'), eol: detectEol(src) };
}

const detectEol = (s) => (/\r\n/.test(s) ? '\r\n' : '\n');

function parseEntries(lines) {
  const entries = [];
  let cur = null;
  for (const line of lines) {
    const m = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
    if (m && !/^\s/.test(line)) {
      cur = { key: m[1], raw: [line] };
      entries.push(cur);
    } else if (cur) {
      cur.raw.push(line); // continuation (block list, nested map, multi-line string)
    } else {
      entries.push({ key: null, raw: [line] }); // comment / blank before the first key
    }
  }
  for (const e of entries) if (e.key) e.value = parseValue(e.raw);
  return entries;
}

function unquote(s) {
  const t = s.trim();
  if (t.length >= 2 && t[0] === '"' && t.at(-1) === '"') {
    try { return JSON.parse(t); } catch { return t.slice(1, -1); }
  }
  if (t.length >= 2 && t[0] === "'" && t.at(-1) === "'") return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

function scalar(s) {
  const t = s.trim();
  if (t === '' || t === '~' || t === 'null') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(t) && !/^0\d/.test(t)) return Number(t);
  return unquote(t);
}

// Index just past the quoted string that starts at `i`; -1 when it is never closed.
function quoteEnd(s, i) {
  for (let j = i + 1; j < s.length; j++) {
    if (s[i] === '"' && s[j] === '\\') { j++; continue; }
    if (s[j] !== s[i]) continue;
    if (s[i] === "'" && s[j + 1] === "'") { j++; continue; }
    return j + 1;
  }
  return -1;
}

// Drops a trailing " # comment"; a '#' inside quotes is text. Quotes only open where a value starts.
function stripComment(s) {
  const flow = s[0] === '[';
  let start = true;
  for (let i = 0; i < s.length; i++) {
    if (start && (s[i] === '"' || s[i] === "'")) {
      const end = quoteEnd(s, i);
      if (end > 0) { i = end - 1; start = false; continue; }
    }
    if (s[i] === '#' && i > 0 && /\s/.test(s[i - 1])) return s.slice(0, i).trimEnd();
    if (!/\s/.test(s[i])) start = flow && (s[i] === '[' || s[i] === ',');
  }
  return s;
}

// Splits "a, "b, c", 'd'" on top-level commas.
function splitFlow(s) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if ((ch === '"' || ch === "'") && !cur.trim()) {
      const end = quoteEnd(s, i);
      if (end > 0) { cur += s.slice(i, end); i = end - 1; continue; }
    }
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

// Returns the parsed value, or undefined when the entry uses YAML we don't model (kept raw).
function parseValue(raw) {
  const first = stripComment(raw[0].slice(raw[0].indexOf(':') + 1).trim());
  const rest = raw.slice(1).filter((l) => l.trim() !== '');
  if (!rest.length) {
    // "[[link]]" unquoted is a nested flow list in YAML; read it as the link text people mean.
    if (/^\[\[[^\]]+\]\]$/.test(first)) return first;
    if (first.startsWith('[') && first.endsWith(']')) return splitFlow(first.slice(1, -1)).map(scalar).filter((v) => v !== null);
    if (first.startsWith('{') || first === '|' || first === '>' || first.startsWith('&') || first.startsWith('*')) return undefined;
    return scalar(first);
  }
  if (first === '' && rest.every((l) => /^\s*-\s/.test(l) || /^\s*-$/.test(l))) {
    return rest.map((l) => scalar(l.replace(/^\s*-\s?/, ''))).filter((v) => v !== null);
  }
  return undefined;
}

function needsQuote(s) {
  return s === '' || /^[\s[\]{}&*!|>'"%@`#,?-]/.test(s) || /:\s|\s#|:$/.test(s) || /^\s|\s$/.test(s)
    || /^(true|false|null|~|yes|no|on|off)$/i.test(s) || /^-?\d+(\.\d+)?$/.test(s) || /[\n\r\t]/.test(s);
}

function fmtScalar(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  return needsQuote(s) ? JSON.stringify(s) : s;
}

function fmtValue(v) {
  if (Array.isArray(v)) return `[${v.map(fmtScalar).join(', ')}]`;
  return fmtScalar(v);
}

function get(entries, key) {
  const e = (entries || []).find((x) => x.key === key);
  return e ? e.value : undefined;
}

// Object view of the parsed fields (raw-only entries are skipped).
function toObject(entries) {
  const o = {};
  for (const e of entries || []) if (e.key && e.value !== undefined) o[e.key] = e.value;
  return o;
}

// Sets (or removes, with value === undefined) a field; only that entry's lines change.
function set(entries, key, value) {
  const list = entries || [];
  const i = list.findIndex((x) => x.key === key);
  if (value === undefined) {
    if (i >= 0) list.splice(i, 1);
    return list;
  }
  const line = `${key}: ${fmtValue(value)}`.replace(/\s+$/, '');
  const entry = { key, raw: [line], value: Array.isArray(value) ? [...value] : value };
  if (i >= 0) list[i] = entry; else list.push(entry);
  return list;
}

function join(entries, body, eol = '\n') {
  const b = String(body ?? '').replace(/\r\n/g, '\n');
  if (!entries || !entries.length) return b.replace(/\n/g, eol);
  const fm = entries.flatMap((e) => e.raw);
  return ['---', ...fm, '---', b].join('\n').replace(/\n/g, eol);
}

// Builds entries from a plain object, in the given key order.
function fromObject(obj, order = []) {
  const keys = [...order.filter((k) => k in obj), ...Object.keys(obj).filter((k) => !order.includes(k))];
  const entries = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined || v === null || (Array.isArray(v) && !v.length) || v === '') continue;
    set(entries, k, v);
  }
  return entries;
}

module.exports = { split, join, get, set, toObject, fromObject, fmtValue, parseValue };
