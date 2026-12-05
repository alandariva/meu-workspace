// Paths of files written in the chat (pure, shared with the node tests). What looks like a path
// here only becomes a link after the disk confirms it exists (window.api.locate).

const SEG = '[\\p{L}\\p{N}_.@+~-]';
// trailing location: ":12", ":12:5", ":12-20", "#L12", "#L12-L20"
const LOC_SRC = '(?::\\d+(?::\\d+)?(?:-\\d+)?|#L\\d+(?:-L?\\d+)?)';
const LOC_END = new RegExp(`${LOC_SRC}$`);

/** "src/a.ts:12:3" → { path: "src/a.ts", line: 12 }; "a.ts#L5-L9" → { path: "a.ts", line: 5 }. */
export function splitLocation(raw) {
  const s = String(raw || '').trim();
  const m = LOC_END.exec(s);
  if (!m) return { path: s, line: null };
  const line = Number(/\d+/.exec(m[0])[0]);
  return { path: s.slice(0, m.index), line: line > 0 ? line : null };
}

const WIN_ABS = /^[A-Za-z]:[\\/]/;
const isAbs = (p) => WIN_ABS.test(p) || p.startsWith('/') || p.startsWith('\\\\') || /^~[\\/]/.test(p);

/**
 * Whether the text of an inline code span (or a link target) could be a file path. Loose on
 * purpose (a bare "package.json" counts): the disk has the last word.
 */
export function looksLikePath(text) {
  let s = String(text || '').trim();
  if (!s || s.length > 400 || /[\n\r\t]/.test(s)) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(mailto|data|javascript):/i.test(s)) return false;
  if (/[<>|"*?(){}\[\]=;,$`!]/.test(s)) return false;
  s = splitLocation(s).path;
  if (!s || /^[.\\/~]+$/.test(s)) return false;
  if (/\s/.test(s) && !isAbs(s)) return false;
  if (!/\p{L}/u.test(s)) return false; // "1.5", "../.."
  if (WIN_ABS.test(s) || /^\.{1,2}[\\/]/.test(s) || /^~[\\/]/.test(s)) return true;
  if (s.startsWith('/')) return /^\/[^/]+\/./.test(s) || /\.\w{1,12}$/.test(s); // not a "/command"
  if (/[\\/]/.test(s)) return true;
  return /^[\p{L}\p{N}_.@+-]*[\p{L}\p{N}_@+-]\.[A-Za-z0-9_]{1,12}$/u.test(s) || /^\.[\p{L}\p{N}_-]+$/u.test(s);
}

// In running text a path needs a folder in it: "src/a.ts", "./a.ts", "C:\\x\\y", "/etc/hosts".
const TEXT_PATH = new RegExp(
  '(?<![\\p{L}\\p{N}_/\\\\.:@~-])('
  + `(?:[A-Za-z]:[\\\\/]|\\.{1,2}[\\\\/]|~[\\\\/]|/)?(?:${SEG}+[\\\\/])+${SEG}*\\.[A-Za-z0-9_]{1,12}`
  + `|[A-Za-z]:[\\\\/](?:${SEG}+[\\\\/])*${SEG}*`
  + `)(${LOC_SRC})?`,
  'gu',
);

/** Paths inside a piece of plain text: [{ start, end, raw }] (raw keeps a ":line" suffix). */
export function findPathsInText(text) {
  const out = [];
  const s = String(text || '');
  TEXT_PATH.lastIndex = 0;
  let m;
  while ((m = TEXT_PATH.exec(s))) {
    let raw = m[0];
    // a sentence ending right after the path: "veja src/a.ts." / "em C:\\x\\y."
    if (!m[2]) raw = raw.replace(/[.~-]+$/, '');
    const start = m.index;
    if (!raw || !looksLikePath(raw)) continue;
    // a slash between words ("e/ou", "input/output") is no path: it needs an extension or a root
    const { path } = splitLocation(raw);
    if (!/\.[A-Za-z0-9_]{1,12}$/.test(path) && !isAbs(path) && !/^\.{1,2}[\\/]/.test(path)) continue;
    out.push({ start, end: start + raw.length, raw });
  }
  return out;
}

const SKIP = new Set(['link', 'linkReference', 'inlineCode', 'code', 'html', 'definition', 'image', 'imageReference']);

/**
 * remark plugin: paths in plain text become links marked with data-mw-file (the markdown
 * renderer checks the disk and shows a file link, or the plain text when nothing is there).
 */
export function remarkFileRefs() {
  return (tree) => { walk(tree); };
}

function walk(node) {
  if (!node || !Array.isArray(node.children)) return;
  const next = [];
  let changed = false;
  for (const child of node.children) {
    if (child.type === 'text') {
      const hits = findPathsInText(child.value);
      if (!hits.length) { next.push(child); continue; }
      changed = true;
      let at = 0;
      for (const h of hits) {
        if (h.start > at) next.push({ type: 'text', value: child.value.slice(at, h.start) });
        next.push({
          type: 'link',
          url: '#',
          title: null,
          data: { hProperties: { dataMwFile: h.raw } },
          children: [{ type: 'text', value: h.raw }],
        });
        at = h.end;
      }
      if (at < child.value.length) next.push({ type: 'text', value: child.value.slice(at) });
      continue;
    }
    if (!SKIP.has(child.type)) walk(child);
    next.push(child);
  }
  if (changed) node.children = next;
}
