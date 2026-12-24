'use strict';
// A session created without a folder ("Sem projeto"): the CLIs still need a working directory,
// so each one gets an empty folder of its own under the app's data folder.

const fs = require('fs');
const path = require('path');
const { contains } = require('./projects');

const root = (userData) => path.join(userData, 'no-project');
const isNoProject = (userData, cwd) => !!cwd && contains(root(userData), cwd);

function createFolder(userData, id) {
  const dir = path.join(root(userData), id);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Removes the folder only when it is empty: what an agent wrote there is never deleted. False when
 * it is still there and empty (a process works in it), so it is worth trying again.
 */
function removeIfEmpty(userData, cwd) {
  if (!isNoProject(userData, cwd)) return true;
  try { fs.rmdirSync(cwd); return true; } catch (e) { return e.code === 'ENOTEMPTY' || e.code === 'ENOENT'; }
}

/** Empty folders whose session is gone (deleted while a process still held the folder). */
function sweep(userData, hasSession) {
  let names;
  try { names = fs.readdirSync(root(userData)); } catch { return; } // no such session yet
  for (const name of names) if (!hasSession(name)) removeIfEmpty(userData, path.join(root(userData), name));
}

module.exports = { isNoProject, createFolder, removeIfEmpty, sweep };
