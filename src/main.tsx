import { installErrorLogging, recordIssue } from './lib/errorLog';
import { claimClientId } from './lib/clientId';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import {initPwa} from './lib/pwa';

installErrorLogging();
initPwa();
const clientIdReady = claimClientId();

async function start() {
  if (window.__rdStartupHealth && await window.__rdStartupHealth.response === null) return;
  await clientIdReady.catch(() => undefined);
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
