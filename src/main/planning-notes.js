'use strict';

const { randomUUID } = require('crypto');

function changePlanningNotes(notes, change) {
  const current = Array.isArray(notes) ? notes : [];
  const id = change?.id;
  const text = change?.text;
  if (id && text === null) return current.filter((note) => note.id !== id);
  if (typeof text !== 'string' || !text.trim()) throw new Error('Escreva o texto da nota.');
  const clean = text.trim();
  if (!id) return [{ id: randomUUID(), text: clean }, ...current];
  if (!current.some((note) => note.id === id)) throw new Error('Nota não encontrada.');
  return current.map((note) => note.id === id ? { ...note, text: clean } : note);
}

module.exports = { changePlanningNotes };
