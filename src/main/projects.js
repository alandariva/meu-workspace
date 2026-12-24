'use strict';
// Projects: a project is a folder. Every session whose working directory is that folder
// (or inside it) belongs to the project; the nearest (longest) matching folder wins.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomic } = require('./atomic-write');
const { changePlanningNotes } = require('./planning-notes');

// Comparable key for a folder: absolute, no trailing separator, case-insensitive on Windows.
function folderKey(p) {
  if (!p) return '';
  let k = path.resolve(String(p)).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') k = k.replace(/\//g, '\\').toLowerCase();
  return k || path.sep; // the POSIX root '/' would otherwise become ''
}

function contains(projectPath, cwd) {
  const a = folderKey(projectPath);
  const b = folderKey(cwd);
  return !!a && !!b && (b === a || b.startsWith(a.endsWith(path.sep) ? a : a + path.sep));
}

// `p` (a folder or file) after the folder `from` moved to `to`; null when `p` is not inside `from`.
function remapPath(p, from, to) {
  if (!p || !from || !to || !contains(from, p)) return null;
  const base = path.resolve(String(from)).replace(/[\\/]+$/, '');
  const rest = path.resolve(String(p)).slice(base.length).replace(/^[\\/]+/, '');
  return rest ? path.join(path.resolve(String(to)), rest) : path.resolve(String(to));
}

const MAX_PREVIOUS = 10;

class ProjectStore {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.existed = fs.existsSync(file);
    try { this.items = JSON.parse(fs.readFileSync(file, 'utf8')).projects || []; } catch { this.items = []; }
  }

  save(items = this.items) {
    writeFileAtomic(this.file, JSON.stringify({ projects: items }, null, 2));
  }

  list() {
    return [...this.items].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }));
  }

  get(id) { return this.items.find((p) => p.id === id) || null; }

  findByPath(folder) {
    const k = folderKey(folder);
    return this.items.find((p) => folderKey(p.path) === k) || null;
  }

  // The project a session folder belongs to (deepest project folder containing it).
  projectFor(cwd) {
    let best = null;
    for (const p of this.items) if (contains(p.path, cwd) && (!best || folderKey(p.path).length > folderKey(best.path).length)) best = p;
    return best;
  }

  add(folder, name) {
    if (!folder) throw new Error('Pasta não informada');
    const abs = path.resolve(folder);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Pasta não encontrada: ${abs}`);
    const existing = this.findByPath(abs);
    if (existing) return existing;
    const project = { id: crypto.randomUUID(), name: (name || path.basename(abs) || abs).trim(), path: abs, createdAt: Date.now() };
    this.items.push(project);
    this.save();
    return project;
  }

  update(id, patch) {
    const p = this.get(id);
    if (!p) throw new Error('Projeto não encontrado');
    if (typeof patch.name === 'string' && patch.name.trim()) p.name = patch.name.trim().slice(0, 80);
    if (typeof patch.pinned === 'boolean') p.pinned = patch.pinned;
    this.save();
    return p;
  }

  updatePlanningNote(id, change) {
    const project = this.get(id);
    if (!project) throw new Error('Projeto não encontrado');
    const notes = changePlanningNotes(project.planningNotes, change);
    const items = this.items.map((item) => item.id === id ? { ...item, planningNotes: notes } : item);
    this.save(items);
    this.items = items;
    return notes;
  }

  /**
   * The folder `from` moved to `to`: every project at it or inside it (nested projects) follows.
   * Each one remembers where it was (previousPaths, newest first): the CLIs' own history still
   * records the old folder, and history/index.js lists it under the project again. movedAt (folder
   * key -> when) tells those sessions from the ones of a new folder made later at the old path.
   */
  relocate(from, to, now = Date.now()) {
    const changed = [];
    for (const p of this.items) {
      const next = remapPath(p.path, from, to);
      if (!next) continue;
      const seen = new Set([folderKey(next)]);
      const prev = [];
      for (const x of [p.path, ...(p.previousPaths || [])]) {
        const k = folderKey(x);
        if (!seen.has(k)) { seen.add(k); prev.push(x); }
      }
      const movedAt = { ...p.movedAt, [folderKey(p.path)]: now };
      p.path = next;
      p.previousPaths = prev.slice(0, MAX_PREVIOUS);
      p.movedAt = Object.fromEntries(p.previousPaths.map(folderKey).filter((k) => movedAt[k]).map((k) => [k, movedAt[k]]));
      changed.push(p);
    }
    if (changed.length) this.save();
    return changed;
  }

  // A folder recorded before its project moved (a CLI's history, a search result) -> where it is
  // now. Folders that still exist are left alone.
  resolveMoved(cwd) {
    if (!cwd) return cwd;
    try { if (fs.statSync(cwd).isDirectory()) return cwd; } catch { /* gone: maybe moved */ }
    let best = null;
    for (const p of this.items) {
      for (const old of p.previousPaths || []) {
        if (contains(old, cwd) && (!best || folderKey(old).length > folderKey(best.old).length)) best = { old, p };
      }
    }
    return best ? remapPath(cwd, best.old, best.p.path) : cwd;
  }

  remove(id) {
    this.items = this.items.filter((p) => p.id !== id);
    this.save();
    return true;
  }

  // First run of the feature: turn the folders of existing sessions into projects.
  migrateFromSessions(metas) {
    if (this.existed) return 0;
    let n = 0;
    for (const m of metas) {
      if (!m.cwd || m.noProject || this.projectFor(m.cwd)) continue;
      try { this.add(m.cwd); n++; } catch { /* folder gone */ }
    }
    this.save();
    this.existed = true;
    return n;
  }
}

module.exports = { ProjectStore, folderKey, contains, remapPath };
