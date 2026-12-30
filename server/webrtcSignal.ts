import { logGatewayIssue } from './errorLog.ts';
import { AppError, errorPayload, rendezvousRefusalError } from '../shared/errors.ts';
import { isValidKeyInput } from '../shared/connectionInput.ts';
import { parseServerEndpoint } from '../shared/serverAddress.ts';
import type { RawData, WebSocket } from 'ws';
import type { GatewayAdmission } from './admission.ts';
import { checkPort, RENDEZVOUS_PORT, authenticateGateway } from './auth.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { punchHoleFailureMessage } from '../shared/control.ts';
import { startRendezvous, UnexpectedKeyExchangeError } from './handshake.ts';
import { ConnTypeValues, encodeRendezvous } from '../shared/protos.ts';
import { decodeEndpoint, encodeEndpoint, MAX_CANDIDATES, sdpFingerprint, tryCandidate } from '../shared/webrtc.ts';

const offerFields = new Set(['type', 'peerId', 'idServer', 'key', 'offer', 'fileTransfer', 'token']);

// This endpoint only forwards signaling. Passwords, media and control stay in the browser.
export function serveWebRtcSignal(
  ws: WebSocket,
  token: string,
  admission?: GatewayAdmission,
  cookieAuthenticated = false,
): () => void {
  let state: 'waiting' | 'dialing' | 'retrying' | 'ready' | 'closed' = 'waiting';
  const connection = new AbortController();
  let stream: EncryptedFramedStream | null = null;
  let peerId = '';
  let sessionKey = '';
  let sentCandidates = 0;
  // Replay is possible only until the first answer on a keyed, unverified connection.
  let candidates: Uint8Array[] | undefined;
  let receivedCandidates = 0;
  const retries = new Set<ReturnType<typeof setTimeout>>();
  const send = (value: object) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(value));
  };
  const detachStream = () => {
    retries.forEach(clearTimeout);
    retries.clear();
    const previous = stream;
    stream = null;
    try { previous?.close(); } catch (error) { logGatewayIssue('webrtc.stream_close', error); }
  };
  const close = () => {
    if (state === 'closed') return;
    state = 'closed';
    ws.off('message', onMessage);
    connection.abort();
    clearTimeout(deadline);
    detachStream();
    candidates = undefined;
    try {
      if (ws.readyState === ws.OPEN) ws.close();
    } catch (error) {
      logGatewayIssue('webrtc.close', error);
      ws.terminate();
    }
  };
  const fail = (error: unknown) => {
    if (state === 'closed') return;
    try {
      const payload = errorPayload(error, 'signaling');
      logGatewayIssue('webrtc.signaling', payload);
      send({ type: 'error', message: error instanceof Error ? error.message : 'WebRTC signaling failed', ...payload });
    } catch (sendError) {
      logGatewayIssue('webrtc.send', sendError);
    } finally {
      close();
    }
  };
  const sendCandidate = async (target: EncryptedFramedStream, packet: Uint8Array, repeat = true) => {
    if (target !== stream || state !== 'ready') return;
    try {
      await target.sendRaw(packet);
    } catch (error) {
      if (target === stream) fail(error);
      return;
    }
    if (!repeat || target !== stream || state !== 'ready') return;
    // The hbbs → controlled-device hop is normally UDP. Repeat once on this connection only.
    const retry = setTimeout(() => {
      retries.delete(retry);
      void sendCandidate(target, packet, false);
    }, 400);
    retries.add(retry);
  };
  const deadline = setTimeout(() => fail(new Error('WebRTC signaling timed out')), 20_000);
  deadline.unref?.();
  ws.on('close', close);
  ws.on('error', error => { logGatewayIssue('webrtc.socket', error); close(); });
  const onMessage = (data: RawData, binary: boolean) => {
    void (async () => {
      if (state === 'closed') return;
      if (binary || Buffer.byteLength(data as Buffer) > 48 * 1024) {
        throw new AppError('INVALID_REQUEST', 'input', 'Invalid signaling message');
      }
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(data.toString());
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error();
      } catch {
        throw new AppError('INVALID_REQUEST', 'input', 'Invalid signaling message');
      }
      if (state === 'waiting') {
        if (message.type !== 'offer') throw new AppError('INVALID_REQUEST', 'input', 'Send a WebRTC offer first');
        authenticateGateway(token, message.token, admission, cookieAuthenticated);
        const idServer = parseServerEndpoint(message.idServer);
        if (Object.keys(message).some(key => !offerFields.has(key)) ||
            typeof message.peerId !== 'string' || !/^\d{6,16}$/.test(message.peerId) ||
            !idServer ||
            !isValidKeyInput(message.key) || message.key !== message.key.trim() || typeof message.offer !== 'string' ||
            (message.fileTransfer !== undefined && typeof message.fileTransfer !== 'boolean')) {
          throw new AppError('INVALID_REQUEST', 'input', 'Invalid signaling parameters.');
        }
        let offer: string;
        try {
          const description = decodeEndpoint(message.offer, 'offer');
          sessionKey = sdpFingerprint(description.sdp);
          // Forward only the protocol fields, without extra JSON properties or inline candidates.
          offer = encodeEndpoint(description);
        } catch {
          throw new AppError('INVALID_REQUEST', 'input', 'Invalid WebRTC offer.');
        }
        peerId = message.peerId;
        state = 'dialing';
        const dial = checkPort(idServer, RENDEZVOUS_PORT);
        const rendezvousCacheKey = `${dial.host}:${dial.port}`;
        const serverKey = message.key.trim();
        const dialSignaling = async (retry: boolean): Promise<void> => {
          const connected = await EncryptedFramedStream.connect(dial.host, dial.port, 5_000, { signal: connection.signal });
          if (connection.signal.aborted) { connected.close(); return; }
          stream = connected;
          const rendezvous = await startRendezvous(connected, serverKey, rendezvousCacheKey, retry);
          if (connection.signal.aborted) return;
          await connected.sendRaw(encodeRendezvous({ punch_hole_request: {
            id: peerId, licence_key: serverKey, nat_type: 0,
            conn_type: message.fileTransfer === true ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN,
            version: '1.5.3', webrtc_sdp_offer: offer,
          } }));
          if (connection.signal.aborted) return;
          state = 'ready';
          if (retry) {
            for (const packet of candidates ?? []) void sendCandidate(connected, packet);
            candidates = undefined;
          } else {
            if (serverKey && !rendezvous.secured) candidates = [];
            send({ type: 'ready' });
          }
          while (state === 'ready') {
            const incoming = await rendezvous.next(15_000, connection.signal);
            if (connected !== stream) return;
            const ice = incoming.ice_candidate;
            if (ice && ice.session_key === sessionKey && receivedCandidates++ < MAX_CANDIDATES) {
              const candidate = tryCandidate(ice.candidate);
              if (candidate) send({ type: 'candidate', candidate });
            }
            const answer = incoming.punch_hole_response ?? incoming.relay_response;
            if (answer) {
              const refusal = String(incoming.punch_hole_response?.other_failure ?? '').trim()
                || String(incoming.relay_response?.refuse_reason ?? '').trim();
              if (refusal) throw rendezvousRefusalError(refusal, 'signaling');
              if (!answer.webrtc_sdp_answer) {
                if (incoming.punch_hole_response && (incoming.punch_hole_response.failure !== undefined ||
                    (!answer.socket_addr?.length && !answer.socket_addr_v6?.length))) {
                  throw rendezvousRefusalError(punchHoleFailureMessage(incoming.punch_hole_response), 'signaling');
                }
                throw new Error('This peer or ID server did not offer WebRTC');
              }
              decodeEndpoint(answer.webrtc_sdp_answer, 'answer');
              candidates = undefined;
              send({ type: 'answer', answer: answer.webrtc_sdp_answer,
                signedPk: Buffer.from(answer.pk ?? []).toString('base64') });
            }
          }
        };
        try {
          await dialSignaling(false);
        } catch (error) {
          if (!(error instanceof UnexpectedKeyExchangeError) || !candidates || connection.signal.aborted) throw error;
          state = 'retrying';
          detachStream();
          await dialSignaling(true);
        }
        return;
      }
      if ((state !== 'ready' && state !== 'retrying') || message.type !== 'candidate' || ++sentCandidates > MAX_CANDIDATES) {
        throw new AppError('INVALID_REQUEST', 'input', 'Unexpected ICE candidate');
      }
      if (Object.keys(message).some(key => key !== 'type' && key !== 'candidate')) {
        throw new AppError('INVALID_REQUEST', 'input', 'Unexpected ICE fields.');
      }
      const candidate = tryCandidate(message.candidate);
      if (!candidate) {
        send({ type: 'candidateRejected', code: 'INVALID_REQUEST', stage: 'input' });
        return;
      }
      const packet = encodeRendezvous({ ice_candidate: { id: peerId, session_key: sessionKey, candidate } });
      candidates?.push(packet);
      if (state === 'ready' && stream) await sendCandidate(stream, packet);
    })().catch(fail);
  };
  ws.on('message', onMessage);
  return close;
}
