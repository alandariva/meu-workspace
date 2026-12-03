import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './globals.css';
import '@/a2ui/a2ui.css';
import { App } from './App';
import { init } from './store/actions';
import { installDebugHandle } from './store/debug';

installDebugHandle();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
init().catch((e) => {
  console.error('Erro ao iniciar a interface:', e);
});
