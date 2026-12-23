import { recordIssue } from '../lib/errorLog';
import { fetchGatewayAuthStatus, fetchGatewayStatus } from '../lib/gatewayAuth';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export interface GatewayHealth {
  status: 'checking' | 'enabled' | 'disabled' | 'failed';
  refresh: () => void;
  webRtcEnabled?: boolean;
  supportsRelayPreference?: boolean;
  supportsFileBinary?: boolean;
  persistentSessionDays?: number;
}

export function useGatewayHealth(
  setAuthRequired: (required: boolean) => void,
  setGatewayAuthenticated: (authenticated: boolean, reason: 'rejected' | 'reset') => void,
  authRevision: RefObject<number>,
  directWss = false,
) {
  const [health, setHealth] = useState({
    directWss, status: 'checking' as GatewayHealth['status'], webRtcEnabled: false, supportsRelayPreference: false, supportsFileBinary: false,
  });
  const [persistentSessionDays, setPersistentSessionDays] = useState<number | undefined>(undefined);
  const pending = useRef<AbortController | null>(null);

  function startChecking() {
    setHealth(previous => ({ ...previous, directWss, status: 'checking', supportsRelayPreference: false, supportsFileBinary: false }));
  }
  if (health.directWss !== directWss) startChecking();

  const probe = useCallback(() => {
    pending.current?.abort();
    const initial = window.__rdStartupHealth;
    delete window.__rdStartupHealth;
    let request = initial?.controller ?? new AbortController();
    pending.current = request;
    const revision = authRevision.current;
    let timeout: number | undefined;
    return readResponse().finally(() => {
      window.clearTimeout(timeout);
      if (pending.current === request) pending.current = null;
    });

    async function readResponse(): Promise<void> {
      let httpStatus: number | undefined;
      try {
        const startup = await initial?.response;
        if (startup === null || pending.current !== request) return;
        // The bootstrap deadline can abort its controller while we await the headers.
        if (initial && !startup) {
          request = new AbortController();
          pending.current = request;
        }
        timeout = window.setTimeout(() => request.abort(), 5000);
        const response = startup ?? await fetchGatewayStatus('/api/health', request.signal);
        if (pending.current !== request || (!startup && initial?.redirectIfStale?.(response))) return;
        httpStatus = response.status;
        // Static hosts may serve the SPA entry page for an unknown API path.
        if (directWss && ([403, 404, 405].includes(response.status) ||
            (response.ok && response.headers.get('content-type')?.includes('text/html')))) {
          setAuthRequired(false);
          setPersistentSessionDays(undefined);
          if (revision === authRevision.current) setGatewayAuthenticated(false, 'reset');
          setHealth({ directWss, status: 'disabled', webRtcEnabled: false, supportsRelayPreference: false, supportsFileBinary: false });
          return;
        }
        if (!response.ok) throw new Error('Gateway health request failed');
        const data = await response.json();
        if (pending.current !== request) return;
        const authRequired = typeof data?.authRequired === 'boolean' ? data.authRequired : false;
        if (typeof data?.authRequired === 'boolean') setAuthRequired(authRequired);
        if (typeof data?.webRtcEnabled !== 'boolean') throw new Error('Missing WebRTC capability');
        if (authRequired) {
          const auth = await fetchGatewayAuthStatus(request.signal).catch(() => null);
          if (pending.current !== request) return;
          // A sign-in, sign-out or token rejection is newer than this probe.
          if (revision === authRevision.current) {
            if (auth) setAuthRequired(auth.authRequired);
            setPersistentSessionDays(auth?.persistentSessionDays);
            setGatewayAuthenticated(auth?.authenticated ?? false, auth?.authRequired ? 'rejected' : 'reset');
          }
        } else if (revision === authRevision.current) {
          // A public gateway does not prove that the browser has a session cookie.
          setPersistentSessionDays(undefined);
          setGatewayAuthenticated(false, 'reset');
        }
        setHealth({
          directWss,
          status: data.webRtcEnabled ? 'enabled' : 'disabled',
          webRtcEnabled: data.webRtcEnabled,
          supportsRelayPreference: data.supportsRelayPreference === true,
          supportsFileBinary: data.supportsFileBinary === true,
        });
      } catch (error) {
        if (pending.current === request) {
          void recordIssue(request.signal.aborted ? 'logHealthTimeout' : 'gatewayWebRtcFailed', error, 'error', httpStatus);
          setHealth({ directWss, status: 'failed', webRtcEnabled: false, supportsRelayPreference: false, supportsFileBinary: false });
        }
      }
    }
  }, [setAuthRequired, setGatewayAuthenticated, authRevision, directWss]);

  useEffect(() => {
    void probe();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [probe]);

  function refresh() {
    startChecking();
    return probe();
  }

  const { status, webRtcEnabled, supportsRelayPreference, supportsFileBinary } = health;
  return { status, refresh, webRtcEnabled, supportsRelayPreference, supportsFileBinary, persistentSessionDays };
}
