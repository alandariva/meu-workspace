'use strict';

const { randomUUID } = require('crypto');
const path = require('path');
const { writeFileAtomic } = require('../atomic-write');
const { encodeProjectPath, projectsDir } = require('./claude-history');

/** Write a new Claude Code session with the conversational text from a Codex transcript. */
function writeClaudeSession({ cwd, title, items }) {
  const sessionId = randomUUID();
  const lines = [];
  let parentUuid = null;

  for (const item of items) {
    if (item.type !== 'user' && item.type !== 'assistant') continue;
    const content = item.type === 'user'
      ? [{ type: 'text', text: item.text }]
      : item.parts.filter((part) => part.type === 'text').map(({ text }) => ({ type: 'text', text }));
    const blocks = content.filter(({ text }) => text?.trim());
    if (!blocks.length) continue;
    const uuid = randomUUID();
    const timestamp = new Date(item.ts || Date.now()).toISOString();
    const message = item.type === 'user'
      ? { role: 'user', content: blocks }
      : {
        role: 'assistant', type: 'message', id: `msg_${uuid.replace(/-/g, '')}`,
        model: 'codex', content: blocks, stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      };
    lines.push({ type: item.type, parentUuid, isSidechain: false, uuid, timestamp, userType: 'external', cwd, sessionId, message });
    parentUuid = uuid;
  }
  if (!lines.length) throw new Error('O histórico do Codex ainda não tem mensagens de texto para transferir.');

  lines.push({ type: 'custom-title', sessionId, customTitle: title });
  const encoded = encodeProjectPath(cwd);
  let dir = process.env.CLAUDE_CONFIG_DIR ? process.env.CLAUDE_CODE_PROJECT_DIR_NAME : null;
  if (!/^[a-z0-9_-]{1,64}$/i.test(dir || '') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(dir)) dir = null;
  // Claude Code caps the slug at 200 characters and adds a hash of the full path.
  let derived = encoded;
  if (!dir && encoded.length > 200) {
    let hash = 0;
    for (let i = 0; i < cwd.length; i++) hash = (Math.imul(hash, 31) + cwd.charCodeAt(i)) | 0;
    derived = `${encoded.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
  }
  const file = path.join(projectsDir(), dir || derived, `${sessionId}.jsonl`);
  writeFileAtomic(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  return { nativeId: sessionId, file };
}

module.exports = { writeClaudeSession };
