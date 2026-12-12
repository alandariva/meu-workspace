// Chat area of the active session: virtualized transcript, approval cards and the composer,
// all under one assistant-ui runtime (useExternalStoreRuntime over our session state).
// App.tsx remounts this per session (key = session id).
import { AssistantRuntimeProvider, useAuiState } from '@assistant-ui/react';
import { useMemo } from 'react';
import { useActiveSession } from '@/store/app-store';
import type { SessionState } from '@/store/types';
import { SessionCtx } from './context';
import { useChatRuntime, useItemRefs, type ItemRef } from './runtime';
import { EmptySession, Transcript } from './Transcript';
import { PermissionArea } from './AgentSurfaces';
import { Composer } from './Composer';
import { ChatImages } from './ImageViewer';
import './chat.css';

export function ChatView() {
  const s = useActiveSession();
  if (!s) return null;
  return <ChatSession s={s} />;
}

function ChatSession({ s }: { s: SessionState }) {
  const refs = useItemRefs(s);
  const runtime = useChatRuntime(s, refs);
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <SessionCtx.Provider value={s}>
        <ChatBody s={s} refs={refs} />
      </SessionCtx.Provider>
    </AssistantRuntimeProvider>
  );
}

function ChatBody({ s, refs }: { s: SessionState; refs: ItemRef[] }) {
  // The runtime receives the messages in an effect after the first render; mounting the list
  // only once it has them lets Virtuoso measure real rows and open at the bottom.
  const synced = useAuiState((st) => st.thread.messages.length > 0);
  const items = useMemo(() => refs.map((ref) => ref.item), [refs]);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ChatImages sessionId={s.meta.id} cwd={s.meta.cwd} items={items}>
        {!refs.length ? <EmptySession s={s} /> : synced ? <Transcript s={s} refs={refs} /> : <div className="min-h-0 flex-1" />}
        <PermissionArea permissions={s.permissions} />
        <Composer s={s} />
      </ChatImages>
    </div>
  );
}
