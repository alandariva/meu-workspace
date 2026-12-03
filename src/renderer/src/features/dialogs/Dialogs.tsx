// Every app-level dialog, driven by store state: new session (newSession), CLI details
// (providerDialog), API agents (apiAgentDialog), renaming/moving a project's folder (moveProject)
// and confirmations (confirm).
import { NewSessionDialog } from './NewSessionDialog';
import { ProviderDialog } from './ProviderDialog';
import { ApiAgentDialog } from './ApiAgentDialog';
import { ConfirmDialog } from './ConfirmDialog';
import { MoveProjectDialog } from './MoveProjectDialog';

export function Dialogs() {
  return (
    <>
      <NewSessionDialog />
      <ProviderDialog />
      <ApiAgentDialog />
      <MoveProjectDialog />
      <ConfirmDialog />
    </>
  );
}
