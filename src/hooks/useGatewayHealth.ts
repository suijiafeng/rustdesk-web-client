import { recordIssue } from '../lib/errorLog';
import { fetchGatewayAuthStatus, fetchGatewayStatus } from '../lib/gatewayAuth';
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

export interface GatewayHealth {
  status: 'checking' | 'enabled' | 'disabled' | 'failed';
  refresh: () => Promise<boolean>;
  authUnknown: boolean;
  webRtcEnabled?: boolean;
  supportsRelayPreference?: boolean;
  supportsFileBinary?: boolean;
  persistentSessionDays?: number;
}

export function useGatewayHealth(
  setAuthRequired: (required: boolean) => void,
  setGatewayAuthenticated: (authenticated: boolean | null, reason: 'rejected' | 'reset') => void,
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

    async function readResponse(): Promise<boolean | undefined> {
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
          if (revision === authRevision.current) {
            setAuthRequired(false);
            setPersistentSessionDays(undefined);
            setGatewayAuthenticated(false, 'reset');
          }
          setHealth({ directWss, status: 'disabled', webRtcEnabled: false, supportsRelayPreference: false, supportsFileBinary: false });
          return;
        }
        if (!response.ok) throw new Error('Gateway health request failed');
        const data = await response.json();
        if (pending.current !== request) return;
        if (typeof data?.webRtcEnabled !== 'boolean') throw new Error('Missing WebRTC capability');
        if (data.authRequired !== undefined && typeof data.authRequired !== 'boolean') {
          throw new Error('Invalid gateway authentication capability');
        }
        let accessConfirmed = false;
        // A sign-in, sign-out or token rejection is newer than this probe.
        if (revision === authRevision.current && data.authRequired !== undefined) {
          setAuthRequired(data.authRequired);
          const auth = data.authRequired ? await fetchGatewayAuthStatus(request.signal).catch(() => null) : null;
          if (pending.current !== request) return;
          if (revision === authRevision.current) {
            if (data.authRequired && !auth) {
              void recordIssue(request.signal.aborted ? 'logHealthTimeout' : 'gatewayAuthCheckFailed', undefined, 'warning');
              setGatewayAuthenticated(null, 'reset');
            } else {
              if (auth) setAuthRequired(auth.authRequired);
              setPersistentSessionDays(auth?.persistentSessionDays);
              setGatewayAuthenticated(auth?.authenticated ?? false, auth?.authRequired ? 'rejected' : 'reset');
              accessConfirmed = !auth?.authRequired || auth.authenticated;
            }
          }
        }
        setHealth({
          directWss,
          status: data.webRtcEnabled ? 'enabled' : 'disabled',
          webRtcEnabled: data.webRtcEnabled,
          supportsRelayPreference: data.supportsRelayPreference === true,
          supportsFileBinary: data.supportsFileBinary === true,
        });
        return accessConfirmed;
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

  async function refresh() {
    startChecking();
    return (await probe()) === true;
  }

  const { status, webRtcEnabled, supportsRelayPreference, supportsFileBinary } = health;
  return { status, refresh, webRtcEnabled, supportsRelayPreference, supportsFileBinary, persistentSessionDays };
}
