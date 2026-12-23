import { errorPayload } from '../shared/errors.ts';
import { createSharedVideoPipeline } from '../shared/hostSession.ts';
import type { MediaChange } from './clientTransport.ts';
import type { ConnectedHost } from './rustdeskClient.ts';
import type { SessionContext } from './sessionState.ts';
import type { EncodedVideo } from '../shared/video.ts';

export interface VideoFrameHandler {
  handleFrame: (conn: ConnectedHost, vf: EncodedVideo) => void;
  onMediaChange: (change: MediaChange) => void;
  dispose: () => void;
}

export function createVideoFrameHandler(context: SessionContext): VideoFrameHandler {
  const { state, transport, videoBuffer, sendJson, cleanup } = context;
  const pipeline = createSharedVideoPipeline<ConnectedHost>({
    state,
    videoBuffer,
    getQueuedBytes: () => transport.getVideoQueuedBytes(),
    isLive: (conn) => state.phase === 'live' && state.hostConn === conn,
    sendJson,
    sendBinary: (packet, isKey = false) => transport.sendVideo(packet, isKey),
    ignoreAckErrors: true,
    onSendError: (conn, err) => {
      if (state.phase === 'live' && state.hostConn === conn) {
        sendJson({ type: 'status', state: 'error', ...errorPayload(err) });
        cleanup(false);
      }
    },
  });
  return {
    handleFrame: pipeline.handleFrame,
    dispose: pipeline.dispose,
    onMediaChange(change) {
      if (change.kind === 'ws') state.mediaPeer = undefined;
      if (state.phase !== 'live') return;
      sendJson({ type: 'mediaTransport', ...change });
      if (state.hostConn && !state.hostConn.fileTransferSession) pipeline.switchTransport(state.hostConn);
    },
  };
}
