import { Buffer } from 'buffer';
import nacl from 'tweetnacl';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  buildLoginOptions,
  buildRefreshVideoMessage,
  formatRustDeskClientId,
  selectCodecs,
  type CodecCaps,
} from '../../../shared/control.ts';
import { AppError, asAppError } from '../../../shared/errors.ts';
import { FILE_APPROVAL_PROMPT, FILE_APPROVAL_WAIT_MS, FILE_LOGIN_TIMEOUT_MS } from '../../../shared/fileApproval.ts';
import { fileSessionConfirmation } from '../../../shared/fileSession.ts';
import { HostPermission, type PeerInfo } from '../../../shared/peer.ts';
import {
  ConnTypeValues,
  decodeIdPk,
  decodeMessage,
  decodeRendezvous,
  encodeMessage,
  encodeRendezvous,
} from '../../../shared/protos.ts';
import { createSealedSymmetricKey, kxVersionFor } from '../../../shared/streamCipher.ts';
import type { ConnectRequest } from '../webrtc/handshake';
import type { NativeConnection } from '../webrtc/session';
import type { DirectWssEndpoints } from './endpoints';
import { WsEncryptedStream } from './stream';

const RELAY_UUID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function generateRelayUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = nacl.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function verifyServerSignedPeerKey(
  serverKeyB64: string,
  signedPk: Uint8Array | undefined,
  expectedPeerId: string,
): Uint8Array | null {
  const trimmed = serverKeyB64.trim();
  if (!trimmed) return null;
  const root = Buffer.from(trimmed, 'base64');
  if (root.length !== 32) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'server public key must be 32 bytes of standard base64');
  }
  if (!signedPk?.length) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'identity server did not provide a signed peer public key');
  }
  const verified = nacl.sign.open(signedPk, new Uint8Array(root));
  if (!verified) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'identity server signature verification failed');
  }
  const opened = decodeIdPk(verified);
  if (opened.id !== expectedPeerId || opened.pk.length !== 32) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'peer identity mismatch');
  }
  return opened.pk;
}

interface HostPermissions {
  file?: boolean;
  restart: boolean;
  privacy: boolean;
  clipboard: boolean;
  audio: boolean;
}

function updatePermissions(
  permissions: HostPermissions,
  msg: ReturnType<typeof decodeMessage>,
): void {
  const info = msg.misc?.permission_info;
  if (!info) return;
  if (info.permission === HostPermission.PrivacyMode) permissions.privacy = info.enabled === true;
  if (info.permission === HostPermission.Clipboard) permissions.clipboard = info.enabled === true;
  if (info.permission === HostPermission.Restart) permissions.restart = info.enabled === true;
  if (info.permission === HostPermission.File) permissions.file = info.enabled === true;
  if (info.permission === HostPermission.Audio) permissions.audio = info.enabled === true;
}

async function recvHash(
  stream: WsEncryptedStream,
  permissions: HostPermissions,
  timeoutMs = 10_000,
): Promise<{ salt: string; challenge: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = await stream.next(Math.max(50, deadline - Date.now()));
    if (!raw) throw new AppError('CONNECTION_CLOSED', 'transport', 'host closed the connection before sending Hash');
    const msg = decodeMessage(raw);
    updatePermissions(permissions, msg);
    if (msg.hash) {
      return {
        salt: String(msg.hash.salt ?? ''),
        challenge: String(msg.hash.challenge ?? ''),
      };
    }
  }
  throw new AppError('TIMEOUT', 'transport', 'timed out waiting for host Hash');
}

async function performHostHandshake(
  stream: WsEncryptedStream,
  peerSignPk: Uint8Array | null,
  expectedId: string,
  permissions: HostPermissions,
): Promise<{ hash: { salt: string; challenge: string }; encrypted: boolean }> {
  const raw = await stream.next(10_000);
  if (!raw) throw new AppError('CONNECTION_CLOSED', 'transport', 'host closed the connection during handshake');
  const msg = decodeMessage(raw);
  updatePermissions(permissions, msg);

  if (msg.hash) {
    if (peerSignPk) {
      throw new AppError('IDENTITY_INVALID', 'identity', 'peer signature is required before the Hash challenge');
    }
    return {
      hash: { salt: String(msg.hash.salt ?? ''), challenge: String(msg.hash.challenge ?? '') },
      encrypted: false,
    };
  }

  if (msg.signed_id?.id) {
    const signedBytes = new Uint8Array(msg.signed_id.id);
    let opened: { id: string; pk: Uint8Array; kx_version: number } | null = null;
    if (peerSignPk) {
      const verified = nacl.sign.open(signedBytes, peerSignPk);
      if (!verified) {
        throw new AppError('IDENTITY_INVALID', 'identity', 'peer signature verification failed');
      }
      const parsed = decodeIdPk(verified);
      if (parsed.pk.length !== 32 || (expectedId && parsed.id !== expectedId)) {
        throw new AppError('IDENTITY_INVALID', 'identity', 'peer signed identity does not match the requested ID');
      }
      opened = parsed;
    }

    if (!opened) {
      await stream.sendRaw(encodeMessage({ public_key: {} }));
      const hash = await recvHash(stream, permissions);
      return { hash, encrypted: false };
    }

    const { asymmetric, symmetric, key } = createSealedSymmetricKey(opened.pk);
    const picked = kxVersionFor(opened.kx_version);
    await stream.sendRaw(
      encodeMessage({
        public_key: {
          asymmetric_value: Buffer.from(asymmetric),
          symmetric_value: Buffer.from(symmetric),
          kx_version: picked,
        },
      }),
    );
    stream.setNegotiatedKey(key, true, {
      initiatorPk: asymmetric,
      responderPk: opened.pk,
      advertised: opened.kx_version,
      picked,
    });
    const hash = await recvHash(stream, permissions);
    return { hash, encrypted: true };
  }

  throw new Error('expected Hash or SignedId, got another message');
}

async function loginDirectWssHost(
  stream: WsEncryptedStream,
  hash: { salt: string; challenge: string },
  peerId: string,
  request: ConnectRequest,
  codecs: CodecCaps,
  encrypted: boolean,
  permissions: HostPermissions,
  onFileApprovalPending?: () => void,
): Promise<NativeConnection> {
  const fileTransfer = request.fileTransfer === true;
  const initialFps = typeof request.fps === 'number' && Number.isFinite(request.fps) && request.fps > 30
    ? 30
    : request.fps;
  const option = buildLoginOptions(
    codecs,
    request.quality,
    initialFps,
    request.codec,
    request.customQuality,
    request.lockAfterSessionEnd,
    request.trueColor === true,
  );
  const salted = sha256(Buffer.from((request.password ?? '') + hash.salt));
  const password = fileTransfer && !request.password
    ? undefined
    : sha256(Buffer.concat([salted, Buffer.from(hash.challenge)]));

  await stream.sendRaw(
    encodeMessage({
      login_request: {
        username: peerId,
        password,
        my_id: formatRustDeskClientId(request.clientId),
        my_name: 'Web Client',
        my_platform: 'Web',
        version: '1.5.3',
        ...(fileTransfer ? { file_transfer: {} } : { option }),
      },
    }),
  );

  let deadline = Date.now() + (fileTransfer ? FILE_LOGIN_TIMEOUT_MS : 20_000);
  let awaitingApproval = false;
  while (Date.now() < deadline) {
    // The password was submitted. A lost response must not trigger another login.
    const raw = await stream.next(Math.max(50, deadline - Date.now())).catch(error => {
      const { code, detail } = asAppError(error);
      throw new AppError(code, 'login', detail);
    });
    if (!raw) throw new AppError('CONNECTION_CLOSED', 'login', 'host closed the connection before LoginResponse');
    const msg = decodeMessage(raw);
    updatePermissions(permissions, msg);

    if (msg.login_response?.union === 'error') {
      if (fileTransfer && msg.login_response.error === FILE_APPROVAL_PROMPT) {
        if (!awaitingApproval) {
          awaitingApproval = true;
          deadline = Date.now() + FILE_APPROVAL_WAIT_MS;
          onFileApprovalPending?.();
        }
        continue;
      }
      throw asAppError(String(msg.login_response.error ?? '').trim() || 'the host rejected the login', 'login');
    }
    if (msg.auth_2fa) {
      throw new AppError(
        'TWO_FACTOR_REQUIRED',
        'login',
        'The host requires two-factor authentication, which this web client does not support yet.',
      );
    }
    const closeReason = String(msg.misc?.close_reason ?? '').trim() || String(msg.message_box?.text ?? '').trim();
    if (closeReason) {
      throw asAppError(closeReason, 'login');
    }

    const peerInfo: PeerInfo | undefined = msg.login_response?.peer_info ?? (fileTransfer ? undefined : msg.peer_info);
    if (peerInfo) {
      if (fileTransfer) {
        if (permissions.file === false) {
          throw asAppError('The host disabled file transfer.', 'login');
        }
        const confirmation = fileSessionConfirmation(peerInfo);
        if (confirmation) await stream.sendRaw(encodeMessage(confirmation));
      } else {
        await stream.sendRaw(encodeMessage({ misc: { option } }));
        await stream.sendRaw(encodeMessage(buildRefreshVideoMessage()));
      }
      return {
        stream,
        route: 'wss-relay',
        encrypted,
        peerInfo,
        username: peerId,
        fileTransferSession: fileTransfer,
        fileTransferAllowed: permissions.file !== false,
        privacyAllowed: permissions.privacy,
        clipboardAllowed: permissions.clipboard,
        restartAllowed: permissions.restart,
        audioAllowed: permissions.audio,
      };
    }
  }
  throw new AppError('TIMEOUT', 'login', 'timed out waiting for LoginResponse');
}

/**
 * Connects directly from the browser to hbbs (`/ws/id`) and hbbr (`/ws/relay`)
 * with NaCl encryption (kx_version 0/1) when the server key verifies the peer.
 */
export async function connectDirectWssRelay(
  endpoints: DirectWssEndpoints,
  request: ConnectRequest,
  abort: AbortSignal,
  onFileApprovalPending?: () => void,
): Promise<NativeConnection> {
  const peerId = (request.peerId ?? '').replace(/\s+/g, '');
  if (!peerId) throw new AppError('INVALID_REQUEST', 'input', 'peer id is empty');

  const key = (request.key ?? '').trim();
  const connType = request.fileTransfer === true ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN;
  const idStream = await WsEncryptedStream.connect(endpoints.idUrl, 10_000, abort);
  let relayStream: WsEncryptedStream | null = null;
  const onAbort = () => {
    idStream.close();
    relayStream?.close();
  };
  abort.addEventListener('abort', onAbort, { once: true });

  try {
    abort.throwIfAborted();
    const uuid = generateRelayUuid();
    await idStream.sendRaw(
      encodeRendezvous({
        request_relay: {
          id: peerId,
          uuid,
          relay_server: (request.relayServer ?? '').trim(),
          secure: Boolean(key),
          licence_key: key,
          conn_type: connType,
        },
      }),
    );

    const deadline = Date.now() + 12_000;
    let relayResponse: ReturnType<typeof decodeRendezvous>['relay_response'];
    while (Date.now() < deadline) {
      const raw = await idStream.next(Math.max(50, deadline - Date.now()));
      if (!raw) throw new AppError('CONNECTION_CLOSED', 'rendezvous', 'id server closed the connection before RelayResponse');
      const incoming = decodeRendezvous(raw);
      if (incoming.key_exchange) continue;
      if (incoming.relay_response) {
        relayResponse = incoming.relay_response;
        break;
      }
    }
    if (!relayResponse) {
      throw new AppError('TIMEOUT', 'rendezvous', 'id server did not confirm relay request');
    }

    const refuse = String(relayResponse.refuse_reason ?? '').trim();
    if (refuse) throw asAppError(refuse, 'rendezvous');

    const finalUuid = String(relayResponse.uuid || uuid);
    if (!RELAY_UUID_RE.test(finalUuid)) {
      throw new Error('invalid relay uuid');
    }

    const signedPk = relayResponse.pk ? new Uint8Array(relayResponse.pk) : undefined;
    const peerSignPk = verifyServerSignedPeerKey(key, signedPk, peerId);
    idStream.close();

    relayStream = await WsEncryptedStream.connect(endpoints.relayUrl, 10_000, abort);
    abort.throwIfAborted();
    await relayStream.sendRaw(
      encodeRendezvous({
        request_relay: {
          id: peerId,
          uuid: finalUuid,
          licence_key: key,
          conn_type: connType,
        },
      }),
    );

    const permissions: HostPermissions = {
      restart: true,
      privacy: true,
      clipboard: true,
      audio: true,
    };
    const { hash, encrypted } = await performHostHandshake(relayStream, peerSignPk, peerId, permissions);
    abort.throwIfAborted();
    return await loginDirectWssHost(
      relayStream,
      hash,
      peerId,
      request,
      selectCodecs(request.codecs),
      encrypted,
      permissions,
      onFileApprovalPending,
    );
  } catch (err) {
    idStream.close();
    relayStream?.close();
    abort.throwIfAborted();
    throw err;
  } finally {
    abort.removeEventListener('abort', onAbort);
  }
}
