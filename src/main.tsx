import { installErrorLogging, recordIssue } from './lib/errorLog';
import { claimClientId } from './lib/clientId';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { initPwa } from './lib/pwa';
import { manualRefreshResult } from './lib/manualRefresh';

installErrorLogging();

async function start() {
  const redirected = await window.__rdStartupUpdate;
  const refreshResult = redirected ? undefined : manualRefreshResult(window.__rdStartupHealth?.response);
  initPwa();
  void claimClientId();

  createRoot(document.getElementById('root')!, {
    onRecoverableError: error => { void recordIssue('logRuntime', error, 'warning'); },
  }).render(<App refreshResult={refreshResult} />);

  const splash = document.getElementById('app-splash');
  if (splash) {
    window.requestAnimationFrame(() => {
      splash.classList.add('is-hidden');
      window.setTimeout(() => splash.remove(), 240);
    });
  }
}

void start();
