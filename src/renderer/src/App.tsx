// App shell: resizable panels (sidebar | center + bottom drawer | inspector), global
// shortcuts, dialogs, command palette and toasts. Each area lives in src/features/*.
import { useEffect } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { useApp, useActiveProject, useActiveSession } from '@/store/app-store';
import * as A from '@/store/actions';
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
import { CommandPalette } from '@/features/command/CommandPalette';
import { SearchDialog } from '@/features/search/SearchDialog';
import { openSearch, useSearch } from '@/features/search/search-store';
import { TabBar } from '@/features/layout/TabBar';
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
      <TabBar />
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

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      const st = useApp.getState();
      if (mod && k === 'k') { e.preventDefault(); A.setCommandOpen(!st.commandOpen); }
      else if (mod && e.shiftKey && k === 'f') {
        e.preventDefault();
        if (st.searchOpen && useSearch.getState().within === 'all') A.setSearchOpen(false); else openSearch('all');
      } else if (mod && !e.shiftKey && !e.altKey && k === 'f' && st.activeTab === 'chat' && (st.activeId || st.activeProjectId)) {
        // Only on the chat tab: in an open file, Ctrl+F stays with the editor.
        e.preventDefault();
        openSearch(st.activeId ? 'conversation' : 'project');
      }
      else if (mod && k === 'n') { e.preventDefault(); A.openNewSession(); }
      else if (mod && k === 'j') { e.preventDefault(); A.toggleDrawer(); }
      else if (mod && (k === '`' || k === "'")) { e.preventDefault(); A.toggleDrawer('terminal'); }
      else if (mod && k === 'b') { e.preventDefault(); A.togglePanel('sidebar'); }
      else if (mod && !e.shiftKey && k === 'i') { e.preventDefault(); A.togglePanel('inspector'); }
      else if (mod && k === 'w' && st.activeTab !== 'chat') { e.preventDefault(); A.closeTab(st.activeTab); }
      else if (e.key === 'Escape' && !document.querySelector('[role="dialog"],[role="alertdialog"]') && A.active()?.turn && st.activeTab === 'chat') { e.preventDefault(); A.interrupt(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

export function App() {
  const panels = useApp((s) => s.panels);
  const drawerOpen = useApp((s) => s.drawer.open);
  useShortcuts();
  useEffect(() => { installKbListener(); }, []);
  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-screen flex-col bg-background text-foreground">
        <Group orientation="horizontal" id="mw-main" className="min-h-0 flex-1">
          {panels.sidebar && (
            <>
              <Panel id="sidebar" defaultSize="270px" minSize="200px" maxSize="520px">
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
              <Panel id="inspector" defaultSize="380px" minSize="280px" maxSize="640px">
                <Inspector />
              </Panel>
            </>
          )}
        </Group>
      </div>
      <Dialogs />
      <CommandPalette />
      <SearchDialog />
      <Toaster position="bottom-right" richColors closeButton />
    </TooltipProvider>
  );
}
