import { logGatewayIssue } from './errorLog.ts';
import type { RawData, WebSocket } from 'ws';
import { createClientMessageHandler } from './clientMessages.ts';
import { createWebSocketTransport } from './clientTransport.ts';
import { startHostPump } from './hostMessages.ts';
import type { GatewayConfig, SessionContext, SessionState } from './sessionState.ts';
import { GatewayVideoBuffer } from './videoBuffer.ts';
import { createVideoFrameHandler } from './videoFrames.ts';

export type { GatewayConfig } from './sessionState.ts';

// A failing resource must not prevent the rest of a session from being released.
function release(resource?: () => void) {
  try { resource?.(); } catch (error) { logGatewayIssue('session.cleanup', error); }
}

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
    onVideoSent: () => state.metrics?.videoSent(),
    onMediaChange: change => {
      if (change.kind === 'ws' && state.phase === 'live') state.metrics?.fallback();
      video.onMediaChange(change);
    },
  });
  const sendJson = (payload: Record<string, unknown>) => {
    try {
      transport.sendControl(payload);
    } catch (error) {
      logGatewayIssue('session.send', error);
      cleanup(false);
    }
  };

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

  const onPong = () => { outstandingPings = 0; };

  const cleanup = (sendClosedStatus: boolean) => {
    if (state.phase === 'closed') return;
    state.phase = 'closed';
    state.metrics?.close(videoBuffer.droppedFrames);
    clearTimeout(connectDeadline);
    clearInterval(heartbeat);
    ws.off('message', onMessage);
    ws.off('pong', onPong);
    connection.abort();
    release(state.clearDeferredMouseMove);
    release(state.fileWindow?.resume);
    release(state.releaseSession);
    state.releaseSession = undefined;
    release(() => state.cursorPublisher?.clear());
    state.cursorPublisher = undefined;
    state.pendingDelayProbes?.clear();
    state.pendingDelayProbes = undefined;
    release(() => state.mediaPeer?.close('session-closed'));
    state.mediaPeer = undefined;
    release(video.dispose);
    release(() => state.hostConn?.stream.close());
    state.hostConn = null;
    if (sendClosedStatus) {
      sendJson({ type: 'status', state: 'closed', detail: 'disconnected' });
    }
    try {
      transport.close(1000);
    } catch (error) {
      logGatewayIssue('session.close', error);
      ws.terminate();
    }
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

  const handleMessage = createClientMessageHandler({
    ...context,
    config,
    connectionSignal: connection.signal,
    onFileActivity: () => { outstandingPings = 0; },
    clearConnectDeadline: () => clearTimeout(connectDeadline),
    startHostPump: conn => startHostPump(conn, context, video.handleFrame),
  });
  const onMessage = (data: RawData, binary: boolean) => {
    void handleMessage(data, binary).catch(error => {
      logGatewayIssue('session.message', error);
      cleanup(false);
    });
  };

  ws.on('message', onMessage);
  ws.on('pong', onPong);
  ws.on('close', code => {
    if (state.phase !== 'closed' && code !== 1000 && code !== 1001) logGatewayIssue('session.abnormal_close');
    cleanup(false);
  });

  ws.on('error', error => {
    logGatewayIssue('session.socket', error);
    cleanup(false);
  });
  sendJson({ type: 'hello', service: 'rustdesk-web-gateway' });
  return () => cleanup(false);
}
