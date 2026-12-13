// What the Markdown preview of the file editor needs beyond the renderer itself (pure, shared with
// the node tests): which files have a preview, the frontmatter, heading anchors and which link or
// image targets are files on this machine.

export const isMarkdownFile = (path) => /\.(md|markdown)$/i.test(String(path || ''));

/** The folder of a file, with its trailing separator ("E:\\" stays a root, not the drive's cwd). */
export const folderOf = (path) => String(path || '').replace(/[^\\/]*$/, '');

/**
 * A YAML block at the very top (--- … ---) → { fields: [[key, value]], body }. Only the top level
 * is read; nested lines stay as text under their key. Anything that does not look like that (a
 * horizontal rule opening the document) is left in the body.
 */
export function splitFrontmatter(text) {
  const source = String(text || '').replace(/^\u{FEFF}/u, '');
  const none = { fields: [], body: source };
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
  if (!m) return none;
  const fields = [];
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const kv = /^([^\s:#-][^:]*):(?:\s+(.*))?$/.exec(line);
    if (kv) fields.push([kv[1].trim(), (kv[2] || '').trim()]);
    else if (fields.length && /^(\s|-)/.test(line)) fields[fields.length - 1][1] += `\n${line}`;
    else return none;
  }
  if (!fields.length) return none;
  return { fields: fields.map(([k, v]) => [k, fieldValue(v)]), body: source.slice(m[0].length) };
}

function fieldValue(value) {
  const lines = value.replace(/^[|>][+-]?(?=\n|$)/, '').split('\n');
  if (!lines[0]) lines.shift();
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
  const out = lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n');
  return /^(["'])[^\n]*\1$/.test(out) ? out.slice(1, -1) : out;
}

/** A heading's anchor the way GitHub writes it: "Como usar (v2)?" → "como-usar-v2". */
export const slugify = (text) =>
  String(text || '').trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');

export const HEADING_PREFIX = 'mdh-'; // keeps document anchors apart from the app's own ids

const textOf = (node) => (node.type === 'text' ? node.value : (node.children || []).map(textOf).join(''));

/** rehype plugin: ids on the headings; repeated titles get -1, -2… */
export function rehypeHeadingIds() {
  return (tree) => {
    const used = new Set();
    const walk = (node) => {
      if (node.type === 'element' && /^h[1-6]$/.test(node.tagName)) {
        const base = slugify(textOf(node));
        let slug = base;
        for (let n = 1; used.has(slug); n++) slug = `${base}-${n}`;
        used.add(slug);
        node.properties = { ...node.properties, id: HEADING_PREFIX + slug };
      }
      for (const child of node.children || []) walk(child);
    };
    walk(tree);
  };
}

const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

/**
 * A network path (\\\\server\\share, //host/x, file://host/x). Looking one up on Windows contacts
 * the server with the user's credentials, so a document must not trigger it by being opened.
 */
export const isRemotePath = (p) => /^\s*(?:[\\/]{2}|file:(?!\/\/\/(?![\\/])))/i.test(String(p || ''));

/** The local file a link or image target names, { path, line }; null for web, anchors and network. */
export function localTarget(href) {
  let s = String(href || '').trim();
  if (!s || s.startsWith('#')) return null;
  const file = /^file:/i.test(s);
  if (!file && /^[a-z][a-z0-9+.-]+:/i.test(s)) return null; // two letters or more: not a drive
  const hash = s.indexOf('#');
  const fragment = hash < 0 ? '' : s.slice(hash + 1);
  if (hash >= 0) s = s.slice(0, hash);
  s = decode(s.replace(/\?.*$/, ''));
  if (!s || isRemotePath(s)) return null;
  const line = /^L(\d+)/.exec(fragment) || /:(\d+)(?::\d+)?$/.exec(s);
  return { path: s.replace(/:\d+(?::\d+)?$/, ''), line: line && Number(line[1]) > 0 ? Number(line[1]) : null };
}
