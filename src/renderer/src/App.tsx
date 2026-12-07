// App shell: resizable panels (sidebar | center + bottom drawer | inspector), global
// shortcuts (features/shortcuts), dialogs, command palette and toasts. Each area lives in src/features/*.
import { useEffect, useState, type CSSProperties } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useApp, useActiveProject, useActiveSession } from '@/store/app-store';
import { Sidebar } from '@/features/sidebar/Sidebar';
import { Inspector } from '@/features/inspector/Inspector';
import { ChatView } from '@/features/chat/ChatView';
import { SessionHeader } from '@/features/session/SessionHeader';
import { McpPanel } from '@/features/session/McpPanel';
import { ProjectPage } from '@/features/project/ProjectPage';
import { Welcome } from '@/features/project/Welcome';
import { EditorView } from '@/features/editor/EditorView';
import { DiffTab } from '@/features/diff/DiffTab';
import { BottomDrawer, DrawerBar } from '@/features/drawer/BottomDrawer';
import { Dialogs } from '@/features/dialogs/Dialogs';
import { SettingsDialog } from '@/features/settings/SettingsDialog';
import { useGlobalShortcuts } from '@/features/shortcuts/global-shortcuts';
import { IS_MAC } from '@/features/shortcuts/keymap';
import { CommandPalette } from '@/features/command/CommandPalette';
import { SearchDialog } from '@/features/search/SearchDialog';
import { TabBar } from '@/features/layout/TabBar';
import { WorkspaceHeader } from '@/features/layout/WorkspaceHeader';
import { KnowledgeView } from '@/features/knowledge/KnowledgeView';
import { installKbListener } from '@/features/knowledge/kb-store';

function ResizeHandle({ vertical = false }: { vertical?: boolean }) {
  return (
    <Separator
      className={vertical
        ? 'h-1 bg-border/60 transition-colors hover:bg-primary/60 data-[separator=active]:bg-primary'
        : 'w-1 bg-border/60 transition-colors hover:bg-primary/60 data-[separator=active]:bg-primary'}
    />
  );
}

function CenterArea() {
  const activeTab = useApp((s) => s.activeTab);
  const hasTabs = useApp((s) => s.tabs.length > 0);
  const kbOpen = useApp((s) => s.kbOpen);
  const session = useActiveSession();
  const project = useActiveProject();
  const chat = activeTab === 'chat';
  const kb = activeTab === 'kb';
  const diff = activeTab === 'diff';
  return (
    <div className="flex h-full min-h-0 flex-col">
      {IS_MAC && <TabBar />}
      <div className="relative min-h-0 flex-1">
        <div className={chat ? 'absolute inset-0 flex flex-col' : 'hidden'}>
          {session ? (
            <>
              <SessionHeader />
              <McpPanel />
              <ChatView key={session.meta.id} />
            </>
          ) : project ? <ProjectPage /> : <Welcome />}
        </div>
        {kbOpen && (
          <div className={kb ? 'absolute inset-0 flex flex-col' : 'hidden'}>
            <KnowledgeView />
          </div>
        )}
        {diff && (
          <div className="absolute inset-0 flex flex-col">
            <DiffTab />
          </div>
        )}
        {hasTabs && (
          <div className={chat || kb || diff ? 'hidden' : 'absolute inset-0 flex flex-col'}>
            <EditorView />
          </div>
        )}
      </div>
    </div>
  );
}


export function App() {
  const panels = useApp((s) => s.panels);
  const drawerOpen = useApp((s) => s.drawer.open);
  const [sidebarWidth, setSidebarWidth] = useState(270);
  const [inspectorWidth, setInspectorWidth] = useState(380);
  const headerColumns = {
    '--sidebar-width': panels.sidebar ? `${sidebarWidth}px` : undefined,
    '--inspector-width': panels.inspector ? `${inspectorWidth}px` : undefined,
  } as CSSProperties;
  useGlobalShortcuts();
  useEffect(() => { installKbListener(); }, []);
  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-screen flex-col bg-background text-foreground">
        {!IS_MAC && (
          <header className="shrink-0 border-b border-border bg-surface-1" style={headerColumns}>
            <WorkspaceHeader className="window-title-bar window-drag-region [&_.workspace-settings]:size-7">
              <div className="flex h-full min-w-0">
                <TabBar className="window-title-tabs h-full min-w-0 shrink border-b-0" />
              </div>
              <div aria-hidden="true" className="window-drag-region h-full" />
            </WorkspaceHeader>
          </header>
        )}
        <Group orientation="horizontal" id="mw-main" className="min-h-0 flex-1">
          {panels.sidebar && (
            <>
              <Panel id="sidebar" defaultSize="270px" minSize="200px" maxSize="520px" onResize={({ inPixels }) => setSidebarWidth(inPixels)}>
                <Sidebar />
              </Panel>
              <ResizeHandle />
            </>
          )}
          <Panel id="center" minSize="30%">
            <div className="flex h-full min-h-0 flex-col">
              <Group orientation="vertical" id="mw-center" className="min-h-0 flex-1">
                <Panel id="work" minSize="25%">
                  <CenterArea />
                </Panel>
                {drawerOpen && (
                  <>
                    <ResizeHandle vertical />
                    <Panel id="drawer" defaultSize="32%" minSize="120px">
                      <BottomDrawer />
                    </Panel>
                  </>
                )}
              </Group>
              {!drawerOpen && <DrawerBar />}
            </div>
          </Panel>
          {panels.inspector && (
            <>
              <ResizeHandle />
              <Panel id="inspector" defaultSize="380px" minSize="280px" maxSize="640px" onResize={({ inPixels }) => setInspectorWidth(inPixels)}>
                <Inspector />
              </Panel>
            </>
          )}
        </Group>
      </div>
      <Dialogs />
      <SettingsDialog />
      <CommandPalette />
      <SearchDialog />
      <Toaster position="bottom-right" richColors closeButton />
    </TooltipProvider>
  );
}
