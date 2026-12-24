import { installErrorLogging, recordIssue } from './lib/errorLog';
import { claimClientId } from './lib/clientId';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { initPwa, restoreLegacyPwa } from './lib/pwa';

installErrorLogging();

async function start() {
  if (import.meta.env.PROD && await restoreLegacyPwa()) return;
  initPwa();
  void claimClientId();

  createRoot(document.getElementById('root')!, {
    onRecoverableError: error => { void recordIssue('logRuntime', error, 'warning'); },
  }).render(<App />);

  const splash = document.getElementById('app-splash');
  if (splash) {
    window.requestAnimationFrame(() => {
      splash.classList.add('is-hidden');
      window.setTimeout(() => splash.remove(), 240);
    });
  }
}

void start();
