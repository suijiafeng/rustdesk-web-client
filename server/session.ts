import { logGatewayIssue } from './errorLog.ts';
import type { WebSocket } from 'ws';
import { buildRefreshVideoMessage } from '../shared/control.ts';
import { encodeMessage } from '../shared/protos.ts';
import { createClientMessageHandler } from './clientMessages.ts';
import { createWebSocketTransport } from './clientTransport.ts';
import { startHostPump } from './hostMessages.ts';
import type { GatewayConfig, SessionContext, SessionState } from './sessionState.ts';
import { GatewayVideoBuffer } from './videoBuffer.ts';
import { createVideoFrameHandler } from './videoFrames.ts';

export type { GatewayConfig } from './sessionState.ts';

export function serveSocket(ws: WebSocket, config: GatewayConfig): () => void {
  const state: SessionState = {
    phase: 'awaiting-connect',
    resolutionDisplay: 0,
    sizes: [],
    hostConn: null,
    sessionCodecs: undefined,
    preferredCodec: undefined,
    trueColor: false,
    privacyImpl: '',
    audioRequested: false,
    audioAllowed: true,
    audioFormat: null,
    currentSize: { width: 0, height: 0 },
  };
  const connection = new AbortController();
  const connectDeadline = setTimeout(() => {
    logGatewayIssue('session.connect_timeout');
    cleanup(false);
    ws.terminate();
  }, 15_000);
  connectDeadline.unref();
  const videoBuffer = new GatewayVideoBuffer();

  let outstandingPings = 0;

  const transport = createWebSocketTransport(ws, {
    onMediaFallback: reason => {
      state.mediaPeer = undefined;
      if (state.phase !== 'live') return;
      sendJson({ type: 'mediaTransport', kind: 'ws', reason });
      if (state.hostConn && !state.hostConn.fileTransferSession) {
        void state.hostConn.stream.sendRaw(encodeMessage(buildRefreshVideoMessage()))
          .catch(error => logGatewayIssue('gateway_webrtc.fallback_refresh', error));
      }
    },
  });
  const sendJson = (payload: Record<string, unknown>) => transport.sendControl(payload);

  // WebSocket protocol-level heartbeat keeps Cloud Run / Nginx / Cloudflare proxies from dropping idle sessions
  const heartbeat = setInterval(() => {
    if (state.phase === 'closed' || ws.readyState !== ws.OPEN) {
      clearInterval(heartbeat);
      return;
    }
    // Allow one delayed pong on busy file sockets. Local writes alone never prove liveness.
    const limit = state.hostConn?.fileTransferSession ? 2 : 1;
    if (outstandingPings >= limit) {
      logGatewayIssue('session.heartbeat_timeout');
      cleanup(false);
      ws.terminate();
      return;
    }
    outstandingPings++;
    try {
      ws.ping();
    } catch (error) {
      logGatewayIssue('session.ping', error);
      cleanup(false);
      ws.terminate();
    }
  }, 25_000);
  heartbeat.unref?.();

  ws.on('pong', () => {
    outstandingPings = 0;
  });

  const cleanup = (sendClosedStatus: boolean) => {
    if (state.phase === 'closed') return;
    state.phase = 'closed';
    state.clearDeferredMouseMove?.();
    state.fileWindow?.resume();
    state.releaseSession?.();
    state.releaseSession = undefined;
    state.cursorPublisher?.clear();
    state.cursorPublisher = undefined;
    state.pendingDelayProbes?.clear();
    state.pendingDelayProbes = undefined;
    state.mediaPeer?.close('session-closed');
    state.mediaPeer = undefined;
    clearTimeout(connectDeadline);
    connection.abort();
    clearInterval(heartbeat);
    video.dispose();
    if (state.hostConn) {
      state.hostConn.stream.close();
      state.hostConn = null;
    }
    if (sendClosedStatus) {
      sendJson({ type: 'status', state: 'closed', detail: 'disconnected' });
    }
    transport.close(1000);
  };

  const context: SessionContext = {
    state,
    transport,
    videoBuffer,
    mediaWebRtcEnabled: Boolean(config.mediaWebRtc?.enabled),
    buildMediaIceServers: config.buildMediaIceServers,
    sendJson,
    cleanup,
  };
  const video = createVideoFrameHandler(context);

  // Initial hello message per spec §4.3
  sendJson({ type: 'hello', service: 'rustdesk-web-gateway' });

  ws.on('message', createClientMessageHandler({
    ...context,
    config,
    connectionSignal: connection.signal,
    onFileActivity: () => { outstandingPings = 0; },
    clearConnectDeadline: () => clearTimeout(connectDeadline),
    startHostPump: conn => startHostPump(conn, context, video.handleFrame),
  }));

  ws.on('close', code => {
    if (state.phase !== 'closed' && code !== 1000 && code !== 1001) logGatewayIssue('session.abnormal_close');
    cleanup(false);
  });

  ws.on('error', error => {
    logGatewayIssue('session.socket', error);
    cleanup(false);
  });
  return () => cleanup(false);
}
