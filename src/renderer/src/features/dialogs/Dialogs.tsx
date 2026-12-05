// Every app-level dialog, driven by store state: new session (newSession), session profiles
// (profilesDialog), CLI details (providerDialog), API agents (apiAgentDialog), renaming/moving a project's folder (moveProject)
// skills (skillsDialog) and confirmations (confirm).
import { NewSessionDialog } from './NewSessionDialog';
import { ProfilesDialog } from './ProfilesDialog';
import { ProviderDialog } from './ProviderDialog';
import { ApiAgentDialog } from './ApiAgentDialog';
import { ConfirmDialog } from './ConfirmDialog';
import { MoveProjectDialog } from './MoveProjectDialog';
import { SkillsDialog } from './SkillsDialog';

export function Dialogs() {
  return (
    <>
      <NewSessionDialog />
      <ProfilesDialog />
      <ProviderDialog />
      <ApiAgentDialog />
      <MoveProjectDialog />
      <SkillsDialog />
      <ConfirmDialog />
    </>
  );
}
