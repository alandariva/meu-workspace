'use strict';
// Markdown helpers for KB notes: headings/sections, wikilinks, tasks, titles and slugs.
// Everything works on the note body (frontmatter already split off) with '\n' line ends.

const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

function slugify(s, max = 80) {
  const out = fold(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
  return out || 'nota';
}

// Headings outside fenced code blocks: [{ line, level, title }].
function headings(body) {
  const lines = String(body ?? '').split('\n');
  const out = [];
  let fence = null;
  lines.forEach((l, i) => {
    const f = /^\s*(```+|~~~+)/.exec(l);
    if (f) { if (!fence) fence = f[1][0]; else if (f[1][0] === fence) fence = null; return; }
    if (fence) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(l);
    if (m) out.push({ line: i, level: m[1].length, title: m[2].trim() });
  });
  return out;
}

function title(body, fallback) {
  const h = headings(body).find((x) => x.level === 1);
  return h ? h.title : fallback;
}

// Section span [start, end) in lines: the heading line through the line before the next
// heading of the same or a higher level.
function findSection(body, name) {
  const lines = String(body ?? '').split('\n');
  const hs = headings(body);
  const want = fold(name).replace(/^#+\s*/, '');
  const i = hs.findIndex((h) => fold(h.title) === want);
  if (i < 0) return null;
  const h = hs[i];
  const next = hs.slice(i + 1).find((x) => x.level <= h.level);
  return { start: h.line, end: next ? next.line : lines.length, level: h.level, title: h.title };
}

function outline(body) {
  const lines = String(body ?? '').split('\n');
  const hs = headings(body);
  return hs.map((h, i) => {
    const next = hs.slice(i + 1).find((x) => x.level <= h.level);
    const end = next ? next.line : lines.length;
    return { level: h.level, title: h.title, chars: lines.slice(h.line + 1, end).join('\n').trim().length };
  });
}

function readSection(body, name) {
  const s = findSection(body, name);
  if (!s) return null;
  return String(body).split('\n').slice(s.start, s.end).join('\n').replace(/\s+$/, '');
}

// Appends text at the end of a section (created at the end of the note when missing).
function appendToSection(body, name, text, { level = 2 } = {}) {
  const add = String(text ?? '').replace(/\r\n/g, '\n').replace(/^\n+|\s+$/g, '');
  if (!add) return body;
  const lines = String(body ?? '').split('\n');
  const s = findSection(body, name);
  if (!s) {
    while (lines.length && lines.at(-1).trim() === '') lines.pop();
    return [...lines, '', `${'#'.repeat(level)} ${name}`, '', add, ''].join('\n');
  }
  let end = s.end;
  while (end > s.start + 1 && lines[end - 1].trim() === '') end--;
  // A list continues as a list; prose gets a blank line before it.
  const prev = lines[end - 1] || '';
  const listy = /^\s*([-*+]|\d+\.)\s/.test(prev) && /^\s*([-*+]|\d+\.)\s/.test(add);
  const insert = end === s.start + 1 || listy ? [add] : ['', add];
  if (end === s.start + 1) insert.unshift('');
  const after = lines.slice(end);
  const tail = after.length && after[0].trim() !== '' ? [''] : [];
  return [...lines.slice(0, end), ...insert, ...tail, ...after].join('\n');
}

// [[target]] / [[target|alias]] / [[target#section]] -> folded target names.
function links(text) {
  const out = new Set();
  const re = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
  let m;
  while ((m = re.exec(String(text ?? '')))) {
    const t = m[1].trim().split('/').pop().replace(/\.md$/i, '');
    if (t) out.add(slugify(t));
  }
  return [...out];
}

const TASK_RE = /^(\s*)[-*+] \[([ xX])\] (.*)$/;

// Task lines: [{ line, done, text, due, id, doneAt }].
function tasks(body) {
  const out = [];
  String(body ?? '').split('\n').forEach((l, i) => {
    const m = TASK_RE.exec(l);
    if (!m) return;
    const rest = m[3];
    const id = /\^(t-[a-z0-9]+)\s*$/.exec(rest)?.[1] || null;
    const due = /📅\s*(\d{4}-\d{2}-\d{2})/.exec(rest)?.[1] || null;
    const doneAt = /✅\s*(\d{4}-\d{2}-\d{2})/.exec(rest)?.[1] || null;
    const text = rest.replace(/\^t-[a-z0-9]+\s*$/, '').replace(/(📅|✅|⏳|🛫)\s*\d{4}-\d{2}-\d{2}/g, '').replace(/\s+/g, ' ').trim();
    out.push({ line: i, done: m[2] !== ' ', text, due, id, doneAt });
  });
  return out;
}

function taskLine({ text, due, id, done = false, doneAt = null }) {
  const parts = [`- [${done ? 'x' : ' '}] ${String(text).replace(/\s+/g, ' ').trim()}`];
  if (due) parts.push(`📅 ${due}`);
  if (doneAt) parts.push(`✅ ${doneAt}`);
  if (id) parts.push(`^${id}`);
  return parts.join(' ');
}

// Marks a task line done/undone, keeping the rest of the line.
function setTaskDone(line, done, today) {
  const m = TASK_RE.exec(line);
  if (!m) return line;
  let rest = m[3].replace(/\s*✅\s*\d{4}-\d{2}-\d{2}/, '');
  if (done) {
    const id = /\s*\^t-[a-z0-9]+\s*$/.exec(rest);
    rest = id ? `${rest.slice(0, id.index)} ✅ ${today}${id[0]}` : `${rest} ✅ ${today}`;
  }
  return `${m[1]}- [${done ? 'x' : ' '}] ${rest}`;
}

module.exports = { fold, slugify, headings, title, findSection, outline, readSection, appendToSection, links, tasks, taskLine, setTaskDone, TASK_RE };
