import { Buffer } from 'buffer';
import nacl from 'tweetnacl';
import { sha256 } from '@noble/hashes/sha2.js';
import {
  buildLoginOptions,
  buildRefreshVideoMessage,
  formatRustDeskClientId,
  punchHoleFailureMessage,
  selectCodecs,
  type CodecCaps,
} from '../../../shared/control.ts';
import { AppError, asAppError } from '../../../shared/errors.ts';
import { FILE_APPROVAL_PROMPT, FILE_APPROVAL_WAIT_MS, FILE_LOGIN_TIMEOUT_MS } from '../../../shared/fileApproval.ts';
import { fileSessionConfirmation } from '../../../shared/fileSession.ts';
import {
  initialPermissions, sessionPermissions, updateHandshakePermissions,
  type HandshakePermissions, type PeerInfo,
} from '../../../shared/peer.ts';
import {
  ConnTypeValues,
  NatTypeValues,
  decodeIdPk,
  decodeMessage,
  decodeRendezvous,
  encodeMessage,
  encodeRendezvous,
} from '../../../shared/protos.ts';
import { checkPort, defaultRelayPort, parseDirectAddress, RENDEZVOUS_PORT } from '../../../shared/serverAddress.ts';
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

function matchesRelay(configured: string, assigned: string, port: string): boolean {
  const expected = parseDirectAddress(configured, port, 'canonical');
  const actual = parseDirectAddress(assigned, port, 'canonical');
  return !expected.error && !actual.error && expected.port === actual.port && expected.host === actual.host;
}

function relayForRequest(configured: string, offered: string, defaultPort: string): string {
  if (!configured) return offered;
  // The host can check the exact relay it offered. Keep that spelling when it
  // agrees with the setting, and never rely on the host to infer a custom port.
  const selected = offered && matchesRelay(configured, offered, defaultPort) ? offered : configured;
  const { host, port, error } = parseDirectAddress(selected, defaultPort);
  if (error) throw new AppError('INVALID_REQUEST', 'input', 'invalid relay server address');
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

function parseServerKey(key: string): Uint8Array | null {
  if (!key) return null;
  const root = Buffer.from(key, 'base64');
  if (root.length !== 32) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'server public key must be 32 bytes of standard base64');
  }
  return new Uint8Array(root);
}

function decodeSignedIdentity(verified: Uint8Array) {
  try {
    return decodeIdPk(verified);
  } catch {
    throw new AppError('IDENTITY_INVALID', 'identity', 'invalid signed peer identity');
  }
}

function verifyServerSignedPeerKey(
  root: Uint8Array | null,
  signedPk: Uint8Array | undefined,
  expectedPeerId: string,
): Uint8Array | null {
  if (!root || !signedPk?.length) return null;
  const verified = nacl.sign.open(signedPk, root);
  if (!verified) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'identity server signature verification failed');
  }
  const opened = decodeSignedIdentity(verified);
  if (opened.id !== expectedPeerId || opened.pk.length !== 32) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'peer identity mismatch');
  }
  return opened.pk;
}

async function recvHash(
  stream: WsEncryptedStream,
  permissions: HandshakePermissions,
  timeoutMs = 10_000,
): Promise<{ salt: string; challenge: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = await stream.next(Math.max(50, deadline - Date.now()));
    if (!raw) throw new AppError('CONNECTION_CLOSED', 'transport', 'host closed the connection before sending Hash');
    const msg = decodeMessage(raw);
    updateHandshakePermissions(permissions, msg.misc?.permission_info);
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
  permissions: HandshakePermissions,
): Promise<{ hash: { salt: string; challenge: string }; encrypted: boolean }> {
  const raw = await stream.next(10_000);
  if (!raw) throw new AppError('CONNECTION_CLOSED', 'transport', 'host closed the connection during handshake');
  const msg = decodeMessage(raw);
  updateHandshakePermissions(permissions, msg.misc?.permission_info);

  if (msg.hash) {
    if (peerSignPk) {
      throw new AppError('IDENTITY_INVALID', 'identity', 'peer signature is required before the Hash challenge');
    }
    return {
      hash: { salt: String(msg.hash.salt ?? ''), challenge: String(msg.hash.challenge ?? '') },
      encrypted: false,
    };
  }

  if (peerSignPk && msg.signed_id && !msg.signed_id.id?.length) {
    throw new AppError('IDENTITY_INVALID', 'identity', 'peer did not provide its signed identity');
  }
  if (msg.signed_id?.id) {
    const signedBytes = new Uint8Array(msg.signed_id.id);
    let opened: { id: string; pk: Uint8Array; kx_version: number } | null = null;
    if (peerSignPk) {
      const verified = nacl.sign.open(signedBytes, peerSignPk);
      if (!verified) {
        throw new AppError('IDENTITY_INVALID', 'identity', 'peer signature verification failed');
      }
      const parsed = decodeSignedIdentity(verified);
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
  permissions: HandshakePermissions,
  onFileApprovalPending?: () => void,
): Promise<NativeConnection> {
  const fileTransfer = request.fileTransfer === true;
  const option = buildLoginOptions(
    codecs,
    request.quality,
    request.fps,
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
    updateHandshakePermissions(permissions, msg.misc?.permission_info);

    // RustDesk starts its probe timer before login and waits for this reply before probing again.
    if (msg.test_delay && !msg.test_delay.from_client) {
      await stream.sendRaw(encodeMessage({ test_delay: msg.test_delay })).catch(error => {
        const { code, detail } = asAppError(error);
        throw new AppError(code, 'login', detail);
      });
      continue;
    }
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
        stream.trackFileProgress = true;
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
        ...sessionPermissions(permissions),
      };
    }
  }
  throw new AppError('TIMEOUT', 'login', 'timed out waiting for LoginResponse');
}

type DecodedRendezvous = ReturnType<typeof decodeRendezvous>;
type RelayResponseMessage = NonNullable<DecodedRendezvous['relay_response']>;
type PunchHoleResponseMessage = NonNullable<DecodedRendezvous['punch_hole_response']>;

async function waitForRendezvousReply(
  stream: WsEncryptedStream,
  timeoutMs: number,
  acceptPunchHole: true,
): Promise<{ kind: 'relay'; response: RelayResponseMessage } | { kind: 'punch'; response: PunchHoleResponseMessage }>;
async function waitForRendezvousReply(
  stream: WsEncryptedStream,
  timeoutMs: number,
  acceptPunchHole: false,
): Promise<{ kind: 'relay'; response: RelayResponseMessage }>;
async function waitForRendezvousReply(
  stream: WsEncryptedStream,
  timeoutMs: number,
  acceptPunchHole: boolean,
): Promise<{ kind: 'relay'; response: RelayResponseMessage } | { kind: 'punch'; response: PunchHoleResponseMessage }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const raw = await stream.next(Math.max(50, deadline - Date.now())).catch(error => {
      const { code, stage, detail } = asAppError(error);
      if (stage !== 'transport') throw error;
      throw new AppError(code, 'rendezvous', detail);
    });
    if (!raw) throw new AppError('CONNECTION_CLOSED', 'rendezvous', 'id server closed the connection before responding');
    let incoming: DecodedRendezvous;
    try {
      incoming = decodeRendezvous(raw);
    } catch (error) {
      throw asAppError(error, 'rendezvous');
    }
    if (incoming.key_exchange) continue;
    const relay = incoming.relay_response;
    if (relay) {
      const refusal = relay.refuse_reason?.trim();
      if (refusal) throw asAppError(refusal, 'rendezvous');
      return { kind: 'relay', response: relay };
    }
    const punch = incoming.punch_hole_response;
    if (punch) {
      // hbbs can send a failure instead of RelayResponse on either socket.
      const hasTarget = punch.socket_addr?.length || punch.socket_addr_v6?.length || punch.relay_server?.trim() || punch.pk?.length;
      if (punch.other_failure?.trim() || punch.failure !== undefined || !hasTarget) {
        throw asAppError(punchHoleFailureMessage(punch), 'rendezvous');
      }
      if (acceptPunchHole) return { kind: 'punch', response: punch };
    }
  }
  throw new AppError('TIMEOUT', 'rendezvous', 'id server did not confirm relay request');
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
  const root = parseServerKey(key);
  const configuredRelay = request.relayServer?.trim() ?? '';
  const relayPort = String(defaultRelayPort(checkPort(request.idServer ?? '', RENDEZVOUS_PORT).port));
  const connType = request.fileTransfer === true ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN;
  let idStream: WsEncryptedStream | null = await WsEncryptedStream.connect(endpoints.idUrl, 10_000, abort);
  let relayStream: WsEncryptedStream | null = null;
  const onAbort = () => {
    idStream?.close();
    relayStream?.close();
  };
  abort.addEventListener('abort', onAbort, { once: true });

  try {
    abort.throwIfAborted();
    // Always initiate with PunchHoleRequest first: real hbbs/hosts validate keys and
    // online state here, either replying directly with a signed RelayResponse or with
    // PunchHoleResponse carrying the signed peer key and the host-approved relay server.
    await idStream.sendRaw(
      encodeRendezvous({
        punch_hole_request: {
          id: peerId,
          licence_key: key,
          nat_type: NatTypeValues.SYMMETRIC,
          conn_type: connType,
          force_relay: true,
          version: '1.5.3',
        },
      }),
    );

    let reply = await waitForRendezvousReply(idStream, 12_000, true);
    let requestedUuid = '';
    let punchKey: Uint8Array | null = null;
    if (reply.kind === 'punch') {
      const punch = reply.response;
      punchKey = verifyServerSignedPeerKey(root, punch.pk, peerId);
      const relayServer = relayForRequest(configuredRelay, punch.relay_server?.trim() ?? '', relayPort);
      // hbbs removes and drops the sink after replying to PunchHoleRequest, so open a
      // fresh /ws/id WebSocket to deliver RequestRelay and receive RelayResponse.
      idStream.close();
      idStream = null;

      abort.throwIfAborted();
      idStream = await WsEncryptedStream.connect(endpoints.idUrl, 10_000, abort);
      abort.throwIfAborted();
      requestedUuid = generateRelayUuid();
      await idStream.sendRaw(
        encodeRendezvous({
          request_relay: {
            id: peerId,
            uuid: requestedUuid,
            relay_server: relayServer,
            // The signed peer key may arrive only with the relay confirmation.
            secure: Boolean(root),
            licence_key: key,
            conn_type: connType,
          },
        }),
      );

      reply = await waitForRendezvousReply(idStream, 12_000, false);
    }
    idStream.close();
    idStream = null;

    const relay = reply.response;
    // Only an acknowledgement of our own RequestRelay may omit the UUID.
    const finalUuid = relay.uuid || requestedUuid;
    if (!RELAY_UUID_RE.test(finalUuid)) {
      throw new AppError('PROTOCOL_INVALID', 'rendezvous', 'invalid relay uuid');
    }
    const assignedRelay = relay.relay_server?.trim();
    if (configuredRelay && assignedRelay && !matchesRelay(configuredRelay, assignedRelay, relayPort)) {
      throw new AppError('RELAY_MISMATCH', 'rendezvous', 'assigned relay does not match the configured relay');
    }
    const relayKey = verifyServerSignedPeerKey(root, relay.pk, peerId);
    if (punchKey && relayKey && !nacl.verify(punchKey, relayKey)) {
      throw new AppError('IDENTITY_INVALID', 'identity', 'peer public key changed during rendezvous');
    }
    const peerSignPk = punchKey ?? relayKey;
    if (root && !peerSignPk) {
      throw new AppError('IDENTITY_INVALID', 'identity', 'identity server did not provide a signed peer public key');
    }

    abort.throwIfAborted();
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

    const permissions = initialPermissions();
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
    idStream?.close();
    relayStream?.close();
    abort.throwIfAborted();
    throw err;
  } finally {
    abort.removeEventListener('abort', onAbort);
  }
}
