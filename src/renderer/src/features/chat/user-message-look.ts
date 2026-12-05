// Class names of the user's own messages for each style in lib/message-style.ts. Shared by the
// transcript (messages.tsx) and the previews in Configurações, so both always look the same.
import type { MessageStyle } from '@/lib/message-style';

export interface UserMessageLook {
  root: string;        // the whole message (header, attachments, text)
  header: string;      // "Você · 04:42"
  who: string;         // the "Você" label
  attachments: string;
  body: string;        // the text
  showIcon: boolean;   // a person icon before "Você"
}

export const USER_MESSAGE_LOOK: Record<MessageStyle, UserMessageLook> = {
  // On the right, on a soft tint of the accent color, like a messaging app.
  bubble: {
    root: 'flex flex-col items-end',
    header: 'justify-end',
    who: '',
    attachments: 'justify-end',
    body: 'max-w-[85%] rounded-[14px] rounded-br-[4px] border border-primary/25 bg-primary/12 text-foreground',
    showIcon: false,
  },
  // Full width, with an accent bar on the left and the label in the accent color.
  bar: {
    root: '',
    header: '',
    who: 'font-semibold text-primary',
    attachments: '',
    body: 'rounded-[10px] rounded-l-[3px] border border-border border-l-[3px] border-l-primary bg-surface-2',
    showIcon: true,
  },
};
