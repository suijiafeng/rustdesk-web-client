import { AppError, asAppError, mayFallbackFromWebRtc, readErrorPayload } from '../../../shared/errors';
import { SAFE_FAILURE_REASONS } from '../../../shared/logFailure';
import { HostRefusalError } from '../../../shared/hostHandshake.ts';

interface NegotiationState {
  settled: boolean;
  checkingAnswer: boolean;
  loggingIn: boolean;
  verified: boolean;
}

/** Both signaling transports must stop at the same identity and login boundaries. */
export function webRtcFailure(
  error: unknown, state: NegotiationState, diagnostic?: { stage: string; context: string[] },
): Error {
  if (error instanceof HostRefusalError) return error;
  if ((error instanceof Error || error instanceof DOMException) &&
      (error.name === 'AbortError' || error.name === 'WebRtcLoginError')) return error;

  const stage = state.settled ? 'session' : state.checkingAnswer ? 'identity'
    : state.loggingIn ? (state.verified ? 'login' : 'identity') : 'transport';
  const payload = readErrorPayload(error);
  const typed = payload ?? asAppError(error, stage);
  // An EvalError can quote the SDP, including the word "fingerprint".
  const unsafeEval = error instanceof Error && error.name === 'EvalError' &&
    /unsafe-eval/i.test(error.message) && /Content Security Policy|\bCSP\b/i.test(error.message);
  // Server refusals are typed at receipt. Only unclassified local negotiation
  // failures (e.g. createOffer rejecting with OperationError) may retry.
  const code = unsafeEval ? 'WEBRTC_CSP'
    : !payload && typed.code === 'UNKNOWN' && stage === 'transport' ? 'WEBRTC_FAILED' : typed.code;
  const reason = unsafeEval ? 'WebRTC blocked by Content Security Policy (unsafe-eval)'
    : SAFE_FAILURE_REASONS.has(typed.detail) ? typed.detail : `WebRTC ${diagnostic?.stage ?? 'connection'} failed`;
  const detail = diagnostic ? `${reason} [${diagnostic.context.join('; ')}]` : reason;
  const failure = new AppError(code, stage === 'transport' ? typed.stage : stage, detail);
  if (!mayFallbackFromWebRtc(failure)) failure.name = 'WebRtcTerminalError';
  return failure;
}
