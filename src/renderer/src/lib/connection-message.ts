import type { ConnectionMessage } from '@/store/types';

export const CONNECTION_MESSAGE_LABEL = { question: 'Consulta', reply: 'Resposta', message: 'Mensagem' };
export const CONNECTION_STATUS_LABEL = { queued: 'Na fila', delivered: 'Entregue', canceled: 'Cancelada', failed: 'Falha na entrega' };

export function exchangeReference(message: ConnectionMessage) {
  return `#${(message.replyTo || message.id).slice(0, 8)}`;
}
