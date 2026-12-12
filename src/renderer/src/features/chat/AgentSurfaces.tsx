import { Component, memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import type { OpenUIError } from '@openuidev/react-lang';
import { Hand } from 'lucide-react';
import * as A from '@/store/actions';
import { api } from '@/store/api';
import type { Permission, UiItem } from '@/store/types';
import { OpenUiForm, type FormView, type SurfaceAction } from './OpenUiForm';
import { permissionToOpenUi, questionsToOpenUi, responseFromAction } from './openui-requests.js';

class SurfaceBoundary extends Component<{ fallback: ReactNode; children: ReactNode; onFailure?: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure?.(); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

const renderFailure = [{ code: 'RENDER_ERROR', message: 'The surface could not be rendered.' }];
const failedSurface = <div className="text-xs text-err">Não foi possível exibir esta interface.</div>;

function useSurfaceFailure(item: UiItem, status: UiItem['status']) {
  const report = useCallback((errors: OpenUIError[]) => {
    const fatal = errors.filter((e) => e.severity !== 'warning');
    if (status === 'pending' && fatal.length) void A.onUiError(item, fatal);
  }, [item, status]);
  return {
    report,
    onFailure: () => { if (status === 'pending') void A.onUiError(item, renderFailure); },
  };
}

const savedForms = new WeakMap<UiItem, FormView>();

export function UiSurface({ item, status }: { item: UiItem; status: UiItem['status'] }) {
  const request = useMemo(() => questionsToOpenUi({ questions: item.questions }), [item]);
  const view = useMemo(() => {
    const saved = savedForms.get(item) ?? { state: {} };
    savedForms.set(item, saved);
    return saved;
  }, [item]);
  const { report, onFailure } = useSurfaceFailure(item, status);
  return <SurfaceBoundary fallback={failedSurface} onFailure={onFailure}>
    <OpenUiForm source={request.source} view={view} readOnly={status !== 'pending'}
      validate={request.validate} onError={report} onAction={(action) => { void A.onUiAction(item, action); }} />
    {status === 'error' && failedSurface}
  </SurfaceBoundary>;
}

function permTitle(p: Permission): string {
  switch (p.permKind) {
    case 'question': return 'O agente fez uma pergunta';
    case 'plan': return 'Aprovar o plano?';
    case 'elicitation': return `${p.toolName} pede informações`;
    case 'url': return `${p.toolName} pede para abrir um link`;
    default: return `Permitir ${p.toolName}?`;
  }
}

function CardHead({ p }: { p: Permission }) {
  return (
    <div className="mb-1.5 flex items-center gap-2 font-semibold text-attention-foreground">
      <Hand className="size-4" />
      {permTitle(p)}
    </div>
  );
}

const CARD = 'mx-auto my-2 max-w-[872px] rounded-[10px] border border-attention-line bg-attention px-3.5 py-3';

type RemoteResponse = (p: Permission, action: SurfaceAction) => Promise<void>;

const PermissionCard = memo(function PermissionCard({ p, onResponse }: { p: Permission; onResponse?: RemoteResponse }) {
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState('');
  const answered = useRef(false);
  const request = useMemo(() => permissionToOpenUi(p), [p]);
  const view = useMemo(() => ({ state: {} }), []);
  const respond = async (action: SurfaceAction) => {
    if (answered.current) return;
    const response = responseFromAction(p, action);
    if (!response) return;
    answered.current = true;
    setError('');
    try {
      if (onResponse) await onResponse(p, action);
      else {
        if (p.permKind === 'url' && response.decision === 'allow' && p.input?.url) void api.openExternal(p.input.url);
        await A.respondPermission(p, response);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'A resposta falhou.');
    } finally { answered.current = false; }
  };
  return <div className={CARD}>
    <CardHead p={p} />
    <SurfaceBoundary fallback={failedSurface}>
      {failed ? failedSurface : <OpenUiForm source={request.source} validate={request.validate}
        view={view} readOnly={false} onAction={(action) => { void respond(action); }}
        onError={(errors) => { if (errors.some((error) => error.severity !== 'warning')) setFailed(true); }} />}
    </SurfaceBoundary>
    {error && <p role="alert" className="mt-2 text-xs text-err">{error}</p>}
  </div>;
});

/** Pending approvals / questions of the session, above the composer. */
export const PermissionArea = memo(function PermissionArea({ permissions, onResponse }: { permissions: Permission[]; onResponse?: RemoteResponse }) {
  if (!permissions.length) return null;
  return (
    <div className="max-h-[50%] flex-none overflow-y-auto px-6" data-mw-permissions="">
      {permissions.map((p) => <PermissionCard key={p.requestId} p={p} onResponse={onResponse} />)}
    </div>
  );
});
