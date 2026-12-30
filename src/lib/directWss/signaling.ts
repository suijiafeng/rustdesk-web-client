import { Buffer } from 'buffer';
import { punchHoleFailureMessage, selectCodecs } from '../../../shared/control.ts';
import { AppError, rendezvousRefusalError } from '../../../shared/errors.ts';
import { ConnTypeValues, decodeRendezvous, encodeRendezvous } from '../../../shared/protos.ts';
import {
  decodeEndpoint,
  encodeEndpoint,
  MAX_CANDIDATES,
  sdpFingerprint,
  tryCandidate,
} from '../../../shared/webrtc.ts';
import { createDisconnectGraceMonitor, monitorWebRtcTransport, readWebRtcRoute, requireDirectRoute } from '../webrtc/connect';
import {
  CandidatePreference, directAnswerSdp, directIceConfiguration, isDirectCandidate, prepareOffer, remoteCandidate, WEBRTC_DIAL_TIMEOUT_MS, type WebRtcDialOptions,
} from '../webrtc/ice';
import { webRtcFailure } from '../webrtc/failure';
import { loginWebRtc, verifiedPeerKey, type ConnectRequest } from '../webrtc/handshake';
import type { NativeConnection } from '../webrtc/session';
import { DataChannelStream } from '../webrtc/stream';

const ICE_UDP_REPEAT_MS = 400;

/**
 * Establishes a browser-to-host WebRTC DataChannel directly through hbbs:21118 (`/ws/id`)
 * using native RendezvousMessage binary protobuf frames — no Node.js signaling gateway required.
 */
export function connectWebRtcDirectWss(
  idWsUrl: string,
  request: ConnectRequest,
  abort: AbortSignal,
  configuration?: RTCConfiguration,
  onFileApprovalPending?: () => void,
  options: WebRtcDialOptions = {},
): Promise<NativeConnection> {
  return new Promise<NativeConnection>((resolve, reject) => {
    if (abort.aborted) {
      reject(new DOMException('Connection cancelled', 'AbortError'));
      return;
    }
    const peerId = (request.peerId ?? '').replace(/\s+/g, '');
    const key = (request.key ?? '').trim();
    const { directOnly = false } = options;
    let signal: WebSocket;
    try {
      signal = new WebSocket(idWsUrl);
    } catch (err) {
      reject(err);
      return;
    }
    signal.binaryType = 'arraybuffer';
    let pc: RTCPeerConnection;
    try {
      pc = new RTCPeerConnection(directOnly ? directIceConfiguration(configuration) : configuration);
    } catch (err) {
      try { signal.close(); } catch { /* ignore */ }
      reject(err);
      return;
    }
    const preference = new CandidatePreference(directOnly ? undefined : options.preferFamily, pc);
    let channel: RTCDataChannel;
    try {
      channel = pc.createDataChannel('bootstrap', { ordered: true });
    } catch (err) {
      try { signal.close(); } catch { /* ignore */ }
      pc.close();
      reject(err);
      return;
    }
    const stream = new DataChannelStream(channel);

    let signalingReady = false;
    let answered = false;
    let checkingAnswer = false;
    let open = false;
    let loggingIn = false;
    let verified = false;
    let settled = false;
    let disposed = false;
    let transport: ReturnType<typeof monitorWebRtcTransport> | undefined;
    let offerFingerprint = '';
    let answerFingerprint = '';
    let peerKey: Uint8Array;
    const localCandidates: string[] = [];
    const remoteCandidates: RTCIceCandidateInit[] = [];
    const retries = new Set<ReturnType<typeof setTimeout>>();
    let localCount = 0;
    let remoteCount = 0;
    let signalChain = Promise.resolve();

    const disconnectGrace = createDisconnectGraceMonitor(pc, () => fail(new Error('WebRTC connection failed')));
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      preference.close();
      disconnectGrace.close();
      transport?.close();
      clearTimeout(timer);
      retries.forEach(clearTimeout);
      retries.clear();
      abort.removeEventListener('abort', cancel);
      if (signal.readyState === WebSocket.OPEN || signal.readyState === WebSocket.CONNECTING) {
        try { signal.close(); } catch { /* ignore */ }
      }
      stream.close();
      pc.close();
    };

    const fail = (error: unknown, fromLogin = false) => {
      if (disposed) return;
      if (!fromLogin && (settled || loggingIn) && (stream.remoteClosed || stream.queuedMessages > 0)) return;
      const err = webRtcFailure(error, { settled, checkingAnswer, loggingIn, verified });
      if (!settled) {
        settled = true;
        reject(err);
      } else {
        stream.fail(err);
      }
      dispose();
    };

    const timer = setTimeout(() => fail(new Error('WebRTC connection timed out')), WEBRTC_DIAL_TIMEOUT_MS);
    const cancel = () => fail(new DOMException('Connection cancelled', 'AbortError'));
    abort.addEventListener('abort', cancel, { once: true });
    if (abort.aborted) {
      cancel();
      return;
    }

    const transmitCandidate = (candidate: string) => {
      if (disposed || verified) return;
      if (signal.readyState !== WebSocket.OPEN || !offerFingerprint) return;
      const packet = new Uint8Array(
        encodeRendezvous({
          ice_candidate: {
            id: peerId,
            session_key: offerFingerprint,
            candidate,
          },
        }),
      );
      signal.send(packet);
      const retry = setTimeout(() => {
        retries.delete(retry);
        if (!disposed && !verified && signal.readyState === WebSocket.OPEN) {
          try { signal.send(packet); } catch { /* ignore */ }
        }
      }, ICE_UDP_REPEAT_MS);
      retries.add(retry);
    };

    const sendCandidate = (candidate: string) => preference.send(candidate, transmitCandidate, fail);
    const beginLogin = async () => {
      if (!answered || !open || loggingIn || disposed) return;
      if (directOnly) {
        await requireDirectRoute(pc);
        if (disposed || loggingIn) return;
      }
      loggingIn = true;
      // loginWebRtc owns the identity and login deadlines from here.
      clearTimeout(timer);
      transport = monitorWebRtcTransport(pc, directOnly, fail);
      void loginWebRtc(
        stream,
        request,
        selectCodecs(request.codecs),
        peerKey,
        answerFingerprint,
        () => {
          verified = true;
          retries.forEach(clearTimeout);
          retries.clear();
          if (signal.readyState === WebSocket.OPEN || signal.readyState === WebSocket.CONNECTING) {
            try { signal.close(); } catch { /* ignore */ }
          }
        },
        onFileApprovalPending,
      ).then(async connection => {
        connection.route = directOnly ? 'webrtc-direct' : await readWebRtcRoute(pc);
        if (disposed) return;
        connection.readTransportRtt = transport?.readRtt;
        settled = true;
        const closeStream = stream.close.bind(stream);
        stream.close = () => {
          closeStream();
          dispose();
        };
        resolve(connection);
      }).catch(err => fail(err, true));
    };

    channel.onopen = () => {
      open = true;
      void beginLogin().catch(fail);
    };
    pc.onconnectionstatechange = pc.oniceconnectionstatechange = () => {
      preference.checkConnection();
      disconnectGrace.check();
    };
    pc.onicecandidate = event => {
      if (!event.candidate || disposed || ++localCount > MAX_CANDIDATES) return;
      try {
        const ice = event.candidate.toJSON();
        if (directOnly && !isDirectCandidate(ice.candidate)) return;
        const candidate = tryCandidate(JSON.stringify(ice));
        if (!candidate) return;
        if (signalingReady) sendCandidate(candidate);
        else localCandidates.push(candidate);
      } catch (err) {
        fail(err);
      }
    };

    const pendingOffer = Promise.resolve().then(() => disposed ? undefined : prepareOffer(pc, options)).catch(fail);
    signal.onopen = () => {
      void (async () => {
        const offer = await pendingOffer;
        if (!offer || disposed) return;
        await pc.setLocalDescription(offer);
        if (disposed) return;
        const encodedOffer = encodeEndpoint({ type: 'offer', sdp: offer.sdp! });
        offerFingerprint = sdpFingerprint(decodeEndpoint(encodedOffer, 'offer').sdp);
        signal.send(
          new Uint8Array(
            encodeRendezvous({
              punch_hole_request: {
                id: peerId,
                licence_key: key,
                nat_type: 0,
                conn_type: request.fileTransfer === true ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN,
                version: '1.5.3',
                webrtc_sdp_offer: encodedOffer,
              },
            }),
          ),
        );
        signalingReady = true;
        localCandidates.splice(0).forEach(sendCandidate);
      })().catch(fail);
    };

    signal.onmessage = event => {
      signalChain = signalChain.then(async () => {
        if (disposed || verified) return;
        if (!(event.data instanceof ArrayBuffer)) {
          throw new AppError('PROTOCOL_INVALID', 'signaling', 'Unexpected non-binary WebRTC signaling frame');
        }
        const incoming = decodeRendezvous(new Uint8Array(event.data));
        const ice = incoming.ice_candidate;
        if (ice && ice.session_key === offerFingerprint && ++remoteCount <= MAX_CANDIDATES) {
          const candidate = remoteCandidate(ice.candidate, directOnly);
          if (candidate) {
            if (answered) await preference.add(pc, candidate);
            else remoteCandidates.push(candidate);
          }
        }
        const response = incoming.punch_hole_response ?? incoming.relay_response;
        if (response && !answered) {
          const refusal =
            String(incoming.punch_hole_response?.other_failure ?? '').trim() ||
            String(incoming.relay_response?.refuse_reason ?? '').trim();
          if (refusal) throw rendezvousRefusalError(refusal, 'signaling');
          if (!response.webrtc_sdp_answer) {
            const punch = incoming.punch_hole_response;
            const hasTarget = Boolean(
              punch?.socket_addr?.length ||
              punch?.socket_addr_v6?.length ||
              punch?.relay_server?.trim() ||
              punch?.pk?.length,
            );
            if (punch && (punch.failure !== undefined || !hasTarget)) {
              throw rendezvousRefusalError(punchHoleFailureMessage(punch), 'signaling');
            }
            throw new Error('This peer or ID server did not offer WebRTC');
          }
          checkingAnswer = true;
          const answer = decodeEndpoint(response.webrtc_sdp_answer, 'answer');
          answerFingerprint = sdpFingerprint(answer.sdp);
          const signedPkB64 = Buffer.from(response.pk ?? []).toString('base64');
          peerKey = verifiedPeerKey(signedPkB64, key, peerId);
          checkingAnswer = false;
          if (directOnly) answer.sdp = directAnswerSdp(answer.sdp);
          await pc.setRemoteDescription(answer);
          answered = true;
          for (const candidate of remoteCandidates.splice(0)) {
            await preference.add(pc, candidate);
          }
          await beginLogin();
        }
      }).catch(fail);
    };

    signal.onerror = async () => {
      await signalChain;
      if (disposed || verified) return;
      if (!answered) fail(new Error('WebRTC signaling unavailable'));
    };
    signal.onclose = async () => {
      await signalChain;
      if (disposed || verified) return;
      if (!answered) fail(new Error('WebRTC signaling closed'));
    };
  });
}
