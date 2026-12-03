// Every app-level dialog, driven by store state: new session (newSession), CLI details
// (providerDialog), API agents (apiAgentDialog) and confirmations (confirm).
import { NewSessionDialog } from './NewSessionDialog';
import { ProviderDialog } from './ProviderDialog';
import { ApiAgentDialog } from './ApiAgentDialog';
import { ConfirmDialog } from './ConfirmDialog';

export function Dialogs() {
  return (
    <>
      <NewSessionDialog />
      <ProviderDialog />
      <ApiAgentDialog />
      <ConfirmDialog />
    </>
  );
}
