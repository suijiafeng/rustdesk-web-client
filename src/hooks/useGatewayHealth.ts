import { recordIssue } from '../lib/errorLog';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface GatewayHealth {
  status: 'checking' | 'enabled' | 'disabled' | 'failed';
  refresh: () => void;
  webRtcEnabled?: boolean;
}

export function useGatewayHealth(setAuthRequired: (required: boolean) => void, directWss = false) {
  const [status, setStatus] = useState<GatewayHealth['status']>('checking');
  const [webRtcEnabled, setWebRtcEnabled] = useState(false);
  const pending = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setStatus('checking');
    const timeout = window.setTimeout(() => request.abort(), 5000);
    let httpStatus: number | undefined;
    try {
      const response = await fetch('/api/health', { cache: 'no-store', signal: request.signal });
      if (pending.current !== request) return;
      httpStatus = response.status;
      // Static hosts may serve the SPA entry page for an unknown API path.
      if (directWss && ([403, 404, 405].includes(response.status) ||
          (response.ok && response.headers.get('content-type')?.includes('text/html')))) {
        setAuthRequired(false);
        setWebRtcEnabled(false);
        setStatus('disabled');
        return;
      }
      if (!response.ok) throw new Error('Gateway health request failed');
      const data = await response.json();
      if (pending.current !== request) return;
      if (typeof data?.authRequired === 'boolean') setAuthRequired(data.authRequired);
      if (typeof data?.webRtcEnabled !== 'boolean') throw new Error('Missing WebRTC capability');
      setWebRtcEnabled(data.webRtcEnabled);
      setStatus(data.webRtcEnabled ? 'enabled' : 'disabled');
    } catch (error) {
      if (pending.current === request) {
        void recordIssue(request.signal.aborted ? 'logHealthTimeout' : 'gatewayWebRtcFailed', error, 'error', httpStatus);
        setWebRtcEnabled(false);
        setStatus('failed');
      }
    } finally {
      window.clearTimeout(timeout);
      if (pending.current === request) pending.current = null;
    }
  }, [setAuthRequired, directWss]);

  useEffect(() => {
    void refresh();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [refresh]);

  return { status, refresh, webRtcEnabled };
}
