// DOM renderers for the A2UI v1.0 basic catalog.
//
// Each renderer builds its element once and registers "updaters" in ctx.group. After any data
// change the surface re-runs every updater, which patches only what changed: the input being
// typed into is never rebuilt, so focus and caret survive. Template lists reconcile by index.
//
// ctx = { view, scope, group, ancestors, parentType, depth, compId } where `view` (index.js)
// provides: state, surfaceId, readOnly, ui (Map), nextId(), resolve(), checks(), write(),
// refresh(), dispatch(), report().
import { h } from '../lib/legacy/util.js';
import { renderMarkdown, enhance } from '../lib/legacy/markdown.js';
import {
  CATALOG, MSG, isPlainObject, isBinding, containsDynamic, resolvePath, makeScope, joinPointer,
  toBoolean, toNumber, stringifyValue, formatNumberValue, componentTypeProblem,
} from './model.js';

const MAX_DEPTH = 60;
const SVG_NS = 'http://www.w3.org/2000/svg';
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// Element that should carry aria-label/description when the root is just a wrapper.
const a11yTarget = new WeakMap();

// Stable key of a rendered component instance (template items differ by scope).
export function uiKey(comp, ctx) { return `${comp.id}@${ctx.scope ? ctx.scope.base : ''}`; }

// Only http(s) URLs, plus data:image when allowed (images and posters).
export function safeMediaUrl(v, allowDataImage) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^https?:\/\//i.test(s)) {
    try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { return null; }
  }
  if (allowDataImage && /^data:image\/[a-z0-9.+-]+[;,]/i.test(s)) return s;
  return null;
}

// ---------------------------------------------------------------------------
// Binding helpers

function valueKey(v) {
  if (v === undefined) return '\u0000undefined';
  try { return JSON.stringify(v); } catch { return String(v); }
}

// Resolves `value` now and again on every refresh, calling `apply` only when it changed.
function bind(ctx, value, apply) {
  const { view } = ctx;
  if (!containsDynamic(value)) { apply(view.resolve(value, ctx.scope, ctx.compId)); return; }
  let last;
  let first = true;
  const run = () => {
    const v = view.resolve(value, ctx.scope, ctx.compId);
    const key = valueKey(v);
    if (!first && key === last) return;
    first = false;
    last = key;
    apply(v);
  };
  run();
  ctx.group.push(run);
}

// Runs `fn` now and on every refresh (for state that depends on read-only mode or checks).
function always(ctx, fn) { fn(); ctx.group.push(fn); }

function childCtx(ctx, comp) {
  return { ...ctx, ancestors: new Set(ctx.ancestors).add(comp.id), depth: ctx.depth + 1, parentType: comp.component };
}

function sameValue(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') return Number.isNaN(a) && Number.isNaN(b);
  return stringifyValue(a) === stringifyValue(b);
}

// Marks a field as touched (its check messages become visible). True if it changed.
function touch(view, key) {
  if (view.ui.get(`${key}:touched`)) return false;
  view.ui.set(`${key}:touched`, true);
  return true;
}

// Check messages under an input. Field messages appear once touched; Button ones always.
function checkMessages(comp, ctx, key, target, alwaysShow) {
  const { view } = ctx;
  const checks = Array.isArray(comp['@checks']) && comp['@checks'].length ? comp['@checks'] : null;
  const box = h('div', { class: 'a2ui-checks', 'aria-live': 'polite' });
  box.id = view.nextId();
  let lastKey = '';
  const update = () => {
    const failing = checks ? view.checks(checks, ctx.scope, ctx.compId) : [];
    const shown = alwaysShow || view.ui.get(`${key}:touched`) ? failing : [];
    const k = shown.map((r) => `${r.severity}:${r.message}`).join('\n');
    if (k !== lastKey) {
      lastKey = k;
      box.replaceChildren(...shown.map((r) => h('div', { class: `a2ui-check a2ui-check-${r.severity || 'error'}` }, r.message)));
    }
    if (target) {
      if (shown.some((r) => (r.severity || 'error') === 'error')) {
        target.setAttribute('aria-invalid', 'true');
        target.setAttribute('aria-describedby', box.id);
      } else {
        target.removeAttribute('aria-invalid');
        target.removeAttribute('aria-describedby');
      }
    }
    return failing;
  };
  const required = !!checks && /"@call":"required"/.test(JSON.stringify(checks));
  return { box, update, checks, required };
}

function labelText(el, v, required) {
  el.textContent = stringifyValue(v);
  if (required && el.textContent) el.append(h('span', { class: 'a2ui-required', 'aria-hidden': 'true' }, ' *'));
}

function placeholder(id) {
  return h('span', { class: 'a2ui-missing', title: `Componente "${id}" ainda não recebido` }, '⋯');
}

function problemBox(text, id) {
  const el = h('div', { class: 'a2ui-unknown', role: 'note' }, text);
  if (id) el.dataset.a2uiId = id;
  return el;
}

// ---------------------------------------------------------------------------
// Tree

// Renders component `id` (looked up in the surface state) for the given context.
export function renderNode(id, ctx) {
  const { view } = ctx;
  if (typeof id !== 'string' || !id) return placeholder('?');
  const comp = view.state.components.get(id);
  if (!comp) return placeholder(id);
  if (ctx.ancestors.has(id) || ctx.depth > MAX_DEPTH) {
    const message = MSG.circular(id);
    view.report({ code: 'VALIDATION_FAILED', path: `/components/${id}`, message, componentId: id });
    return problemBox(message, id);
  }
  const problem = componentTypeProblem(comp);
  if (problem) {
    view.report({ code: 'VALIDATION_FAILED', path: `/components/${id}/component`, message: problem, componentId: id });
    const type = typeof comp.component === 'string' ? comp.component : '(sem tipo)';
    return problemBox(`Componente desconhecido: ${type} (id "${id}")`, id);
  }
  const self = { ...ctx, compId: id };
  try {
    const el = RENDERERS[comp.component](comp, self);
    applyCommon(el, comp, self);
    return el;
  } catch (e) {
    view.report({ code: 'RENDER_ERROR', path: `/components/${id}`, message: `Falha ao renderizar ${comp.component} "${id}": ${e.message}`, componentId: id });
    return problemBox(`Erro ao renderizar ${comp.component} "${id}"`, id);
  }
}

function applyCommon(el, comp, ctx) {
  if (!el || el.nodeType !== 1) return;
  el.dataset.a2uiId = comp.id;
  // weight = flex-grow, only meaningful for direct children of Row/Column.
  if (typeof comp.weight === 'number' && Number.isFinite(comp.weight) && (ctx.parentType === 'Row' || ctx.parentType === 'Column')) {
    el.style.flex = `${Math.max(0, comp.weight)} 1 0%`;
    el.style.minWidth = '0';
  }
  const a = comp['@accessibility'];
  if (!isPlainObject(a)) return;
  const target = a11yTarget.get(el) || el;
  if (a.label !== undefined) {
    bind(ctx, a.label, (v) => {
      const s = stringifyValue(v);
      if (!s) { target.removeAttribute('aria-label'); return; }
      target.setAttribute('aria-label', s);
      if (target.classList.contains('a2ui-icon')) { target.removeAttribute('aria-hidden'); target.setAttribute('role', 'img'); }
    });
  }
  if (a.description !== undefined) {
    bind(ctx, a.description, (v) => { const s = stringifyValue(v); if (s) target.setAttribute('aria-description', s); else target.removeAttribute('aria-description'); });
  }
  if (a.live === 'polite' || a.live === 'assertive') el.setAttribute('aria-live', a.live);
  if (a.hidden !== undefined) bind(ctx, a.hidden, (v) => { if (toBoolean(v)) el.setAttribute('aria-hidden', 'true'); else el.removeAttribute('aria-hidden'); });
}

// Static id list, or a template {componentId, path} repeated over an array/object.
function renderChildren(children, comp, ctx, el, itemRole) {
  const cctx = childCtx(ctx, comp);
  const mount = (node) => {
    if (itemRole && node.nodeType === 1 && !node.getAttribute('role')) node.setAttribute('role', itemRole);
    el.append(node);
  };
  if (Array.isArray(children)) { for (const id of children) mount(renderNode(id, cctx)); return; }
  if (isPlainObject(children) && typeof children.componentId === 'string') { renderTemplate(children, cctx, el, itemRole); return; }
  if (typeof children === 'string') mount(renderNode(children, cctx));
}

// Template items are keyed by position: on refresh existing items just re-run their own
// updaters (their scope base, e.g. /items/2, stays valid), extra items are added/removed.
function renderTemplate(tpl, ctx, el, itemRole) {
  const { view } = ctx;
  let items = [];
  const sync = (initial) => {
    const abs = resolvePath(typeof tpl.path === 'string' ? tpl.path : '', ctx.scope);
    const data = view.state.getData(abs);
    const keys = Array.isArray(data) ? data.map((_, i) => String(i)) : isPlainObject(data) ? Object.keys(data) : [];
    const next = [];
    keys.forEach((key, i) => {
      const base = joinPointer(abs, key);
      const prev = items[i];
      if (prev && prev.base === base) {
        if (!initial) for (const fn of prev.group) fn();
        next.push(prev);
        return;
      }
      const group = [];
      const node = renderNode(tpl.componentId, { ...ctx, scope: makeScope(ctx.scope, base, i), group });
      if (itemRole && node.nodeType === 1 && !node.getAttribute('role')) node.setAttribute('role', itemRole);
      if (prev) prev.node.replaceWith(node); else el.append(node);
      next.push({ base, node, group });
    });
    for (let i = keys.length; i < items.length; i++) items[i].node.remove();
    items = next;
  };
  sync(true);
  ctx.group.push(() => sync(false));
}

// ---------------------------------------------------------------------------
// Display components

function Text(comp, ctx) {
  const variant = typeof comp.variant === 'string' && /^(caption|body|h[1-6])$/.test(comp.variant) ? comp.variant : 'body';
  const el = h('div', { class: `a2ui-text md a2ui-text-${variant}` });
  bind(ctx, comp.text, (v) => {
    el.innerHTML = renderMarkdown(stringifyValue(v)); // sanitized (DOMPurify) by renderMarkdown
    // Text is "simple Markdown without images": show the alt text instead.
    for (const img of el.querySelectorAll('img')) img.replaceWith(document.createTextNode(img.getAttribute('alt') || ''));
    enhance(el);
  });
  return el;
}

function setMediaSrc(el, note, v, allowDataImage, blockedText) {
  const url = safeMediaUrl(v, allowDataImage);
  if (url) {
    el.hidden = false;
    note.hidden = true;
    if (el.getAttribute('src') !== url) el.setAttribute('src', url);
    return;
  }
  el.removeAttribute('src');
  el.hidden = true;
  const raw = stringifyValue(v).trim();
  note.textContent = raw ? `${blockedText}: só URLs http(s)${allowDataImage ? ' ou data:image' : ''} são permitidas.` : '';
  note.hidden = !raw; // empty URL (data not arrived yet): show nothing
}

const IMAGE_VARIANTS = new Set(['icon', 'avatar', 'smallFeature', 'mediumFeature', 'largeFeature', 'header']);
const FIT = { contain: 'contain', cover: 'cover', fill: 'fill', none: 'none', scaleDown: 'scale-down' };

function Image(comp, ctx) {
  const variant = IMAGE_VARIANTS.has(comp.variant) ? comp.variant : 'mediumFeature';
  const img = h('img', { class: 'a2ui-img', alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', draggable: 'false' });
  if (hasOwn(FIT, comp.fit)) img.style.objectFit = FIT[comp.fit];
  const note = h('span', { class: 'a2ui-media-note', hidden: true });
  img.addEventListener('error', () => { if (!img.getAttribute('src')) return; img.hidden = true; note.textContent = 'Não foi possível carregar a imagem.'; note.hidden = false; });
  bind(ctx, comp.url, (v) => setMediaSrc(img, note, v, true, 'Imagem bloqueada'));
  bind(ctx, comp.description, (v) => { const s = stringifyValue(v); img.alt = s; if (s) img.title = s; else img.removeAttribute('title'); });
  const box = h('div', { class: `a2ui-image a2ui-image-${variant}` }, img, note);
  a11yTarget.set(box, img);
  return box;
}

const ICON_GLYPHS = {
  accountCircle: '👤', add: '+', arrowBack: '←', arrowForward: '→', attachFile: '📎', calendarToday: '📅',
  call: '📞', camera: '📷', check: '✓', close: '✕', delete: '🗑', download: '⤓', edit: '✎', event: '📆',
  error: '⛔', fastForward: '⏩', favorite: '♥', favoriteOff: '♡', folder: '📁', help: '❔', home: '⌂',
  info: 'ℹ', locationOn: '📍', lock: '🔒', lockOpen: '🔓', mail: '✉', menu: '☰', moreVert: '⋮',
  moreHoriz: '⋯', notificationsOff: '🔕', notifications: '🔔', pause: '⏸', payment: '💳', person: '👤',
  phone: '📱', photo: '🖼', play: '▶', print: '🖨', refresh: '⟳', rewind: '⏪', search: '🔍', send: '➤',
  settings: '⚙', share: '⤴', shoppingCart: '🛒', skipNext: '⏭', skipPrevious: '⏮', star: '★',
  starHalf: '⯪', starOff: '☆', stop: '⏹', upload: '⤒', visibility: '👁', visibilityOff: '🚫',
  volumeDown: '🔉', volumeMute: '🔈', volumeOff: '🔇', volumeUp: '🔊', warning: '⚠',
  // Common extras agents use (Material names).
  link: '🔗', code: '⌨', description: '📄', file: '📄', copy: '⧉', schedule: '🕒', clock: '🕒',
  thumbUp: '👍', thumbDown: '👎', cloud: '☁', bug: '🐞', terminal: '⌨', bolt: '⚡', lightbulb: '💡',
  remove: '−', expandMore: '▾', expandLess: '▴', chevronRight: '›', chevronLeft: '‹', done: '✓', cancel: '✕',
};
const normIcon = (n) => String(n).toLowerCase().replace(/[^a-z0-9]/g, '');
const ICON_LOOKUP = new Map(Object.entries(ICON_GLYPHS).map(([k, g]) => [normIcon(k), g]));

function Icon(comp, ctx) {
  const el = h('span', { class: 'a2ui-icon', 'aria-hidden': 'true' });
  const name = comp.name;
  if (isPlainObject(name) && hasOwn(name, 'svgPath')) {
    bind(ctx, name.svgPath, (d) => {
      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'currentColor');
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', stringifyValue(d));
      svg.append(path);
      el.replaceChildren(svg);
    });
  } else {
    bind(ctx, name, (v) => {
      const s = stringifyValue(v);
      const glyph = ICON_LOOKUP.get(normIcon(s));
      el.textContent = glyph || s; // unknown names are shown as text
      el.classList.toggle('a2ui-icon-name', !glyph);
      el.title = s;
    });
  }
  return el;
}

function Video(comp, ctx) {
  const video = h('video', { class: 'a2ui-video', controls: true, preload: 'metadata', playsinline: true });
  const note = h('span', { class: 'a2ui-media-note', hidden: true });
  bind(ctx, comp.url, (v) => setMediaSrc(video, note, v, false, 'Vídeo bloqueado'));
  bind(ctx, comp.posterUrl, (v) => { const u = safeMediaUrl(v, true); if (u) video.poster = u; else video.removeAttribute('poster'); });
  const box = h('div', { class: 'a2ui-video-box' }, video, note);
  a11yTarget.set(box, video);
  return box;
}

function AudioPlayer(comp, ctx) {
  const audio = h('audio', { class: 'a2ui-audio', controls: true, preload: 'metadata' });
  const caption = h('figcaption', { class: 'a2ui-audio-caption' });
  const note = h('span', { class: 'a2ui-media-note', hidden: true });
  bind(ctx, comp.description, (v) => { const s = stringifyValue(v); caption.textContent = s; caption.hidden = !s; });
  bind(ctx, comp.url, (v) => setMediaSrc(audio, note, v, false, 'Áudio bloqueado'));
  const fig = h('figure', { class: 'a2ui-audio-box' }, caption, audio, note);
  a11yTarget.set(fig, audio);
  return fig;
}

// ---------------------------------------------------------------------------
// Layout components

const JUSTIFY = { start: 'flex-start', center: 'center', end: 'flex-end', spaceBetween: 'space-between', spaceAround: 'space-around', spaceEvenly: 'space-evenly', stretch: 'stretch' };
const ALIGN = { start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch' };

function applyFlex(el, comp) {
  if (hasOwn(JUSTIFY, comp.justify)) {
    el.style.justifyContent = JUSTIFY[comp.justify];
    if (comp.justify === 'stretch') el.classList.add('a2ui-justify-stretch'); // children share the main axis
  }
  if (hasOwn(ALIGN, comp.align)) { el.style.alignItems = ALIGN[comp.align]; el.dataset.align = comp.align; }
}

function Row(comp, ctx) {
  const el = h('div', { class: 'a2ui-row' });
  applyFlex(el, comp);
  renderChildren(comp.children, comp, ctx, el);
  return el;
}

function Column(comp, ctx) {
  const el = h('div', { class: 'a2ui-column' });
  applyFlex(el, comp);
  renderChildren(comp.children, comp, ctx, el);
  return el;
}

function List(comp, ctx) {
  const dir = comp.direction === 'horizontal' ? 'horizontal' : 'vertical';
  const el = h('div', { class: `a2ui-list a2ui-list-${dir}`, role: 'list' });
  if (hasOwn(ALIGN, comp.align)) { el.style.alignItems = ALIGN[comp.align]; el.dataset.align = comp.align; }
  renderChildren(comp.children, comp, ctx, el, 'listitem');
  return el;
}

function Card(comp, ctx) {
  return h('div', { class: 'a2ui-card' }, renderNode(comp.child, childCtx(ctx, comp)));
}

function Tabs(comp, ctx) {
  const { view } = ctx;
  const cctx = childCtx(ctx, comp);
  const key = `${uiKey(comp, ctx)}:tab`;
  const tabs = Array.isArray(comp.tabs) ? comp.tabs : [];
  const bar = h('div', { class: 'a2ui-tabbar', role: 'tablist' });
  const panels = h('div', { class: 'a2ui-tabpanels' });
  const buttons = [];
  const panes = [];
  const select = (i) => {
    view.ui.set(key, i);
    buttons.forEach((b, j) => { b.classList.toggle('is-active', j === i); b.setAttribute('aria-selected', String(j === i)); b.tabIndex = j === i ? 0 : -1; });
    panes.forEach((p, j) => { p.hidden = j !== i; });
  };
  tabs.forEach((t, i) => {
    const tab = isPlainObject(t) ? t : {};
    const b = h('button', { type: 'button', class: 'a2ui-tab', role: 'tab', 'data-a2ui-nav': true, onclick: () => select(i) });
    b.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
      select(j);
      buttons[j].focus();
    });
    bind(cctx, tab.title, (v) => { b.textContent = stringifyValue(v) || `Aba ${i + 1}`; });
    buttons.push(b);
    panes.push(h('div', { class: 'a2ui-tabpanel', role: 'tabpanel' }, renderNode(tab.child, cctx)));
  });
  bar.append(...buttons);
  panels.append(...panes);
  const saved = Number(view.ui.get(key));
  select(Number.isInteger(saved) && saved >= 0 && saved < tabs.length ? saved : 0);
  return h('div', { class: 'a2ui-tabs' }, bar, panels);
}

// The trigger opens the dialog (a trigger Button's own action is not dispatched).
function Modal(comp, ctx) {
  const { view } = ctx;
  const cctx = childCtx(ctx, comp);
  const key = `${uiKey(comp, ctx)}:modal`;
  const triggerNode = renderNode(comp.trigger, cctx);
  const trigger = h('span', { class: 'a2ui-modal-trigger' }, triggerNode);
  const closeBtn = h('button', { type: 'button', class: 'a2ui-modal-close', 'aria-label': 'Fechar', title: 'Fechar', 'data-a2ui-nav': true }, '✕');
  const dialog = h('dialog', { class: 'a2ui-modal' }, closeBtn, h('div', { class: 'a2ui-modal-body' }, renderNode(comp.content, cctx)));
  const open = () => {
    if (dialog.open || !dialog.isConnected) return;
    try { dialog.showModal(); } catch { dialog.setAttribute('open', ''); }
    view.ui.set(key, true);
  };
  closeBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => view.ui.set(key, false));
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); }); // backdrop
  trigger.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); open(); }, true);
  const isButton = triggerNode.nodeType === 1 && (triggerNode.matches('button') || triggerNode.querySelector('button'));
  if (!isButton) {
    trigger.tabIndex = 0;
    trigger.setAttribute('role', 'button');
    trigger.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  }
  if (view.ui.get(key)) queueMicrotask(open); // reopen after a rebuild
  return h('div', { class: 'a2ui-modal-wrap' }, trigger, dialog);
}

function Divider(comp) {
  const axis = comp.axis === 'vertical' ? 'vertical' : 'horizontal';
  return h('div', { class: `a2ui-divider a2ui-divider-${axis}`, role: 'separator', 'aria-orientation': axis });
}

// ---------------------------------------------------------------------------
// Interactive components

function Button(comp, ctx) {
  const { view } = ctx;
  const variant = comp.variant === 'primary' || comp.variant === 'borderless' ? comp.variant : 'default';
  const meta = isPlainObject(comp['@metadata']) ? comp['@metadata'] : {};
  const tone = meta.tone ?? (isPlainObject(meta.extensions) ? meta.extensions.tone : undefined);
  const btn = h('button', { type: 'button', class: `a2ui-btn a2ui-btn-${variant}${tone === 'danger' ? ' a2ui-btn-danger' : ''}` });
  btn.dataset.a2uiKey = uiKey(comp, ctx);
  btn.append(renderNode(comp.child, childCtx(ctx, comp)));
  const msgs = checkMessages(comp, ctx, uiKey(comp, ctx), null, true);
  const blocking = (failing) => failing.some((r) => (r.severity || 'error') === 'error');
  always(ctx, () => {
    const failing = msgs.update();
    btn.disabled = view.readOnly || blocking(failing);
  });
  btn.addEventListener('click', () => {
    if (view.readOnly) return;
    if (msgs.checks && blocking(view.checks(msgs.checks, ctx.scope, comp.id))) return;
    view.dispatch(comp, ctx.scope);
  });
  if (!msgs.checks) return btn;
  msgs.box.classList.add('a2ui-btn-checks');
  const wrap = h('div', { class: 'a2ui-btn-wrap' }, btn, msgs.box);
  a11yTarget.set(wrap, btn);
  return wrap;
}

// pt-BR friendly: "1,5", "1.234,5" and "1.5" become numbers; partial input stays a string.
function parseNumberInput(s) {
  const t = s.trim();
  if (t === '') return '';
  const norm = t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t;
  return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(norm) && Number.isFinite(Number(norm)) ? Number(norm) : t;
}

const TEXT_VARIANTS = new Set(['shortText', 'longText', 'number', 'obscured']);

function TextField(comp, ctx) {
  const { view } = ctx;
  const key = uiKey(comp, ctx);
  const variant = TEXT_VARIANTS.has(comp.variant) ? comp.variant : 'shortText';
  const id = view.nextId();
  const input = variant === 'longText'
    ? h('textarea', { id, class: 'a2ui-input a2ui-textarea', rows: '3' })
    : h('input', {
      id, class: 'a2ui-input', type: variant === 'obscured' ? 'password' : 'text', autocomplete: 'off',
      inputmode: variant === 'number' ? 'decimal' : null, spellcheck: variant === 'obscured' || variant === 'number' ? 'false' : null,
    });
  input.dataset.a2uiKey = key;
  const label = h('label', { class: 'a2ui-label', for: id });
  const msgs = checkMessages(comp, ctx, key, input, false);
  bind(ctx, comp.label, (v) => labelText(label, v, msgs.required));
  if (comp.placeholder !== undefined) bind(ctx, comp.placeholder, (v) => { input.placeholder = stringifyValue(v); });
  const parse = variant === 'number' ? parseNumberInput : (s) => s;
  const bound = isBinding(comp.value);
  const computed = !bound && containsDynamic(comp.value);
  if (computed) input.readOnly = true;
  let initialized = false;
  always(ctx, () => {
    if (bound || computed || !initialized) {
      const v = view.resolve(comp.value, ctx.scope, ctx.compId);
      const model = v === undefined || v === null ? '' : v;
      // Leave the text alone when it already means the model value ("1,5" vs 1.5),
      // so typing is never disturbed; external updates still replace it.
      if (!sameValue(parse(input.value), model)) input.value = stringifyValue(model);
      initialized = true;
    }
    input.disabled = view.readOnly;
    msgs.update();
  });
  input.addEventListener('input', () => {
    if (bound) view.write(comp.value, parse(input.value), ctx.scope);
    else view.refresh();
  });
  input.addEventListener('blur', () => { if (touch(view, key)) view.refresh(); });
  const el = h('div', { class: `a2ui-field a2ui-textfield a2ui-textfield-${variant}` }, label, input, msgs.box);
  a11yTarget.set(el, input);
  return el;
}

function CheckBox(comp, ctx) {
  const { view } = ctx;
  const key = uiKey(comp, ctx);
  const input = h('input', { type: 'checkbox', class: 'a2ui-checkbox-input' });
  input.dataset.a2uiKey = key;
  const text = h('span', { class: 'a2ui-checkbox-text' });
  const msgs = checkMessages(comp, ctx, key, input, false);
  bind(ctx, comp.label, (v) => labelText(text, v, msgs.required));
  const synced = containsDynamic(comp.value);
  let initialized = false;
  always(ctx, () => {
    if (synced || !initialized) { input.checked = toBoolean(view.resolve(comp.value, ctx.scope, ctx.compId)); initialized = true; }
    input.disabled = view.readOnly;
    msgs.update();
  });
  input.addEventListener('change', () => {
    touch(view, key);
    if (isBinding(comp.value)) view.write(comp.value, input.checked, ctx.scope);
    else view.refresh();
  });
  const el = h('div', { class: 'a2ui-field a2ui-checkbox-field' }, h('label', { class: 'a2ui-checkbox' }, input, text), msgs.box);
  a11yTarget.set(el, input);
  return el;
}

const toStringArray = (v) => (Array.isArray(v) ? v.map(stringifyValue) : v === undefined || v === null || v === '' ? [] : [stringifyValue(v)]);
const searchText = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function ChoicePicker(comp, ctx) {
  const { view } = ctx;
  const key = uiKey(comp, ctx);
  const multi = comp.variant === 'multipleSelection';
  const chips = comp.displayStyle === 'chips';
  const max = multi && Number.isInteger(comp.maxAllowedSelections) && comp.maxAllowedSelections > 0 ? comp.maxAllowedSelections : Infinity;
  const name = view.nextId();
  const root = h('div', { class: `a2ui-field a2ui-choice${chips ? ' a2ui-choice-chips' : ''}`, role: multi ? 'group' : 'radiogroup' });
  const msgs = checkMessages(comp, ctx, key, root, false);
  if (comp.label !== undefined) {
    const legend = h('div', { class: 'a2ui-label', id: `${name}-label` });
    root.setAttribute('aria-labelledby', legend.id);
    bind(ctx, comp.label, (v) => labelText(legend, v, msgs.required));
    root.append(legend);
  }
  let filter = null;
  const empty = h('div', { class: 'a2ui-choice-empty', hidden: true }, 'Nenhuma opção encontrada.');
  if (comp.filterable) {
    filter = h('input', { type: 'search', class: 'a2ui-input a2ui-filter', placeholder: 'Filtrar…', 'aria-label': 'Filtrar opções', autocomplete: 'off' });
    filter.dataset.a2uiKey = `${key}:filter`;
    filter.value = view.ui.get(`${key}:filter`) || '';
    root.append(filter);
  }
  const list = h('div', { class: 'a2ui-options' });
  root.append(list, empty, msgs.box);

  let rows = [];
  const current = () => toStringArray(view.resolve(comp.value, ctx.scope, ctx.compId));
  const applyFilter = () => {
    const q = filter ? searchText(filter.value.trim()) : '';
    let shown = 0;
    for (const r of rows) { const ok = !q || r.search.includes(q); r.label.hidden = !ok; if (ok) shown++; }
    empty.hidden = !q || shown > 0;
  };
  const sync = () => {
    const sel = new Set(current());
    for (const r of rows) {
      r.input.checked = sel.has(r.value);
      r.label.classList.toggle('is-selected', r.input.checked);
      r.input.disabled = view.readOnly;
    }
    if (filter) filter.disabled = view.readOnly;
    msgs.update();
  };
  const choose = (value, checked) => {
    touch(view, key);
    let next;
    if (!multi) next = [value];
    else {
      const sel = new Set(current());
      if (checked) { if (sel.size >= max) { view.refresh(); return; } sel.add(value); } else sel.delete(value);
      const order = rows.map((r) => r.value);
      // Keep option order; values not among the options stay at the end.
      next = [...order.filter((v) => sel.has(v)), ...[...sel].filter((v) => !order.includes(v))];
    }
    if (isBinding(comp.value)) view.write(comp.value, next, ctx.scope);
    else view.refresh();
  };
  // Options are normally static; rebuild the rows only when their resolved value changes.
  bind(ctx, comp.options, (opts) => {
    rows = [];
    list.replaceChildren();
    (Array.isArray(opts) ? opts : []).forEach((opt, i) => {
      const o = isPlainObject(opt) ? opt : { label: opt, value: opt };
      const value = stringifyValue(o.value ?? o.label ?? i);
      const labelStr = stringifyValue(o.label ?? o.value);
      const input = h('input', { type: multi ? 'checkbox' : 'radio', name, value, class: chips ? 'a2ui-sr-only' : 'a2ui-option-input' });
      input.dataset.a2uiKey = `${key}#${value}`;
      input.addEventListener('change', () => choose(value, input.checked));
      const label = h('label', { class: chips ? 'a2ui-chip' : 'a2ui-option' }, input, h('span', {}, labelStr));
      rows.push({ value, input, label, search: searchText(labelStr) });
      list.append(label);
    });
    applyFilter();
    sync();
  });
  if (filter) filter.addEventListener('input', () => { view.ui.set(`${key}:filter`, filter.value); applyFilter(); });
  ctx.group.push(sync);
  return root;
}

function Slider(comp, ctx) {
  const { view } = ctx;
  const key = uiKey(comp, ctx);
  const id = view.nextId();
  const input = h('input', { id, type: 'range', class: 'a2ui-slider' });
  input.dataset.a2uiKey = key;
  const label = h('label', { class: 'a2ui-label', for: id });
  const out = h('output', { class: 'a2ui-slider-value', for: id });
  const msgs = checkMessages(comp, ctx, key, input, false);
  if (comp.label !== undefined) bind(ctx, comp.label, (v) => labelText(label, v, msgs.required));
  const num = (v, dflt) => { const n = toNumber(view.resolve(v, ctx.scope, ctx.compId)); return Number.isFinite(n) ? n : dflt; };
  always(ctx, () => {
    const min = num(comp.min, 0);
    const max = Math.max(min, num(comp.max, 100));
    const steps = num(comp.steps, 0);
    // `steps` = number of divisions; without it use 1 for wide integer ranges, else 1/100.
    const step = steps >= 1 ? (max - min) / Math.round(steps) : (Number.isInteger(min) && Number.isInteger(max) && max - min >= 10 ? 1 : (max - min) / 100 || 1);
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    const v = num(comp.value, min);
    if (input.valueAsNumber !== v) input.value = String(v);
    out.textContent = formatNumberValue(input.valueAsNumber);
    input.disabled = view.readOnly;
    msgs.update();
  });
  input.addEventListener('input', () => {
    const n = Math.round(input.valueAsNumber * 1e10) / 1e10;
    out.textContent = formatNumberValue(n);
    if (isBinding(comp.value)) view.write(comp.value, n, ctx.scope);
  });
  input.addEventListener('change', () => { if (touch(view, key)) view.refresh(); });
  const el = h('div', { class: 'a2ui-field a2ui-slider-field' }, h('div', { class: 'a2ui-slider-head' }, label, out), input, msgs.box);
  a11yTarget.set(el, input);
  return el;
}

const p2 = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const localTime = (d) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
function localOffset(d) {
  const off = -d.getTimezoneOffset();
  return `${off >= 0 ? '+' : '-'}${p2(Math.floor(Math.abs(off) / 60))}:${p2(Math.abs(off) % 60)}`;
}

// Model (ISO 8601) → value of <input type=date|time|datetime-local>.
function toInputValue(v, mode) {
  const s = stringifyValue(v).trim();
  if (!s) return '';
  if (mode === 'date' && /^\d{4}-\d{2}-\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s.slice(10))) return s.slice(0, 10);
  if (mode === 'time' && /^\d{2}:\d{2}/.test(s)) return s.slice(0, 5);
  if (mode === 'datetime-local' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s)) return s.slice(0, 16);
  const t = Date.parse(s);
  if (Number.isNaN(t)) return '';
  const d = new Date(t);
  return mode === 'date' ? localDate(d) : mode === 'time' ? localTime(d) : `${localDate(d)}T${localTime(d)}`;
}

// Input value → model: "YYYY-MM-DD", "HH:MM", or local date-time with offset.
function fromInputValue(s, mode) {
  if (!s) return '';
  if (mode !== 'datetime-local') return s;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : `${s.length === 16 ? `${s}:00` : s}${localOffset(d)}`;
}

function DateTimeInput(comp, ctx) {
  const { view } = ctx;
  const key = uiKey(comp, ctx);
  const enableDate = toBoolean(view.resolve(comp.enableDate, ctx.scope, ctx.compId));
  const enableTime = toBoolean(view.resolve(comp.enableTime, ctx.scope, ctx.compId));
  // Neither flag set: default to a date picker.
  const mode = enableDate && enableTime ? 'datetime-local' : enableTime ? 'time' : 'date';
  const id = view.nextId();
  const input = h('input', { id, type: mode, class: 'a2ui-input a2ui-datetime' });
  input.dataset.a2uiKey = key;
  const label = h('label', { class: 'a2ui-label', for: id });
  const msgs = checkMessages(comp, ctx, key, input, false);
  if (comp.label !== undefined) bind(ctx, comp.label, (v) => labelText(label, v, msgs.required));
  if (comp.min !== undefined) bind(ctx, comp.min, (v) => { const s = toInputValue(v, mode); if (s) input.min = s; else input.removeAttribute('min'); });
  if (comp.max !== undefined) bind(ctx, comp.max, (v) => { const s = toInputValue(v, mode); if (s) input.max = s; else input.removeAttribute('max'); });
  const synced = containsDynamic(comp.value);
  let initialized = false;
  always(ctx, () => {
    if (synced || !initialized) {
      const s = toInputValue(view.resolve(comp.value, ctx.scope, ctx.compId), mode);
      if (input.value !== s) input.value = s;
      initialized = true;
    }
    input.disabled = view.readOnly;
    msgs.update();
  });
  input.addEventListener('input', () => {
    if (isBinding(comp.value)) view.write(comp.value, fromInputValue(input.value, mode), ctx.scope);
  });
  input.addEventListener('change', () => { if (touch(view, key)) view.refresh(); });
  input.addEventListener('blur', () => { if (touch(view, key)) view.refresh(); });
  const el = h('div', { class: 'a2ui-field a2ui-datetime-field' }, label, input, msgs.box);
  a11yTarget.set(el, input);
  return el;
}

export const RENDERERS = Object.freeze({
  Text, Image, Icon, Video, AudioPlayer, Row, Column, List, Card, Tabs, Modal, Divider,
  Button, TextField, CheckBox, ChoicePicker, Slider, DateTimeInput,
});

// Every basic-catalog component has a renderer (guards against catalog/renderer drift).
for (const type of Object.keys(CATALOG)) if (!hasOwn(RENDERERS, type)) throw new Error(`A2UI: sem renderizador para ${type}`);
