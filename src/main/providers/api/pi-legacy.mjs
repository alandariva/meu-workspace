import fs from 'node:fs';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import atomicWrite from '../../atomic-write.js';

const ZERO_USAGE = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function contentBlocks(content) {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return (content || []).flatMap((block) => {
    if (block.type === 'text' && block.text) return [{ type: 'text', text: block.text }];
    if (block.type === 'image' && block.source?.type === 'base64') {
      return [{ type: 'image', mimeType: block.source.media_type, data: block.source.data }];
    }
    if (block.type === 'image_url') {
      const data = /^data:(image\/[^;]+);base64,(.+)$/.exec(block.image_url?.url || '');
      if (data) return [{ type: 'image', mimeType: data[1], data: data[2] }];
    }
    if (block.type === 'document') return [{ type: 'text', text: '[PDF anexado na conversa original]' }];
    return [];
  });
}

function toolArguments(value) {
  try {
    const args = typeof value === 'string' ? JSON.parse(value) : value;
    return args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  } catch { return {}; }
}

function toolCall(id, name, args) {
  return { type: 'toolCall', id, name, arguments: toolArguments(args) };
}

function assistantContent(message) {
  const blocks = Array.isArray(message.content) ? message.content.flatMap((block) => (
    block.type === 'tool_use' ? [toolCall(block.id, block.name, block.input)] : contentBlocks([block])
  )) : contentBlocks(message.content);
  for (const call of message.tool_calls || []) {
    if (call.type === 'function' && call.function) {
      blocks.push(toolCall(call.id, call.function.name, call.function.arguments));
    }
  }
  return blocks;
}

function appendMessages(session, data, model) {
  const timestamp = Date.now();
  const api = data.kind === 'anthropic' ? 'anthropic-messages' : 'openai-completions';
  const pendingTools = new Map();
  const addResult = (id, content, isError) => {
    const name = pendingTools.get(id);
    if (!name) return;
    pendingTools.delete(id);
    const blocks = contentBlocks(content);
    session.appendMessage({
      role: 'toolResult', toolCallId: id, toolName: name, isError, timestamp,
      content: blocks.length ? blocks : [{ type: 'text', text: '(vazio)' }],
    });
  };

  for (const message of data.messages) {
    if (message.role === 'assistant') {
      pendingTools.clear();
      const content = assistantContent(message);
      if (!content.length) continue;
      for (const block of content) if (block.type === 'toolCall') pendingTools.set(block.id, block.name);
      // The old format does not record per-message model IDs or usage. Signed reasoning is
      // omitted because it can only be replayed against the model that originally produced it.
      session.appendMessage({
        role: 'assistant', api, provider: model.provider, model: model.id, content, timestamp,
        usage: ZERO_USAGE, stopReason: pendingTools.size ? 'toolUse' : 'stop',
      });
    } else if (message.role === 'tool') {
      addResult(message.tool_call_id, message.content, false);
    } else if (message.role === 'user') {
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === 'tool_result') addResult(block.tool_use_id, block.content, !!block.is_error);
        }
      }
      const content = contentBlocks(message.content);
      if (!content.length) continue;
      pendingTools.clear();
      session.appendMessage({ role: 'user', content, timestamp });
    }
  }
}

/** Import once, before a Pi session exists. The source is retained and the new file is published atomically. */
export function importLegacyConversation(cfg, model) {
  if (!cfg.legacyConversationFile) return null;
  let raw;
  try { raw = fs.readFileSync(cfg.legacyConversationFile, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const data = JSON.parse(raw);
  if (data?.version !== 1 || !['anthropic', 'openai', 'ollama'].includes(data.kind) || !Array.isArray(data.messages)) {
    throw new Error('Formato de conversa de API anterior ao pi inválido.');
  }

  const session = SessionManager.inMemory(cfg.cwd);
  appendMessages(session, data, model);
  const entries = session.getEntries();
  if (!entries.length) return null;
  const header = session.getHeader();
  const file = path.join(cfg.sessionDir, `${header.timestamp.replace(/[:.]/g, '-')}_${header.id}.jsonl`);
  atomicWrite.writeFileAtomic(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  return SessionManager.open(file, cfg.sessionDir, cfg.cwd);
}
