import type { ReactNode } from 'react';
import { Settings } from 'lucide-react';
import { cn } from '@/lib/utils';
import { openSettings } from '@/store/actions';
import { useWithShortcut } from '@/features/shortcuts/keymap';
import { IconButton } from '@/features/sidebar/IconButton';
import { MobileAccessDialog } from '@/features/mobile/MobileAccessDialog';

export function WorkspaceHeader({ children, className }: { children?: ReactNode; className?: string }) {
  const settingsTip = useWithShortcut('Configurações', 'settings.open');
  return (
    <div className={cn('flex items-center', className)}>
      <div className="workspace-brand flex min-w-0 items-center gap-2 text-sm font-semibold tracking-[.2px]">
        <span aria-hidden="true" className="text-info">◆</span>
        <span className="truncate">Meu Workspace</span>
        <IconButton className="workspace-settings" tip={settingsTip} onClick={() => openSettings()}>
          <Settings />
        </IconButton>
        <MobileAccessDialog />
      </div>
      {children}
    </div>
  );
}
