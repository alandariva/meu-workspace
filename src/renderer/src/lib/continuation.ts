import type { Item } from '../store/types';

const MAX_HISTORY_CHARS = 16_000;

export function continuationDraft(items: readonly Item[]): string | null {
  const messages: string[] = [];
  let remaining = MAX_HISTORY_CHARS;
  let truncated = false;

  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.type !== 'user' && item.type !== 'assistant') continue;
    const body = item.type === 'user'
      ? item.text.trim()
      : item.parts.filter((part) => part.type === 'text').map((part) => part.text.trim()).filter(Boolean).join('\n\n');
    if (!body) continue;

    const role = item.type === 'assistant' ? 'Agente anterior' : item.connection
      ? `Troca ${item.connection.direction === 'incoming' ? 'de' : 'para'} ${item.from?.title || 'sessão conectada'}`
      : 'Usuário';
    const heading = `${role}:\n`;
    const message = heading + body;
    if (message.length > remaining) {
      if (!messages.length) {
        const prefix = heading + '[…]\n';
        const tail = body.slice(-(remaining - prefix.length)).replace(/^[\uDC00-\uDFFF]/, '');
        messages.push(prefix + tail);
      }
      truncated = true;
      break;
    }
    messages.push(message);
    remaining -= message.length + 2;
  }

  if (!messages.length) return null;
  return [
    'Continue o trabalho da conversa anterior. Use o histórico abaixo como referência para identificar o pedido mais recente e o que falta fazer. Confira o estado atual dos arquivos quando necessário.',
    'Histórico da conversa anterior',
    ...(truncated ? ['[Parte do histórico foi omitida.]'] : []),
    ...messages.reverse(),
  ].join('\n\n');
}
