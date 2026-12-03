'use strict';
// Projects: a project is a folder. Every session whose working directory is that folder
// (or inside it) belongs to the project; the nearest (longest) matching folder wins.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

class ProjectStore {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.existed = fs.existsSync(file);
    try { this.items = JSON.parse(fs.readFileSync(file, 'utf8')).projects || []; } catch { this.items = []; }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ projects: this.items }, null, 2));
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
      if (!m.cwd || this.projectFor(m.cwd)) continue;
      try { this.add(m.cwd); n++; } catch { /* folder gone */ }
    }
    this.save();
    this.existed = true;
    return n;
  }
}

module.exports = { ProjectStore, folderKey, contains };
