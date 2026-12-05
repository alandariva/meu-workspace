import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './globals.css';
import './theme/theme';
import '@/a2ui/a2ui.css';
import { App } from './App';
import { init } from './store/actions';
import { installTaskListeners } from './store/tasks';
import { installDebugHandle } from './store/debug';

installDebugHandle();
installTaskListeners(); // before init(): the startup update check may already be running
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
init().catch((e) => {
  console.error('Erro ao iniciar a interface:', e);
});
