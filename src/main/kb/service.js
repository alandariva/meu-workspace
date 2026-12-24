'use strict';
// Knowledge base service: the single writer of the vault. Agents (through the kb MCP server)
// and the app UI both go through it, so every write is validated, queued, written atomically,
// indexed and committed to git, and the UI hears about it.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fm = require('./frontmatter');
const md = require('./markdown');
const { TYPES, COMMON_ORDER, isType, validate, normalizeFields } = require('./schema');
const { KbIndex, terms } = require('./index-db');
const { KbGit } = require('./git');

const AI_SECTION = 'Notas da IA';
const SMALL_NOTE = 3000; // chars: read whole notes up to this size, else return the outline
const SKIP_DIRS = new Set(['.git', '.kb', '.obsidian', '.trash', 'node_modules']);

const pad = (n) => String(n).padStart(2, '0');
function today(d = new Date()) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function stamp(d = new Date()) { return `${today(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; }
const toPosix = (p) => p.split(path.sep).join('/');
const unlink = (v) => String(v ?? '').trim().replace(/^\[\[|\]\]$/g, '').split('|')[0].trim();
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex');

class KbError extends Error {}

// Identifier-like words of a title: letters+digits (hml02, v2) or ALL CAPS (SAP, VPN).
function identifiers(title) {
  const out = new Set();
  for (const w of String(title || '').split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 2) continue;
    if ((/\p{L}/u.test(w) && /\d/.test(w)) || (w.length >= 3 && w === w.toUpperCase() && /\p{L}/u.test(w))) out.add(md.fold(w));
  }
  return [...out];
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
}

class KbService extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir                       vault folder
   * @param {(id: string) => object|null} [o.sessionInfo]  sessionId -> { title, provider, project: { name } | null }
   * @param {number} [o.commitDelayMs]
   * @param {boolean} [o.watch]                  watch the folder for edits made outside the app
   */
  constructor({ dir, sessionInfo, commitDelayMs = 30000, watch = true, log } = {}) {
    super();
    this.dir = path.resolve(dir);
    this.sessionInfo = sessionInfo || (() => null);
    this.logFn = log || ((level, msg) => (level === 'warn' || level === 'error' ? console.warn : console.log)(`[kb] ${msg}`));
    this.git = new KbGit(this.dir, { debounceMs: commitDelayMs, log: (l, m) => this.logFn(l, m) });
    this.watchEnabled = watch;
    this.index = null;
    this.queue = Promise.resolve();
    this.written = new Map(); // rel -> hash of what we last wrote (to ignore our own watcher events)
    this.watcher = null;
    this.watchTimers = new Map();
    this.ready = false;
  }

  // ------------------------------------------------------------------ lifecycle

  async open() {
    this.ensureLayout();
    this.index = new KbIndex(path.join(this.dir, '.kb', 'index.sqlite'));
    this.scan();
    await this.git.init();
    if (this.git.available) {
      const head = await this.git.run(['rev-parse', '--verify', 'HEAD'], { allowFail: true });
      if (!head.ok) for (const f of ['KB.md', '.gitignore']) this.git.queue(f, { author: 'humano', label: 'base criada' });
    }
    if (this.watchEnabled) this.startWatch();
    this.ready = true;
    return this.status();
  }

  async dispose() {
    this.ready = false;
    if (this.watcher) { try { this.watcher.close(); } catch { /* ignore */ } this.watcher = null; }
    for (const t of this.watchTimers.values()) clearTimeout(t);
    await this.queue.catch(() => {});
    await this.git.flush().catch(() => {});
    this.git.dispose();
    if (this.index) this.index.close();
  }

  ensureLayout() {
    fs.mkdirSync(this.dir, { recursive: true });
    const folders = new Set(Object.values(TYPES).map((t) => t.folder));
    for (const f of [...folders, 'anexos']) fs.mkdirSync(path.join(this.dir, f), { recursive: true });
    const gi = path.join(this.dir, '.gitignore');
    if (!fs.existsSync(gi)) fs.writeFileSync(gi, '.kb/\n.obsidian/workspace*.json\n.trash/\n');
    const readme = path.join(this.dir, 'KB.md');
    if (!fs.existsSync(readme)) fs.writeFileSync(readme, KB_README);
  }

  status() {
    return { dir: this.dir, ready: this.ready, git: !!this.git.available, ...(this.index ? this.index.counts() : {}) };
  }

  // ------------------------------------------------------------------ files & index

  abs(rel) {
    const p = path.resolve(this.dir, rel);
    const root = this.dir.endsWith(path.sep) ? this.dir : this.dir + path.sep;
    if (!p.startsWith(root)) throw new KbError(`caminho fora da base: ${rel}`);
    return p;
  }

  rel(abs) { return toPosix(path.relative(this.dir, abs)); }

  walk(dir = this.dir, out = []) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) this.walk(path.join(dir, e.name), out); }
      else if (e.isFile() && e.name.toLowerCase().endsWith('.md')) out.push(path.join(dir, e.name));
    }
    return out;
  }

  // Reindexes changed files and drops deleted ones. Returns the paths that changed.
  scan() {
    const known = this.index.known();
    const changed = [];
    for (const abs of this.walk()) {
      const rel = this.rel(abs);
      const st = fs.statSync(abs);
      const k = known.get(rel);
      known.delete(rel);
      if (k && k.mtime === Math.round(st.mtimeMs) && k.size === st.size) continue;
      this.indexFile(rel);
      changed.push(rel);
    }
    for (const rel of known.keys()) { this.index.remove(rel); changed.push(rel); }
    return changed;
  }

  indexFile(rel) {
    const abs = this.abs(rel);
    let text;
    let st;
    try { text = fs.readFileSync(abs, 'utf8'); st = fs.statSync(abs); } catch { this.index.remove(rel); return null; }
    const doc = this.parseDoc(rel, text, st);
    this.index.upsert(doc);
    return doc;
  }

  parseDoc(rel, text, st) {
    const { entries, body } = fm.split(text);
    const f = fm.toObject(entries);
    const base = path.posix.basename(rel, '.md');
    const slug = md.slugify(base);
    const tipo = isType(f.tipo) ? f.tipo : null;
    const inlineTags = [...body.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gu)].map((m) => m[1]);
    const fmTags = Array.isArray(f.tags) ? f.tags : f.tags ? String(f.tags).split(',') : [];
    const tags = [...new Set([...fmTags, ...inlineTags].map((t) => md.fold(String(t).replace(/^#/, ''))).filter(Boolean))];
    const vals = { tags };
    const fmLinks = [];
    for (const [k, v] of Object.entries(f)) {
      if (['resumo', 'criado', 'atualizado', 'tags', 'tipo'].includes(k)) continue;
      const list = Array.isArray(v) ? v : [v];
      const out = [];
      for (const x of list) {
        if (x == null || typeof x === 'object') continue;
        const s = String(x);
        if (/^\[\[.+\]\]$/.test(s.trim())) { const l = md.slugify(unlink(s)); out.push(l); fmLinks.push(l); } else out.push(md.fold(s));
      }
      if (out.length) vals[k] = out;
    }
    return {
      path: rel, slug, tipo,
      titulo: md.title(body, base),
      resumo: typeof f.resumo === 'string' ? f.resumo : null,
      projeto: f.projeto ? md.slugify(unlink(f.projeto)) : null,
      dono: f.dono === 'ia' ? 'ia' : 'humano',
      status: typeof f.status === 'string' ? f.status : null,
      atualizado: typeof f.atualizado === 'string' ? f.atualizado : st ? stamp(new Date(st.mtimeMs)) : null,
      tags, fields: f, vals, body,
      links: [...new Set([...md.links(body), ...fmLinks])].filter((l) => l !== slug),
      tasks: md.tasks(body),
      mtime: st ? st.mtimeMs : Date.now(), size: st ? st.size : Buffer.byteLength(text),
    };
  }

  // Atomic write: temp file + rename (retries while another program holds the file).
  writeFile(rel, text) {
    const abs = this.abs(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tmp, text);
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, abs); break; } catch (e) {
        if (i >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) { fs.rmSync(tmp, { force: true }); throw e; }
        const until = Date.now() + 40 * (i + 1);
        while (Date.now() < until) { /* brief wait for the other program to release the file */ }
      }
    }
    this.written.set(rel, hash(text));
  }

  // ------------------------------------------------------------------ watching

  startWatch() {
    try {
      const later = (key, fn) => {
        clearTimeout(this.watchTimers.get(key));
        this.watchTimers.set(key, setTimeout(() => { this.watchTimers.delete(key); fn(); }, 400));
      };
      this.watcher = fs.watch(this.dir, { recursive: true }, (ev, name) => {
        if (!name) return;
        const rel = toPosix(String(name));
        if (rel.split('/').some((p) => p.startsWith('.') || p === 'node_modules')) return;
        if (rel.toLowerCase().endsWith('.md')) later(rel, () => this.onExternal(rel));
        // Renaming, moving or deleting a folder says nothing about the notes in it (Windows).
        else if (ev === 'rename' && this.maybeFolder(rel)) later('*', () => this.onExternalFolder());
      });
      this.watcher.on('error', (e) => this.logFn('warn', `watcher: ${e.message}`));
    } catch (e) {
      this.logFn('warn', `não foi possível observar a pasta (${e.message}); edições externas só aparecem ao reabrir`);
    }
  }

  /** Whether `rel` is a folder, or was one with notes in it. */
  maybeFolder(rel) {
    try { return fs.statSync(this.abs(rel)).isDirectory(); } catch { /* gone */ }
    return !!this.index && [...this.index.known().keys()].some((p) => p.startsWith(`${rel}/`));
  }

  onExternalFolder() {
    this.enqueue(() => {
      const paths = this.scan();
      if (!paths.length) return;
      for (const rel of paths) { this.written.delete(rel); this.git.queue(rel, { author: 'externo', label: 'edição fora do app' }); }
      this.emit('changed', { paths, author: 'externo' });
    }).catch((e) => this.logFn('warn', `reindexar a base: ${e.message}`));
  }

  onExternal(rel) {
    this.enqueue(() => {
      let text = null;
      try { text = fs.readFileSync(this.abs(rel), 'utf8'); } catch { /* deleted */ }
      if (text != null && this.written.get(rel) === hash(text)) return; // our own write
      this.written.delete(rel);
      if (text == null) this.index.remove(rel); else this.indexFile(rel);
      this.git.queue(rel, { author: 'externo', label: 'edição fora do app' });
      this.emit('changed', { paths: [rel], author: 'externo' });
    }).catch((e) => this.logFn('warn', `reindexar ${rel}: ${e.message}`));
  }

  // ------------------------------------------------------------------ write queue

  enqueue(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  // Saves a note's new text, reindexes it, schedules the commit and tells the UI.
  commitWrite(rel, text, ctx) {
    this.writeFile(rel, text);
    const doc = this.indexFile(rel);
    const info = ctx.sessionId ? this.sessionInfo(ctx.sessionId) : null;
    const label = info?.title ? `"${info.title}"${info.provider ? ` (${info.provider})` : ''}` : '';
    this.git.queue(rel, { author: ctx.author === 'ia' ? 'ia' : 'humano', sessionId: ctx.sessionId || null, label });
    this.emit('changed', { paths: [rel], author: ctx.author || 'humano', sessionId: ctx.sessionId || null });
    return doc;
  }

  // Updates atualizado / fonte on AI writes; human edits keep their text as typed.
  touch(entries, ctx) {
    if (!entries) return entries;
    if (!fm.get(entries, 'tipo') && ctx.author !== 'ia') return entries;
    fm.set(entries, 'atualizado', stamp());
    if (ctx.sessionId) {
      const src = `sessao:${String(ctx.sessionId).slice(0, 8)}`;
      const cur = fm.get(entries, 'fonte');
      const list = (Array.isArray(cur) ? cur : cur ? [cur] : []).filter((x) => x !== src);
      fm.set(entries, 'fonte', [...list, src].slice(-5));
    }
    return entries;
  }

  // ------------------------------------------------------------------ resolving notes

  resolve(ref) {
    const r = unlink(ref);
    if (!r) throw new KbError('informe a nota (slug, título ou caminho)');
    if (/\.md$/i.test(r) || r.includes('/')) {
      const rel = toPosix(r.replace(/^\/+/, '')).replace(/(\.md)?$/i, '.md');
      const doc = this.index.byPath(rel);
      if (doc) return doc;
    }
    const hits = this.index.bySlug(md.slugify(r.split('/').pop().replace(/\.md$/i, '')));
    if (hits.length) return hits[0];
    const near = this.index.search(r, { limit: 3 });
    throw new KbError(`nota não encontrada: "${r}"${near.length ? `. Parecidas: ${near.map((n) => n.slug).join(', ')}` : ''}`);
  }

  load(doc) {
    const text = fs.readFileSync(this.abs(doc.path), 'utf8');
    const { entries, body, eol } = fm.split(text);
    return { text, entries, body: body.replace(/\r\n/g, '\n'), eol };
  }

  projectOf(ctx, given) {
    if (given) return md.slugify(unlink(given));
    const info = ctx.sessionId ? this.sessionInfo(ctx.sessionId) : null;
    return info?.project?.name ? md.slugify(info.project.name) : null;
  }

  projectName(ctx, slug) {
    const info = ctx.sessionId ? this.sessionInfo(ctx.sessionId) : null;
    return info?.project?.name && md.slugify(info.project.name) === slug ? info.project.name : slug;
  }

  folderFor(tipo, projeto) {
    const def = TYPES[tipo];
    if (tipo === 'projeto') return null;
    return def.byProject && projeto ? `projetos/${projeto}/${def.folder}` : def.folder;
  }

  uniqueSlug(base, pathOf = null) {
    let slug = base;
    for (let i = 2; this.index.slugTaken(slug) || (pathOf && this.onDisk(pathOf(slug))); i++) slug = `${base}-${i}`;
    return slug;
  }

  /**
   * The vault path of an existing entry, whatever the case it was typed in ("tarefas.md" finds
   * "Tarefas.md": the same file on Windows and macOS). Null when nothing is there. What the app
   * creates on its own asks here first, so a file written by hand is never replaced.
   */
  onDisk(rel) {
    let dir = this.dir;
    const found = [];
    for (const part of rel.split('/')) {
      let names;
      try { names = fs.readdirSync(dir); } catch { return null; }
      const name = names.includes(part) ? part : names.find((n) => n.toLowerCase() === part.toLowerCase());
      if (!name) return null;
      found.push(name);
      dir = path.join(dir, name);
    }
    return found.join('/');
  }

  /** The indexed note of a file that exists on disk (indexed now when the watcher has not seen it yet). */
  existing(rel) {
    const real = this.onDisk(rel);
    if (!real) return null;
    if (!this.index.byPath(real)) this.indexFile(real);
    return this.index.byPath(real);
  }

  // ------------------------------------------------------------------ reading

  search(q, { tipo, projeto, limite = 8 } = {}) {
    if (tipo && !isType(tipo)) throw new KbError(`tipo inválido "${tipo}"`);
    return this.index.search(q, { tipo, projeto: projeto ? md.slugify(unlink(projeto)) : null, limit: Math.min(25, limite || 8) });
  }

  // { doc, mode: 'full'|'section'|'outline', text, outline, extra }
  read(ref, { secao, completo = false } = {}) {
    const doc = this.resolve(ref);
    const { text, body } = this.load(doc);
    const extra = {};
    if (doc.tipo === 'time') extra.membros = this.index.withValue('times', doc.slug).map((p) => ({ slug: p.slug, titulo: p.titulo, papel: p.fields.papel || null }));
    if (secao) {
      const s = md.readSection(body, secao);
      if (s == null) throw new KbError(`seção "${secao}" não existe em ${doc.slug}. Seções: ${md.outline(body).map((h) => h.title).join(' | ') || '(nenhuma)'}`);
      return { doc, mode: 'section', text: s, extra };
    }
    if (completo || text.length <= SMALL_NOTE) return { doc, mode: 'full', text: text.replace(/\r\n/g, '\n'), extra };
    return { doc, mode: 'outline', text: null, outline: md.outline(body), extra };
  }

  query(filters = {}) {
    const f = { ...filters };
    if (f.tipo && !isType(f.tipo)) throw new KbError(`tipo inválido "${f.tipo}"`);
    if (f.projeto) f.projeto = md.slugify(unlink(f.projeto));
    if (f.campo) f.campo = Object.fromEntries(Object.entries(f.campo).map(([k, v]) => [k, /^\[\[/.test(String(v)) ? md.slugify(unlink(v)) : v]));
    return this.index.query(f);
  }

  tasks(filters = {}) {
    const f = { ...filters };
    if (f.projeto) f.projeto = md.slugify(unlink(f.projeto));
    return this.index.tasks(f);
  }

  backlinks(ref) { return this.index.backlinks(this.resolve(ref).slug); }

  // ------------------------------------------------------------------ writing (agents and UI)

  /**
   * Creates a note, unless a similar one exists (then returns the candidates and writes nothing).
   * input: { tipo, titulo, resumo, texto?, secoes?, projeto?, tags?, status?, campos?, nova? }
   */
  note(input, ctx = {}) {
    return this.enqueue(() => {
      const tipo = input.tipo || 'nota';
      const titulo = String(input.titulo || '').replace(/\s+/g, ' ').trim();
      if (!isType(tipo)) throw new KbError(`tipo inválido "${tipo}". Use: ${Object.keys(TYPES).join(', ')}`);
      if (!titulo) throw new KbError('titulo é obrigatório');
      const def = TYPES[tipo];
      const resumo = String(input.resumo || '').replace(/\s+/g, ' ').trim();
      if (ctx.author === 'ia' && tipo !== 'diario' && !resumo) throw new KbError('resumo é obrigatório: uma linha dizendo do que a nota trata');
      if (resumo.length > 240) throw new KbError('resumo deve ter no máximo 240 caracteres (uma linha)');
      const projeto = def.byProject || tipo === 'projeto' ? (tipo === 'projeto' ? md.slugify(titulo) : this.projectOf(ctx, input.projeto)) : null;
      const campos = normalizeFields(tipo, { ...(input.campos || {}), status: input.status ?? input.campos?.status, tags: input.tags ?? input.campos?.tags }, md.slugify);
      const errs = validate(tipo, campos);
      if (errs.length) throw new KbError(errs.join('; '));

      // Same-topic check (skipped with nova: true).
      const baseSlug = tipo === 'diario' ? md.slugify(input.data || today()) : md.slugify(titulo);
      if (!input.nova) {
        const similar = this.similar(tipo, titulo, resumo, baseSlug, def.byProject ? projeto : null);
        if (similar.length) return { status: 'parecidas', parecidas: similar };
      }

      const pathOf = (s) => `${tipo === 'projeto' ? `projetos/${s}` : this.folderFor(tipo, projeto)}/${s}.md`;
      const slug = tipo === 'diario' ? baseSlug : this.uniqueSlug(def.dated ? `${today()}-${baseSlug}` : baseSlug, pathOf);
      const rel = pathOf(slug);
      if (tipo === 'diario' && (this.index.slugTaken(slug) || this.onDisk(rel))) throw new KbError(`o diário de ${slug} já existe; use kb_append`);
      if (projeto && tipo !== 'projeto') this.ensureProject(projeto, ctx);

      const fields = {
        tipo,
        resumo: resumo || undefined,
        status: campos.status ?? def.defaultStatus,
        projeto: projeto && tipo !== 'projeto' ? `[[${projeto}]]` : undefined,
        tags: campos.tags,
        ...Object.fromEntries(Object.entries(campos).filter(([k]) => !['status', 'tags', 'dono'].includes(k))),
        dono: ctx.author === 'ia' ? 'ia' : 'humano',
        criado: stamp(),
        atualizado: stamp(),
        fonte: ctx.sessionId ? [`sessao:${String(ctx.sessionId).slice(0, 8)}`] : undefined,
      };
      const entries = fm.fromObject(fields, COMMON_ORDER);
      let body = `# ${tipo === 'diario' ? slug : titulo}\n`;
      const texto = String(input.texto || '').replace(/\r\n/g, '\n').trim();
      if (texto) body += `\n${texto}\n`;
      const secoes = input.secoes && typeof input.secoes === 'object' ? input.secoes : {};
      for (const [name, content] of Object.entries(secoes)) {
        if (String(content || '').trim()) body = md.appendToSection(body, name, String(content));
      }
      if (ctx.author !== 'ia' && !texto && !Object.keys(secoes).length) {
        for (const s of def.sections) body += `\n## ${s}\n`;
      }
      this.commitWrite(rel, fm.join(entries, body.replace(/\n*$/, '\n')), ctx);
      const relacionadas = this.index.search(`${titulo} ${resumo}`, { limit: 4 }).filter((n) => n.path !== rel).slice(0, 3);
      return { status: 'criada', nota: slug, caminho: rel, relacionadas, semNota: this.danglingLinks(rel) };
    });
  }

  // Links of a note that point to no note yet (so the agent can create them if they matter).
  danglingLinks(rel) {
    return this.index.dangling(rel).slice(0, 8);
  }

  // Notes of the same type (and project) that look like the same topic.
  similar(tipo, titulo, resumo, slug, projeto) {
    const tA = new Set(terms(titulo));
    const rA = new Set(terms(`${titulo} ${resumo}`));
    const out = [];
    const seen = new Set();
    const consider = (n, forced, motivo) => {
      if (seen.has(n.path)) return;
      const sim = forced ?? (0.6 * jaccard(tA, new Set(terms(n.titulo))) + 0.4 * jaccard(rA, new Set(terms(`${n.titulo} ${n.resumo || ''}`))));
      if (sim < 0.34) return;
      seen.add(n.path);
      let secoes = [];
      try { secoes = md.outline(this.load(n).body).filter((h) => h.level > 1).map((h) => h.title); } catch { /* unreadable */ }
      out.push({ nota: n.slug, titulo: n.titulo, resumo: n.resumo, secoes, dono: n.dono, similaridade: Math.round(sim * 100) / 100, ...(motivo ? { motivo } : {}) });
    };
    const sameScope = (n) => !(projeto && n.projeto && n.projeto !== projeto);
    for (const n of this.index.bySlug(slug)) if (n.tipo === tipo) consider(n, 1);
    for (const n of this.index.search(`${titulo} ${resumo}`, { tipo, limit: 6 })) if (sameScope(n)) consider(n);
    // Identifiers in the title (hml02, SAP, VPN…) that few notes mention: a note of the same
    // type that mentions one is probably about the same thing, even when worded differently.
    for (const t of identifiers(titulo)) {
      if (this.index.docFreq(t) > 2) continue;
      for (const n of this.index.search(t, { tipo, limit: 3 })) {
        if (sameScope(n) && terms(`${n.titulo} ${n.resumo || ''}`).includes(t)) consider(n, 0.5, `menciona "${t}"`);
      }
    }
    return out.sort((a, b) => b.similaridade - a.similaridade).slice(0, 3);
  }

  // The project note for `slug` (created on first use, so project links resolve). A file already
  // there without the `tipo: projeto` field was written by hand: it is used as it is.
  ensureProject(slug, ctx) {
    const rel = `projetos/${slug}/${slug}.md`;
    const hit = this.index.bySlug(slug).find((n) => n.tipo === 'projeto') || this.existing(rel);
    if (hit) return hit;
    const name = this.projectName(ctx, slug);
    const entries = fm.fromObject({ tipo: 'projeto', resumo: `Projeto ${name}`, status: 'ativo', dono: 'ia', criado: stamp(), atualizado: stamp() }, COMMON_ORDER);
    this.commitWrite(rel, fm.join(entries, `# ${name}\n`), ctx);
    return this.index.byPath(rel);
  }

  // Appends text to a section. On notes owned by the user, AI text goes to "Notas da IA".
  append({ nota, secao, texto }, ctx = {}) {
    return this.enqueue(() => {
      const add = String(texto || '').trim();
      if (!add) throw new KbError('texto vazio');
      const doc = this.resolve(nota);
      const { entries, body, eol } = this.load(doc);
      let target = secao ? String(secao).replace(/^#+\s*/, '').trim() : null;
      let redirected = false;
      if (ctx.author === 'ia' && doc.dono === 'humano' && (!target || md.fold(target) !== md.fold(AI_SECTION))) { target = AI_SECTION; redirected = true; }
      // Headings inside the added text stay below the section they go into.
      const level = target ? (md.findSection(body, target)?.level || 2) : 1;
      const text = add.replace(/^(#{1,6})(\s)/gm, (m, h, sp) => (h.length <= level ? `${'#'.repeat(Math.min(6, level + 1))}${sp}` : m));
      const next = target ? md.appendToSection(body, target, text) : `${body.replace(/\s+$/, '')}\n\n${text}\n`;
      this.commitWrite(doc.path, fm.join(this.touch(entries, ctx), next, eol), ctx);
      return { status: 'ok', nota: doc.slug, secao: target || '(fim da nota)', ...(redirected ? { aviso: `nota do usuário: texto gravado em "${AI_SECTION}"` } : {}) };
    });
  }

  // Replaces one exact passage (must appear exactly once) — fails if the note changed.
  replace({ nota, antigo, novo }, ctx = {}) {
    return this.enqueue(() => {
      const doc = this.resolve(nota);
      if (ctx.author === 'ia' && doc.dono === 'humano') throw new KbError(`${doc.slug} é uma nota do usuário (dono: humano); a IA só pode acrescentar (kb_append grava em "${AI_SECTION}")`);
      const from = String(antigo ?? '').replace(/\r\n/g, '\n');
      if (!from.trim()) throw new KbError('antigo vazio');
      const { entries, body, eol } = this.load(doc);
      const count = body.split(from).length - 1;
      if (count === 0) throw new KbError(`trecho não encontrado em ${doc.slug} (a nota pode ter mudado): releia a seção com kb_read`);
      if (count > 1) throw new KbError(`o trecho aparece ${count} vezes em ${doc.slug}; inclua mais contexto para ficar único`);
      const next = body.replace(from, () => String(novo ?? '').replace(/\r\n/g, '\n'));
      this.commitWrite(doc.path, fm.join(this.touch(entries, ctx), next, eol), ctx);
      return { status: 'ok', nota: doc.slug };
    });
  }

  // Sets frontmatter fields: { nota, campos: { status: 'substituida', ... } } (null removes).
  set({ nota, campos }, ctx = {}) {
    return this.enqueue(() => {
      const doc = this.resolve(nota);
      if (ctx.author === 'ia' && doc.dono === 'humano') throw new KbError(`${doc.slug} é uma nota do usuário (dono: humano); a IA não altera os campos dela`);
      if (!campos || typeof campos !== 'object' || !Object.keys(campos).length) throw new KbError('informe campos: { nome: valor }');
      if (ctx.author === 'ia' && ('dono' in campos || 'criado' in campos)) throw new KbError('dono e criado não podem ser alterados pela IA');
      const tipo = campos.tipo || doc.tipo;
      if (tipo && !isType(tipo)) throw new KbError(`tipo inválido "${tipo}"`);
      const norm = tipo ? normalizeFields(tipo, campos, md.slugify) : campos;
      const errs = tipo ? validate(tipo, { ...doc.fields, ...norm }) : [];
      if (errs.length) throw new KbError(errs.join('; '));
      if (typeof norm.resumo === 'string' && norm.resumo.length > 240) throw new KbError('resumo deve ter no máximo 240 caracteres');
      const { entries, body, eol } = this.load(doc);
      const list = entries || [];
      for (const [k, v] of Object.entries(norm)) {
        if (!/^[A-Za-z_][\w-]*$/.test(k)) throw new KbError(`nome de campo inválido: ${k}`);
        fm.set(list, k, v === null ? undefined : v);
      }
      this.commitWrite(doc.path, fm.join(this.touch(list, ctx), body, eol), ctx);
      return { status: 'ok', nota: doc.slug, campos: Object.keys(norm), semNota: this.danglingLinks(doc.path) };
    });
  }

  /**
   * Tasks: create { texto, prazo?, nota?, secao? } or update { id, feito }.
   */
  task(input, ctx = {}) {
    return this.enqueue(() => {
      if (input.id) {
        const t = this.index.task(String(input.id).replace(/^\^/, ''));
        if (!t) throw new KbError(`tarefa ${input.id} não encontrada`);
        const doc = this.index.byPath(t.path);
        const { entries, body, eol } = this.load(doc);
        const lines = body.split('\n');
        const i = lines.findIndex((l) => l.includes(`^${t.id}`));
        if (i < 0) throw new KbError(`tarefa ${t.id} não está mais em ${doc.slug}`);
        lines[i] = md.setTaskDone(lines[i], input.feito !== false, today());
        this.commitWrite(doc.path, fm.join(this.touch(entries, ctx), lines.join('\n'), eol), ctx);
        return { status: 'ok', id: t.id, feito: input.feito !== false };
      }
      const texto = String(input.texto || '').replace(/\s+/g, ' ').trim();
      if (!texto) throw new KbError('texto da tarefa vazio');
      if (input.prazo && !/^\d{4}-\d{2}-\d{2}$/.test(input.prazo)) throw new KbError('prazo deve ser AAAA-MM-DD');
      let doc;
      if (input.nota) doc = this.resolve(input.nota);
      else {
        const projeto = this.projectOf(ctx, input.projeto);
        doc = projeto ? this.ensureProject(projeto, ctx) : this.ensureInbox(ctx);
      }
      let id;
      do id = `t-${crypto.randomBytes(3).toString('hex')}`; while (this.index.taskIdTaken(id));
      const { entries, body, eol } = this.load(doc);
      let secao = input.secao || 'Tarefas';
      if (ctx.author === 'ia' && doc.dono === 'humano') secao = AI_SECTION;
      const next = md.appendToSection(body, secao, md.taskLine({ text: texto, due: input.prazo || null, id }));
      this.commitWrite(doc.path, fm.join(this.touch(entries, ctx), next, eol), ctx);
      return { status: 'criada', id, nota: doc.slug };
    });
  }

  // Checks/unchecks the task on body line `line` of a note (tasks written by hand have no id).
  toggleTaskAt(rel, line, done, ctx = { author: 'humano' }) {
    return this.enqueue(() => {
      const doc = this.index.byPath(rel);
      if (!doc) throw new KbError(`nota não encontrada: ${rel}`);
      const { entries, body, eol } = this.load(doc);
      const lines = body.split('\n');
      if (!md.TASK_RE.test(lines[line] || '')) throw new KbError('a tarefa mudou de lugar; recarregue a nota');
      lines[line] = md.setTaskDone(lines[line], !!done, today());
      this.commitWrite(doc.path, fm.join(entries, lines.join('\n'), eol), ctx);
      return { status: 'ok' };
    });
  }

  ensureInbox(ctx) {
    const hit = this.existing('tarefas.md');
    if (hit) return hit;
    const entries = fm.fromObject({ tipo: 'nota', resumo: 'Tarefas sem projeto', status: 'ativo', dono: 'ia', criado: stamp(), atualizado: stamp() }, COMMON_ORDER);
    this.commitWrite('tarefas.md', fm.join(entries, '# Tarefas\n'), ctx);
    return this.index.byPath('tarefas.md');
  }

  // ------------------------------------------------------------------ UI helpers (human edits)

  list() { return this.index.all().map(({ body, ...rest }) => rest); }

  readRaw(rel) {
    const doc = this.index.byPath(rel);
    if (!doc) throw new KbError(`nota não encontrada: ${rel}`);
    const text = fs.readFileSync(this.abs(rel), 'utf8');
    return { path: rel, text, doc, backlinks: this.index.backlinks(doc.slug).map((n) => ({ path: n.path, slug: n.slug, titulo: n.titulo, tipo: n.tipo })) };
  }

  /**
   * Saves the text typed in the app's editor. `base` is the text the editing started from: when the
   * note on disk is no longer that, nor already `text` (an agent or another program wrote to it, or deleted it), nothing
   * is written and the answer is { status: 'conflito' }. Without `base` it always writes.
   */
  saveRaw(rel, text, ctx = { author: 'humano' }, base = null) {
    return this.enqueue(() => {
      if (!/\.md$/i.test(rel)) throw new KbError('só arquivos .md');
      const abs = this.abs(rel);
      if (base != null) {
        let current = null;
        try { current = fs.readFileSync(abs, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (current !== base && current !== text) return { status: 'conflito', path: rel, apagada: current == null };
      }
      this.commitWrite(rel, String(text ?? ''), { ...ctx, author: ctx.author || 'humano' });
      return { status: 'ok', path: rel };
    });
  }

  // Today's (or a given day's) diary note, created from the template when missing.
  async diary(date = today()) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new KbError('data inválida');
    const hit = this.index.bySlug(date).find((n) => n.tipo === 'diario');
    if (hit) return hit.path;
    const byHand = this.existing(`${TYPES.diario.folder}/${date}.md`); // no frontmatter: still that day's page
    if (byHand) return byHand.path;
    const r = await this.note({ tipo: 'diario', titulo: date, data: date, nova: true }, { author: 'humano' });
    return r.caminho;
  }

  deleteNote(rel, ctx = { author: 'humano' }) {
    return this.enqueue(() => {
      const abs = this.abs(rel);
      fs.rmSync(abs, { force: true });
      this.written.delete(rel);
      this.index.remove(rel);
      this.git.queue(rel, { author: ctx.author || 'humano', label: 'nota removida' });
      this.emit('changed', { paths: [rel], author: ctx.author || 'humano' });
      return { status: 'ok' };
    });
  }

  history(limit) { return this.git.history(limit); }

  async revert(sha) {
    const r = await this.git.revert(sha);
    await this.enqueue(() => { this.scan(); });
    this.emit('changed', { paths: [], author: 'humano', all: true });
    return r;
  }
}

const KB_README = `# Base de Conhecimento

Esta pasta é mantida pelo Meu Workspace: você escreve (principalmente no diário) e as IAs
organizam. Tudo é Markdown comum: abre no Obsidian, no VS Code ou em qualquer editor.

## Pastas

| Pasta | Tipo | O que vai lá |
|---|---|---|
${Object.entries(TYPES).map(([k, t]) => `| \`${k === 'projeto' ? 'projetos/<projeto>/' : `${t.folder}/`}\` | ${k} | ${t.hint} |`).join('\n')}
| \`projetos/<projeto>/notas\`, \`.../decisoes\` | nota, decisao | conhecimento ligado a um projeto |
| \`anexos/\` | — | imagens e arquivos |

## Frontmatter

\`\`\`yaml
tipo: nota            # ${Object.keys(TYPES).join(' | ')}
resumo: uma linha     # usado na busca: diga do que a nota trata
status: ativo
projeto: "[[nome-do-projeto]]"
tags: [linux, build]
dono: ia              # ia = a IA mantém sozinha; humano = a IA só acrescenta em "## ${AI_SECTION}"
\`\`\`

## Regras

- Notas com \`dono: humano\` (ou sem frontmatter) são suas: a IA não reescreve, só acrescenta no fim.
- Decisões não são editadas quando mudam: cria-se uma nova e a antiga fica \`status: substituida\`.
- Membros de um time vêm das notas de pessoa (campo \`times\`), não de listas duplicadas.
- Tarefas: \`- [ ] texto 📅 AAAA-MM-DD ^t-id\`.
- Todo o histórico fica no git: cada mudança da IA é um commit \`kb(ia): …\` que pode ser desfeito.
- \`.kb/\` é o índice de busca (cache, pode ser apagado).
`;

module.exports = { KbService, KbError, AI_SECTION, today, stamp };
