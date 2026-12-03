// Every app-level dialog, driven by store state: new session (newSession), CLI details
// (providerDialog) and confirmations (confirm).
import { NewSessionDialog } from './NewSessionDialog';
import { ProviderDialog } from './ProviderDialog';
import { ConfirmDialog } from './ConfirmDialog';

export function Dialogs() {
  return (
    <>
      <NewSessionDialog />
      <ProviderDialog />
      <ConfirmDialog />
    </>
  );
}
