import { AppError, asAppError, readErrorPayload } from '../../../shared/errors';
import { selectCodecs } from '../../../shared/control.ts';
import { decodeEndpoint, encodeEndpoint, MAX_CANDIDATES, sdpFingerprint } from '../../../shared/webrtc';
import { loginWebRtc, verifiedPeerKey, type ConnectRequest } from './handshake';
import {
  DIRECT_CANDIDATE_TYPES, directAnswerSdp, directIceConfiguration, isDirectCandidate, remoteCandidate, type WebRtcDialOptions,
} from './ice';
import { webRtcFailure } from './failure';
import { DataChannelStream } from './stream';
import type { NativeConnection } from './session';
import type { KnownWebRtcRoute } from '../protocol';

const ROUTE_STATS_TIMEOUT_MS = 300;
export const WEBRTC_DISCONNECTED_GRACE_MS = 2500;
const SAFE_ERROR_NAMES = new Set([
  'Error', 'EvalError', 'TypeError', 'SyntaxError', 'RangeError', 'OperationError',
  'InvalidStateError', 'InvalidAccessError', 'NotSupportedError', 'NotAllowedError', 'NetworkError', 'SecurityError',
]);

interface CandidatePairStat {
  localCandidateId: string;
  remoteCandidateId: string;
  currentRoundTripTime?: number;
}

function findSelectedCandidatePair(stats: RTCStatsReport): CandidatePairStat | undefined {
  let selectedId: string | undefined;
  let nominatedPair: CandidatePairStat | undefined;
  let multipleNominations = false;
  stats.forEach(report => {
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      selectedId = report.selectedCandidatePairId;
    } else if (report.type === 'candidate-pair' && report.nominated && report.state === 'succeeded') {
      if (nominatedPair) multipleNominations = true;
      nominatedPair = report;
    }
  });
  // Never infer a direct connection from an old nomination during an ICE switch.
  if (selectedId) return stats.get(selectedId);
  return multipleNominations ? undefined : nominatedPair;
}

async function readSelectedTransport(
  pc: Pick<RTCPeerConnection, 'getStats'>,
  timeoutMs: number,
): Promise<{ route?: KnownWebRtcRoute; rttSeconds?: number } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const stats = await Promise.race([pc.getStats(), timeout]);
    if (!stats) return null;

    const selected = findSelectedCandidatePair(stats);
    if (!selected) return null;

    const local = stats.get(selected.localCandidateId)?.candidateType;
    const remote = stats.get(selected.remoteCandidateId)?.candidateType;
    const route = local === 'relay' || remote === 'relay' ? 'webrtc-relay'
      : DIRECT_CANDIDATE_TYPES.has(local) && DIRECT_CANDIDATE_TYPES.has(remote) ? 'webrtc-direct' : undefined;
    return { route, rttSeconds: selected.currentRoundTripTime };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function readWebRtcRoute(
  pc: Pick<RTCPeerConnection, 'getStats'>,
  timeoutMs = ROUTE_STATS_TIMEOUT_MS,
): Promise<NativeConnection['route']> {
  return (await readSelectedTransport(pc, timeoutMs))?.route ?? 'webrtc';
}

export async function requireDirectRoute(pc: RTCPeerConnection): Promise<void> {
  if (await readWebRtcRoute(pc) !== 'webrtc-direct') {
    throw new AppError('WEBRTC_DIRECT_UNAVAILABLE', 'transport', 'Could not confirm a direct WebRTC connection.');
  }
}

export async function readWebRtcTransportRtt(
  pc: Pick<RTCPeerConnection, 'getStats'>,
  timeoutMs = ROUTE_STATS_TIMEOUT_MS,
  onRoute?: (route: KnownWebRtcRoute) => void,
): Promise<number | null> {
  const transport = await readSelectedTransport(pc, timeoutMs);
  if (transport?.route) onRoute?.(transport.route);
  const seconds = transport?.rttSeconds;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? Math.max(1, Math.round(seconds * 1000)) : null;
}

export function monitorWebRtcTransport(pc: RTCPeerConnection, directOnly: boolean, fail: (error: AppError) => void) {
  let active = true;
  const rejectRelay = () => fail(new AppError('WEBRTC_DIRECT_UNAVAILABLE', 'session', 'WebRTC switched to a relay.'));
  // File transfers do not poll stats. Watch ICE changes directly where supported.
  const ice = directOnly ? pc.sctp?.transport.iceTransport : undefined;
  const checkPair = () => {
    let pair: RTCIceCandidatePair | null;
    try { pair = ice?.getSelectedCandidatePair?.() ?? null; }
    catch { return; } // Some browsers do not expose the selected pair.
    if (active && (pair?.local.type === 'relay' || pair?.remote.type === 'relay')) rejectRelay();
  };
  ice?.addEventListener('selectedcandidatepairchange', checkPair);
  const readRtt: NonNullable<NativeConnection['readTransportRtt']> = onRoute => {
    if (!active) return Promise.resolve(null);
    return readWebRtcTransportRtt(pc, ROUTE_STATS_TIMEOUT_MS, route => {
      if (!active) return;
      if (directOnly && route === 'webrtc-relay') rejectRelay();
      else onRoute?.(route);
    });
  };
  return {
    readRtt,
    close() {
      active = false;
      ice?.removeEventListener('selectedcandidatepairchange', checkPair);
    },
  };
}

export function createDisconnectGraceMonitor(
  pc: Pick<RTCPeerConnection, 'connectionState' | 'iceConnectionState'>,
  onFail: () => void,
  graceMs = WEBRTC_DISCONNECTED_GRACE_MS,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const isRecovered = () => {
    const connBad = pc.connectionState === 'disconnected' || pc.connectionState === 'failed' || pc.connectionState === 'connecting';
    const iceBad = pc.iceConnectionState === 'disconnected' || pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'checking';
    const connOk = pc.connectionState === 'connected';
    const iceOk = pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed';
    return !connBad && !iceBad && (connOk || iceOk);
  };
  const check = () => {
    if (closed) return;
    if (pc.connectionState === 'failed' || pc.iceConnectionState === 'failed') {
      clear();
      onFail();
      return;
    }
    if (pc.connectionState === 'closed' || pc.iceConnectionState === 'closed') {
      clear();
      return;
    }
    if (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected') {
      if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          if (!closed && pc.connectionState !== 'closed' && pc.iceConnectionState !== 'closed' && !isRecovered()) {
            onFail();
          }
        }, graceMs);
      }
      return;
    }
    if (isRecovered()) {
      clear();
    }
  };
  return {
    check,
    clear,
    close() {
      closed = true;
      clear();
    },
  };
}

export function connectWebRtc(
  url: string,
  request: ConnectRequest,
  abort: AbortSignal,
  configuration?: RTCConfiguration,
  onFileApprovalPending?: () => void,
  { directOnly = false, timeoutMs = 12_000, gatheringCompleteGraceMs }: WebRtcDialOptions = {},
) {
  return new Promise<Awaited<ReturnType<typeof loginWebRtc>>>((resolve, reject) => {
    const pc = new RTCPeerConnection(directOnly ? directIceConfiguration(configuration) : configuration);
    const channel = pc.createDataChannel('bootstrap', { ordered: true });
    const stream = new DataChannelStream(channel);
    const signalUrl = new URL(url);
    signalUrl.pathname = signalUrl.pathname.replace(/\/$/, '') + '/webrtc';
    const signal = new WebSocket(signalUrl);
    let signalingReady = false;
    let answered = false;
    let open = false;
    let loggingIn = false;
    let verified = false;
    let settled = false;
    let disposed = false;
    let transport: ReturnType<typeof monitorWebRtcTransport> | undefined;
    let fingerprint = '';
    let peerKey: Uint8Array;
    const localCandidates: string[] = [];
    const remoteCandidates: RTCIceCandidateInit[] = [];
    let localCount = 0;
    let localSent = 0;
    let remoteCount = 0;
    let remoteApplied = 0;
    let phase = 'opening signaling';
    let signalServerError = false;
    let signalTransportError = false;
    let signalCloseCode: number | undefined;
    let signalChain = Promise.resolve();
    const diagnosticError = (error: unknown) => {
      const iceConnected = pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed' || pc.connectionState === 'connected';
      const stage = settled ? 'session' : loggingIn ? (verified ? 'host login' : 'peer identity')
        : answered ? (iceConnected ? 'data channel' : 'ICE') : phase;
      const source = error instanceof Error || error instanceof DOMException ? error : null;
      const errorClass = source && SAFE_ERROR_NAMES.has(source.name) ? source.name : 'Error';
      const context = [
        `stage=${stage}`, `local candidates gathered/sent=${localCount}/${localSent}`,
        `remote candidates received/applied=${remoteCount}/${remoteApplied}`,
        `ICE=${pc.iceConnectionState}`, `gathering=${pc.iceGatheringState}`,
        `PC=${pc.connectionState}`, `data channel=${channel.readyState}`,
        `signaling=${['connecting', 'open', 'closing', 'closed'][signal.readyState] ?? 'unknown'}`,
        `error class=${errorClass}`,
      ];
      if (signalServerError) context.push('signaling server error received');
      if (signalTransportError) context.push('signaling transport error');
      if (signalCloseCode !== undefined) context.push(`signaling close code=${signalCloseCode}`);
      return webRtcFailure(error, {
        settled, checkingAnswer: phase === 'answer identity', loggingIn, verified,
      }, { stage, context });
    };
    const timer = setTimeout(() => fail(new Error('WebRTC connection timed out')), timeoutMs);
    let gatheringGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const clearGatheringGrace = () => {
      if (gatheringGraceTimer !== undefined) {
        clearTimeout(gatheringGraceTimer);
        gatheringGraceTimer = undefined;
      }
    };
    const armGatheringGrace = () => {
      if (!gatheringCompleteGraceMs || gatheringGraceTimer !== undefined || disposed || open || loggingIn || !answered) return;
      if (pc.iceGatheringState !== 'complete') return;
      gatheringGraceTimer = setTimeout(() => {
        gatheringGraceTimer = undefined;
        if (!disposed && !open && !loggingIn) fail(new Error('WebRTC connection timed out'));
      }, gatheringCompleteGraceMs);
    };
    const disconnectGrace = createDisconnectGraceMonitor(pc, () => fail(new Error('WebRTC connection failed')));
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      disconnectGrace.close();
      transport?.close();
      clearTimeout(timer);
      clearGatheringGrace();
      abort.removeEventListener('abort', cancel);
      signal.close();
      stream.close();
      pc.close();
    };
    const fail = (error: unknown) => {
      if (disposed) return;
      const diagnostic = diagnosticError(error);
      if (!settled) { settled = true; reject(diagnostic); }
      else stream.fail(diagnostic);
      dispose();
    };
    const cancel = () => fail(new DOMException('Connection cancelled', 'AbortError'));
    abort.addEventListener('abort', cancel, { once: true });
    if (abort.aborted) { cancel(); return; }
    const sendCandidate = (candidate: string) => {
      if (signal.readyState === WebSocket.OPEN) {
        signal.send(JSON.stringify({ type: 'candidate', candidate }));
        localSent++;
      }
    };
    const beginLogin = async () => {
      if (!answered || !open || loggingIn || disposed) return;
      if (directOnly) {
        await requireDirectRoute(pc);
        if (disposed || loggingIn) return;
      }
      loggingIn = true;
      // loginWebRtc owns the identity and login deadlines from here.
      clearTimeout(timer);
      clearGatheringGrace();
      transport = monitorWebRtcTransport(pc, directOnly, fail);
      void loginWebRtc(stream, request, selectCodecs(request.codecs), peerKey, fingerprint, () => {
        verified = true;
        signal.close();
      }, onFileApprovalPending).then(async connection => {
        connection.route = directOnly ? 'webrtc-direct' : await readWebRtcRoute(pc);
        if (disposed) return;
        connection.readTransportRtt = transport?.readRtt;
        settled = true;
        // Session cleanup owns the peer connection as well as the data channel.
        const closeStream = stream.close.bind(stream);
        stream.close = () => { closeStream(); dispose(); };
        resolve(connection);
      }).catch(fail);
    };
    channel.onopen = () => { open = true; clearGatheringGrace(); void beginLogin().catch(fail); };
    pc.onconnectionstatechange = () => disconnectGrace.check();
    pc.oniceconnectionstatechange = () => disconnectGrace.check();
    pc.onicegatheringstatechange = () => armGatheringGrace();
    pc.onicecandidate = event => {
      if (!event.candidate || disposed || ++localCount > MAX_CANDIDATES) return;
      try {
        const ice = event.candidate.toJSON();
        if (directOnly && !isDirectCandidate(ice.candidate)) return;
        const candidate = JSON.stringify(ice);
        if (signalingReady) sendCandidate(candidate);
        else localCandidates.push(candidate);
      } catch (error) { fail(error); }
    };
    signal.onopen = () => {
      phase = 'creating offer';
      void (async () => {
        const offer = await pc.createOffer();
        if (disposed) return;
        await pc.setLocalDescription(offer);
        if (disposed) return;
        signal.send(JSON.stringify({ type: 'offer', offer: encodeEndpoint({ type: 'offer', sdp: offer.sdp! }),
          peerId: request.peerId!.replace(/\s/g, ''), idServer: request.idServer,
          key: request.key ?? '', token: request.token ?? '', ...(request.fileTransfer && { fileTransfer: true }) }));
        phase = 'waiting answer';
      })().catch(fail);
    };
    signal.onmessage = event => {
      signalChain = signalChain.then(async () => {
        if (disposed || verified) return;
        const message = JSON.parse(event.data);
        if (message.type === 'error') {
          signalServerError = true;
          if (answered) return;
          const payload = readErrorPayload(message);
          if (payload) throw asAppError(payload);
          if (message.message) throw asAppError(message.message, 'signaling');
          throw new AppError('UNKNOWN', 'signaling', 'WebRTC signaling failed');
        }
        if (message.type === 'ready') {
          signalingReady = true;
          localCandidates.splice(0).forEach(sendCandidate);
        } else if (message.type === 'answer' && !answered) {
          phase = 'answer identity';
          const answer = decodeEndpoint(message.answer, 'answer');
          fingerprint = sdpFingerprint(answer.sdp);
          peerKey = verifiedPeerKey(message.signedPk, request.key ?? '', request.peerId!.replace(/\s/g, ''));
          phase = 'applying answer';
          if (directOnly) answer.sdp = directAnswerSdp(answer.sdp);
          await pc.setRemoteDescription(answer);
          answered = true;
          armGatheringGrace();
          for (const candidate of remoteCandidates.splice(0)) {
            await pc.addIceCandidate(candidate);
            remoteApplied++;
          }
          await beginLogin();
        } else if (message.type === 'candidate' && ++remoteCount <= MAX_CANDIDATES) {
          const candidate = remoteCandidate(message.candidate, directOnly);
          if (!candidate) return;
          if (answered) {
            await pc.addIceCandidate(candidate);
            remoteApplied++;
          }
          else remoteCandidates.push(candidate);
        }
      }).catch(fail);
    };
    signal.onerror = () => {
      if (disposed || verified) return;
      signalTransportError = true;
      if (!answered) fail(new Error('WebRTC signaling unavailable'));
    };
    // Some ID servers close the signaling TCP stream after the answer. Allow gathered ICE to finish.
    signal.onclose = event => {
      if (disposed || verified) return;
      signalCloseCode = event.code;
      if (!answered) fail(new Error('WebRTC signaling closed'));
    };
  });
}
