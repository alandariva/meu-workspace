// Configurações → Conversa: how the user's own messages look (with a live preview of each style)
// and how much of the agent's activity the transcript shows.
import { Check, UserRound } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { MESSAGE_STYLES, type MessageStyle } from '@/lib/message-style';
import { TRANSCRIPT_MODES, isTranscriptMode } from '@/lib/activity';
import { useMessageStyle, useTranscriptMode } from '@/store/app-store';
import * as A from '@/store/actions';
import { USER_MESSAGE_LOOK } from '@/features/chat/user-message-look';
import { SettingGroup, SettingRow } from './settings-ui';

/** A miniature of the transcript in that style: one message of the user's and the agent's reply. */
function StylePreview({ style }: { style: MessageStyle }) {
  const look = USER_MESSAGE_LOOK[style];
  return (
    <div className="pointer-events-none space-y-2.5 rounded-md bg-background p-3 text-[11px] select-none" aria-hidden>
      <div className={look.root}>
        <div className={cn('mb-0.5 flex items-center gap-1 text-[9.5px] text-muted-foreground', look.header)}>
          {look.showIcon && <UserRound className="size-2.5 text-primary" />}
          <span className={look.who}>Você</span><span>· 04:42</span>
        </div>
        <div className={cn('px-2.5 py-1.5 leading-snug', look.body)}>Pode commitar na main?</div>
      </div>
      <div>
        <div className="mb-0.5 flex items-center gap-1 text-[9.5px] text-muted-foreground">
          <span className="size-1.5 rounded-full bg-claude" /> Claude · 04:42
        </div>
        <div className="space-y-1 leading-snug text-text-2">
          <div>Fiz o commit na main. Não fiz push.</div>
          <div className="h-1.5 w-4/5 rounded-full bg-surface-3" />
        </div>
      </div>
    </div>
  );
}

function MessageStylePicker() {
  const current = useMessageStyle();
  return (
    <div role="radiogroup" aria-label="Estilo das suas mensagens" className="grid grid-cols-2 gap-3">
      {MESSAGE_STYLES.map((s) => {
        const on = s.id === current;
        return (
          <button
            key={s.id}
            type="button"
            role="radio"
            aria-checked={on}
            onClick={() => A.setMessageStyle(s.id)}
            className={cn(
              'group flex flex-col overflow-hidden rounded-lg border text-left transition-[border-color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
              on ? 'border-primary ring-1 ring-primary' : 'border-border hover:border-border-strong',
            )}
          >
            <div className="border-b border-border bg-surface-1 p-2"><StylePreview style={s.id} /></div>
            <div className="flex items-start gap-2 px-3 py-2.5">
              <span
                className={cn(
                  'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                  on ? 'border-primary bg-primary text-primary-foreground' : 'border-border-strong',
                )}
              >
                {on && <Check className="size-3" strokeWidth={3} />}
              </span>
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-foreground">{s.label}</span>
                <span className="block text-xs leading-relaxed text-muted-foreground">{s.hint}</span>
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function ConversationSection() {
  const mode = useTranscriptMode();
  return (
    <SettingGroup title="Transcrição" ids={['message-style', 'transcript-mode']}>
      <SettingRow id="message-style" layout="stacked" title="Estilo das suas mensagens" description="Como as mensagens que você envia se destacam das respostas do agente.">
        <MessageStylePicker />
      </SettingRow>
      <SettingRow id="transcript-mode" title="Atividades do agente" description={TRANSCRIPT_MODES.find((m) => m.id === mode)?.hint}>
        <Select value={mode} onValueChange={(v) => { if (isTranscriptMode(v)) A.setTranscriptMode(v); }}>
          <SelectTrigger size="sm" className="min-w-[170px] text-xs" aria-label="Atividades do agente"><SelectValue /></SelectTrigger>
          <SelectContent position="popper" align="end">
            {TRANSCRIPT_MODES.map((m) => <SelectItem key={m.id} value={m.id} className="text-xs">{m.label}</SelectItem>)}
          </SelectContent>
        </Select>
      </SettingRow>
    </SettingGroup>
  );
}
