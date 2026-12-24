'use strict';
// Closing the window: first asks about unsaved edits (files in the editor, notes of the knowledge
// base), then lets the conversations reach the disk. A renderer that no longer answers never keeps
// the window open: each step has a time limit.

const within = (promise, ms, fallback) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => clearTimeout(timer));
};

/**
 * @param {object} window                       BrowserWindow
 * @param {object} o
 * @param {() => Promise<string[]>} o.unsaved   names of what has unsaved edits
 * @param {(names: string[]) => Promise<boolean>} o.confirm  true: close and lose them
 * @param {() => Promise<void>} o.drain         writes what is pending
 * @param {() => void} [o.onKeep]               the user chose to keep the window open
 */
function guardClose(window, { unsaved, confirm, drain, onKeep = () => {}, askMs = 3000, drainMs = 5000 }) {
  let ready = false;
  let closing = false;
  window.on('close', (event) => {
    if (ready || window.webContents.isCrashed()) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    (async () => {
      const names = await within(unsaved(), askMs, []);
      if (Array.isArray(names) && names.length && !(await confirm(names))) { closing = false; onKeep(); return; }
      await within(drain(), drainMs);
      ready = true;
      if (!window.isDestroyed()) window.close();
    })().catch((e) => { console.warn(e); ready = true; if (!window.isDestroyed()) window.close(); });
  });
}

/** Text of the question: up to 10 names, then how many more. */
function unsavedMessage(names) {
  const shown = names.slice(0, 10).map((n) => `• ${n}`);
  if (names.length > shown.length) shown.push(`e mais ${names.length - shown.length}`);
  return {
    type: 'warning',
    title: 'Alterações não salvas',
    message: names.length === 1 ? 'Há 1 arquivo com alterações não salvas.' : `Há ${names.length} arquivos com alterações não salvas.`,
    detail: `${shown.join('\n')}\n\nFechar agora descarta essas alterações.`,
    buttons: ['Fechar sem salvar', 'Voltar ao app'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

module.exports = { guardClose, unsavedMessage };
