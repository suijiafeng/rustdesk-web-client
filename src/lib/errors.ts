import { asAppError, type ErrorCode, type ErrorPayload } from '../../shared/errors';
import { t, type I18nKey, type Locale } from './i18n';

export type ErrorKind = 'auth' | 'network' | 'codec' | 'generic';
export interface FormattedError { kind: ErrorKind; title: string; message: string }
export type SessionWarning = ErrorPayload | 'restartFailed';

const DISPLAY: Record<ErrorCode, [ErrorKind, I18nKey, I18nKey]> = {
  GATEWAY_TOKEN_INVALID: ['auth', 'errTitleGatewayToken', 'errMsgGatewayToken'],
  RATE_LIMITED: ['generic', 'errTitleRateLimited', 'errMsgRateLimited'],
  HOST_REFUSED: ['generic', 'errTitleHostRefused', 'errMsgHostRefused'],
  PASSWORD_INVALID: ['auth', 'errTitleWrongPassword', 'errMsgWrongPassword'],
  PASSWORD_REQUIRED: ['auth', 'errTitlePasswordRequired', 'errMsgPasswordRequired'],
  TWO_FACTOR_REQUIRED: ['generic', 'errTitleTwoFactorUnsupported', 'errMsgTwoFactorUnsupported'],
  PEER_NOT_FOUND: ['network', 'errTitleIdNotFound', 'errMsgIdNotFound'],
  PEER_OFFLINE: ['network', 'errTitleOffline', 'errMsgOffline'],
  IDENTITY_INVALID: ['network', 'errTitleServerKey', 'errMsgServerKey'],
  RELAY_MISMATCH: ['network', 'errTitleRelayMismatch', 'errMsgRelayMismatch'],
  TARGET_ADDRESS_BLOCKED: ['network', 'errTitleTargetPolicy', 'errMsgTargetAddressPolicy'],
  TARGET_PORT_BLOCKED: ['network', 'errTitleTargetPolicy', 'errMsgTargetPortPolicy'],
  DNS_FAILED: ['network', 'errTitleDns', 'errMsgDns'],
  UNREACHABLE: ['network', 'errTitleUnreachable', 'errMsgUnreachable'],
  TIMEOUT: ['network', 'errTitleTimeout', 'errMsgTimeout'],
  CONNECTION_CLOSED: ['network', 'errTitleDisconnected', 'errMsgDisconnected'],
  SESSION_INTERRUPTED: ['network', 'errTitleDisconnected', 'errMsgDisconnected'],
  PROTOCOL_INVALID: ['network', 'errTitleNotRustDesk', 'errMsgNotRustDeskProto'],
  PROTOCOL_HTTP: ['network', 'errTitleNotRustDesk', 'errMsgNotRustDeskHttp'],
  WEBRTC_UNAVAILABLE: ['network', 'errTitleGeneric', 'errMsgWebRtcUnavailable'],
  WEBRTC_FAILED: ['network', 'errTitleUnreachable', 'errMsgUnreachable'],
  WEBRTC_CSP: ['network', 'errTitleGeneric', 'errMsgWebRtcCsp'],
  WEBRTC_DIRECT_UNAVAILABLE: ['network', 'errTitleUnreachable', 'errMsgWebRtcDirectUnavailable'],
  TURN_UNAVAILABLE: ['network', 'errTitleGeneric', 'errMsgTurnUnavailable'],
  CODEC_UNSUPPORTED: ['codec', 'errTitleCodec', 'detailNoCodecs'],
  CODEC_FAILED: ['codec', 'errTitleCodec', 'errMsgVideoDecodingFailed'],
  INSECURE_CONTEXT: ['codec', 'errTitleCodec', 'errMsgInsecureContext'],
  GATEWAY_UNAVAILABLE: ['network', 'errTitleGateway', 'errMsgGateway'],
  INVALID_REQUEST: ['generic', 'errTitleGeneric', 'errMsgInvalidRequest'],
  UNKNOWN: ['generic', 'errTitleGeneric', 'errMsgUnexpected'],
};

/** Localize stable codes; string support is only for old gateways and native decoder messages. */
export function formatConnectionError(locale: Locale, error: string | ErrorPayload): FormattedError {
  const { code, detail, stage } = asAppError(error);
  if (code === 'TIMEOUT' && stage === 'admission') {
    return { kind: 'network', title: t(locale, 'errTitleTimeout'), message: t(locale, 'errMsgGatewayTimeout') };
  }
  const [kind, titleKey, messageKey] = DISPLAY[code];
  let message = t(locale, messageKey);
  if (code === 'DNS_FAILED') {
    const domain = detail.match(/DNS lookup (?:failed|timed out) for "([^"]+)"/i)?.[1];
    if (domain) message = t(locale, 'errMsgDnsDomain').replace('{domain}', () => domain);
  }
  return { kind, title: t(locale, titleKey), message };
}

export function sessionWarningMessage(locale: Locale, warning: SessionWarning): string {
  return typeof warning === 'string' ? t(locale, warning) : formatConnectionError(locale, warning).message;
}
