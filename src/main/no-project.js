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

/** Removes the folder only when it is empty: what an agent wrote there is never deleted. */
function removeIfEmpty(userData, cwd) {
  if (!isNoProject(userData, cwd)) return;
  try { fs.rmdirSync(cwd); } catch { /* has files, is in use or is gone */ }
}

module.exports = { isNoProject, createFolder, removeIfEmpty };
