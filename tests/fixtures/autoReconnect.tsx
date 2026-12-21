import React, { useCallback, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { useAutoReconnect } from '../../src/hooks/useAutoReconnect';
import type { ConnectRequest } from '../../src/types';

declare global {
  interface Window {
    reconnectResult: {
      status: 'passed';
      requests: string[];
      secondsLeft: number | null;
      attempt: number | null;
      maxAttempts: number | null;
      waitingForNetwork: boolean;
    };
    reconnectFixture: {
      schedule: (wasLive: boolean) => void;
      markLive: () => void;
      cancelAndComeOnline: () => void;
      online: () => void;
      retryNow: () => void;
      raceNextRetry: () => void;
    };
  }
}

const online = () => window.dispatchEvent(new Event('online'));

function Fixture() {
  const request = useRef<ConnectRequest | null>({ mode: 'id', peerId: '123456789' });
  const requests = useRef<string[]>([]);
  const race = useRef(false);
  const onRetry = useCallback((req: ConnectRequest) => {
    requests.current.push(req.peerId ?? '');
    // Force both the button and online event to contend with the expired timer
    // before React can commit state updates or remove its old listener.
    if (race.current) {
      race.current = false;
      window.reconnectFixture.retryNow();
      online();
    }
  }, []);
  const { autoReconnect, scheduleAutoReconnect, markSessionLive, cancelAutoReconnect, retryAutoReconnectNow } = useAutoReconnect({
    phase: 'error', restartState: null, reconnectRequest: request, onRetry,
  });

  useEffect(() => {
    window.reconnectResult ??= {
      status: 'passed',
      requests: requests.current,
      secondsLeft: null,
      attempt: null,
      maxAttempts: null,
      waitingForNetwork: false,
    };
    window.reconnectResult.secondsLeft = autoReconnect?.secondsLeft ?? null;
    window.reconnectResult.attempt = autoReconnect?.attempt ?? null;
    window.reconnectResult.maxAttempts = autoReconnect?.maxAttempts ?? null;
    window.reconnectResult.waitingForNetwork = Boolean(autoReconnect?.waitingForNetwork);
    window.reconnectFixture = {
      schedule: scheduleAutoReconnect,
      markLive: markSessionLive,
      cancelAndComeOnline() { cancelAutoReconnect(); online(); },
      online,
      retryNow: retryAutoReconnectNow,
      raceNextRetry() { race.current = true; },
    };
  });
  return null;
}

const mount = document.createElement('div');
document.body.append(mount);
createRoot(mount).render(<Fixture />);
