// A2UI v1.0 surface host: owns the surfaces shown in one container, applies agent messages
// (any of v1.0 / v0.9 / v0.8, see model.js), renders them with components.js and reports
// user actions and problems to the app.
//
//   const host = createSurfaceHost(el, { onAction, onError });
//   host.process(messagesOrJsonl);   // never throws; problems go to onError
//   host.setReadOnly(true);          // after the user answered
import { h } from '../lib/legacy/util.js';
import {
  normalizeMessages, validateMessages, SurfaceStore, evaluateCheckResults, stringifyValue,
  isPlainObject, deepClone,
} from './model.js';
import { renderNode } from './components.js';

let hostSeq = 0;

// Errors are de-duplicated per surface on (code, component, message).
const errKey = (e) => `${e.code}|${e.componentId || ''}|${e.message}`;

function disableAll(el) {
  for (const x of el.querySelectorAll('input, textarea, select, button')) if (!x.hasAttribute('data-a2ui-nav')) x.disabled = true;
}

// Remember which input had focus (and its caret) so a full rebuild can put it back.
function captureFocus(root) {
  const a = typeof document !== 'undefined' ? document.activeElement : null;
  if (!a || !root.contains(a) || !a.dataset || !a.dataset.a2uiKey) return null;
  const f = { key: a.dataset.a2uiKey, start: null, end: null, dir: null, scrollTop: a.scrollTop };
  try { f.start = a.selectionStart; f.end = a.selectionEnd; f.dir = a.selectionDirection; } catch { /* not a text input */ }
  return f;
}
function restoreFocus(root, f) {
  if (!f) return;
  const el = root.querySelector(`[data-a2ui-key="${CSS.escape(f.key)}"]`);
  if (!el || el.disabled) return;
  el.focus({ preventScroll: true });
  try { if (f.start !== null && f.start !== undefined) el.setSelectionRange(f.start, f.end, f.dir || 'none'); } catch { /* ignore */ }
  el.scrollTop = f.scrollTop || 0;
}

class SurfaceView {
  constructor(host, state) {
    this.host = host;
    this.state = state;
    this.surfaceId = state.surfaceId;
    this.el = h('section', { class: 'a2ui-surface' });
    this.el.dataset.surfaceId = state.surfaceId;
    this.group = []; // updaters of the current render
    this.ui = new Map(); // UI-only state that survives rebuilds (tab, modal, touched, filter)
    this.refreshing = false;
    this.again = false;
  }

  get readOnly() { return this.host.readOnly; }
  nextId() { return this.host.uid(); }

  report(err) {
    const full = { surfaceId: this.surfaceId, path: '', ...err };
    const seen = this.host.seenFor(this.surfaceId);
    const k = errKey(full);
    if (seen.has(k)) return;
    seen.add(k);
    this.host.emit(full);
  }

  reporter(compId) {
    return (e) => this.report({
      code: e.code || 'EXPRESSION_ERROR', path: compId ? `/components/${compId}` : '', message: e.message, ...(compId ? { componentId: compId } : {}),
    });
  }

  resolve(value, scope, compId) { return this.state.resolve(value, scope, this.reporter(compId)); }

  // Failing check results: [{ message, severity, code? }].
  checks(checks, scope, compId) {
    return evaluateCheckResults(checks, this.state.context(scope, this.reporter(compId))).filter((r) => !r.valid);
  }

  // Two-way binding write from an input, then patch dependents.
  write(binding, value, scope) {
    try { this.state.setData(binding['@path'], value, scope); } catch (e) {
      this.report({ code: 'VALIDATION_FAILED', message: `Não foi possível gravar em "${binding['@path']}": ${e.message}` });
    }
    this.refresh();
  }

  rebuild() {
    const focus = captureFocus(this.el);
    const group = [];
    let node = null;
    if (this.state.hasRoot) {
      node = renderNode('root', { view: this, scope: null, group, ancestors: new Set(), parentType: 'Surface', depth: 0, compId: null });
    }
    this.group = group;
    this.el.replaceChildren(...(node ? [node] : []));
    if (this.readOnly) disableAll(this.el);
    restoreFocus(this.el, focus);
  }

  refresh() {
    if (this.refreshing) { this.again = true; return; }
    this.refreshing = true;
    try {
      let rounds = 0;
      do {
        this.again = false;
        for (const fn of this.group.slice()) {
          try { fn(); } catch (e) { this.report({ code: 'RENDER_ERROR', message: `Falha ao atualizar a interface: ${e.message}` }); }
        }
      } while (this.again && ++rounds < 3);
    } finally { this.refreshing = false; }
    if (this.readOnly) disableAll(this.el);
  }

  // Button click: agent event → onAction; local functionCall → run it here.
  dispatch(comp, scope) {
    if (this.readOnly) return;
    const action = comp.action;
    const report = this.reporter(comp.id);
    if (isPlainObject(action) && isPlainObject(action.event)) {
      const ev = action.event;
      const payload = {
        name: stringifyValue(ev.name),
        surfaceId: this.surfaceId,
        sourceComponentId: comp.id,
        timestamp: new Date().toISOString(),
        context: this.state.resolveActionContext(comp, scope, report),
      };
      if (ev.userMessage !== undefined) {
        const um = stringifyValue(this.resolve(ev.userMessage, scope, comp.id));
        if (um) payload.userMessage = um;
      }
      payload.dataModel = deepClone(this.state.dataModel);
      this.host.emitAction(payload);
      return;
    }
    if (isPlainObject(action) && isPlainObject(action.functionCall)) {
      const fc = action.functionCall;
      if (fc['@call'] === 'openUrl') {
        const args = isPlainObject(fc.args) ? fc.args : {};
        const url = stringifyValue(this.resolve(args.url, scope, comp.id)).trim();
        if (!/^https?:\/\//i.test(url)) { report({ code: 'EXPRESSION_ERROR', message: `openUrl: só URLs http(s) são permitidas (${url || 'vazia'}).` }); return; }
        const api = typeof window !== 'undefined' ? window.api : undefined;
        if (api && typeof api.openExternal === 'function') {
          try { api.openExternal(url); } catch (e) { report({ code: 'RENDER_ERROR', message: `Falha ao abrir ${url}: ${e.message}` }); }
        } else report({ code: 'UNSUPPORTED', message: 'openUrl indisponível: window.api.openExternal não existe.' });
        return;
      }
      // Other catalog functions are pure: evaluating them has no visible effect.
      this.resolve(fc, scope, comp.id);
      return;
    }
    report({ code: 'VALIDATION_FAILED', message: `Button "${comp.id}" sem action válida.` });
  }

  destroy() {
    for (const d of this.el.querySelectorAll('dialog[open]')) { try { d.close(); } catch { /* ignore */ } }
    this.el.remove();
    this.group = [];
  }
}

export function createSurfaceHost(container, { onAction, onError } = {}) {
  const hostId = ++hostSeq;
  const root = h('div', { class: 'a2ui-host' });
  if (container && typeof container.appendChild === 'function') container.appendChild(root);
  const store = new SurfaceStore();
  const views = new Map(); // surfaceId → SurfaceView (insertion order = display order)
  const seen = new Map(); // surfaceId → Set of reported error keys
  let disposed = false;
  let uidSeq = 0;

  const host = {
    readOnly: false,
    uid: () => `a2ui-${hostId}-${++uidSeq}`,
    seenFor(sid) {
      let s = seen.get(sid);
      if (!s) { s = new Set(); seen.set(sid, s); }
      return s;
    },
    emit(err) {
      if (typeof onError !== 'function') return;
      try { onError(err); } catch (e) { console.error('[a2ui] onError falhou', e); }
    },
    emitAction(payload) {
      if (typeof onAction !== 'function') return;
      try { onAction(payload); } catch (e) {
        host.emit({ code: 'INTERNAL_ERROR', surfaceId: payload.surfaceId, path: '', message: `onAction falhou: ${e.message}` });
      }
    },
  };
  const internal = (e, surfaceId = null) => ({ code: 'INTERNAL_ERROR', surfaceId, path: '', message: `Erro interno do renderizador A2UI: ${e && e.message ? e.message : e}` });

  function process(input) {
    if (disposed) return;
    try {
      const parseErrors = [];
      const messages = normalizeMessages(input, { knownSurfaces: new Set(store.surfaces.keys()), errors: parseErrors });
      for (const e of parseErrors) host.emit(e);
      let problems = [];
      try { problems = validateMessages(messages, { store }); } catch (e) { host.emit(internal(e)); }
      for (const p of problems) {
        host.emit(p);
        // Lets the renderer skip re-reporting the same problem (e.g. an unknown type).
        if (p.surfaceId && p.componentId) host.seenFor(p.surfaceId).add(errKey(p));
      }

      const dirty = new Map(); // surfaceId → 'rebuild' | 'refresh'
      for (const msg of messages) {
        let res = null;
        try { res = store.apply(msg); } catch (e) { host.emit(internal(e)); continue; }
        if (!res || res.ignored) continue;
        if (res.error) { host.emit(res.error); continue; }
        const sid = res.surfaceId;
        if (res.type === 'createSurface') {
          const view = new SurfaceView(host, res.state);
          views.set(sid, view);
          root.appendChild(view.el);
          dirty.set(sid, 'rebuild');
        } else if (res.type === 'updateComponents') {
          dirty.set(sid, 'rebuild');
        } else if (res.type === 'updateDataModel') {
          if (!dirty.has(sid)) dirty.set(sid, 'refresh');
        } else if (res.type === 'deleteSurface') {
          const view = views.get(sid);
          if (view) view.destroy();
          views.delete(sid);
          seen.delete(sid);
          dirty.delete(sid);
        }
      }
      for (const [sid, kind] of dirty) {
        const view = views.get(sid);
        if (!view) continue;
        try { if (kind === 'rebuild') view.rebuild(); else view.refresh(); } catch (e) {
          host.emit({ code: 'RENDER_ERROR', surfaceId: sid, path: '', message: `Falha ao renderizar a superfície: ${e.message}` });
        }
      }
    } catch (e) {
      host.emit(internal(e));
    }
  }

  return {
    process,
    setReadOnly(value) {
      host.readOnly = !!value;
      root.classList.toggle('a2ui-readonly', host.readOnly);
      for (const view of views.values()) { try { view.refresh(); } catch (e) { host.emit(internal(e, view.surfaceId)); } }
    },
    getDataModel(surfaceId) {
      const st = store.get(surfaceId);
      return st ? deepClone(st.dataModel) : undefined;
    },
    surfaces() { return [...views.keys()]; },
    dispose() {
      disposed = true;
      for (const view of views.values()) view.destroy();
      views.clear();
      store.surfaces.clear();
      seen.clear();
      root.remove();
    },
  };
}
