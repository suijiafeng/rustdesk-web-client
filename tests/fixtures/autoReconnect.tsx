import React, { useCallback, useEffect, useRef, useState } from 'react';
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
      waitingForFocus: boolean;
      canAutoRetryPicture: boolean;
    };
    reconnectFixture: {
      schedule: (wasLive: boolean) => void;
      markLive: () => void;
      cancelAndComeOnline: () => void;
      online: () => void;
      retryNow: () => void;
      startVideo: () => void;
      retryPicture: (automatic: boolean) => void;
      raceNextRetry: () => void;
    };
  }
}

const online = () => window.dispatchEvent(new Event('online'));

function Fixture() {
  const [phase, setPhase] = useState<'error' | 'live'>('error');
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
  const { autoReconnect, scheduleAutoReconnect, markSessionLive, cancelAutoReconnect, retryAutoReconnectNow,
    canAutoRetryPicture, reconnectLiveSession } = useAutoReconnect({
    phase, desktop: navigator.maxTouchPoints === 0, restartState: null, reconnectRequest: request, onRetry,
  });

  useEffect(() => {
    window.reconnectResult ??= {
      status: 'passed',
      requests: requests.current,
      secondsLeft: null,
      attempt: null,
      maxAttempts: null,
      waitingForNetwork: false,
      waitingForFocus: false,
      canAutoRetryPicture,
    };
    window.reconnectResult.secondsLeft = autoReconnect?.secondsLeft ?? null;
    window.reconnectResult.attempt = autoReconnect?.attempt ?? null;
    window.reconnectResult.maxAttempts = autoReconnect?.maxAttempts ?? null;
    window.reconnectResult.waitingForFocus = Boolean(autoReconnect?.waitingForFocus);
    window.reconnectResult.waitingForNetwork = Boolean(autoReconnect?.waitingForNetwork);
    window.reconnectResult.canAutoRetryPicture = phase === 'live' && canAutoRetryPicture;
    window.reconnectFixture = {
      schedule: scheduleAutoReconnect,
      markLive: markSessionLive,
      cancelAndComeOnline() { cancelAutoReconnect(); online(); },
      online,
      retryNow: retryAutoReconnectNow,
      startVideo() {
        // A successful login supplies a new target after the previous retry budget was exhausted.
        request.current = { mode: 'id', peerId: '123456789' };
        setPhase('live');
        markSessionLive();
      },
      retryPicture: reconnectLiveSession,
      raceNextRetry() { race.current = true; },
    };
  });
  return null;
}

const mount = document.createElement('div');
document.body.append(mount);
createRoot(mount).render(<Fixture />);
