// How the user's own messages look in the transcript (saved in settings.messageStyle).
export const MESSAGE_STYLES = [
  { id: 'bubble', label: 'Balão', hint: 'À direita, num fundo suave na cor de destaque, como num app de mensagens' },
  { id: 'bar', label: 'Barra lateral', hint: 'Na largura toda, com uma barra na cor de destaque à esquerda' },
] as const;

export type MessageStyle = (typeof MESSAGE_STYLES)[number]['id'];

export const DEFAULT_MESSAGE_STYLE: MessageStyle = 'bubble';

export const isMessageStyle = (value: unknown): value is MessageStyle => MESSAGE_STYLES.some((s) => s.id === value);

export const messageStyle = (value: unknown): MessageStyle => (isMessageStyle(value) ? value : DEFAULT_MESSAGE_STYLE);
