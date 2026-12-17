import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App';
import { AppErrorBoundary } from './components/GlobalErrorModal';
import { WebUpdateBanner } from './components/WebUpdateBanner';
import { suppressExtensionErrors } from './utils/suppressErrors';
import { registerOfflineShell, warmOfflineChunks } from './services/offlineShell';
import { getDownloadHistory, hasPlayableOfflineDownloads } from './services/downloadService';
import './index.css';

suppressExtensionErrors();

// Shell offline (modo avião): registra o SW em toda abertura de
// produção e, p/ quem tem download salvo, aquece os chunks lazy de
// Downloads/player enquanto há rede.
registerOfflineShell();
try {
  warmOfflineChunks(hasPlayableOfflineDownloads(getDownloadHistory()));
} catch { /* best-effort */ }

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
      <WebUpdateBanner />
    </AppErrorBoundary>
  </StrictMode>,
);
