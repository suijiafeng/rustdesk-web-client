import { initialPermissions, sessionPermissions, updateHandshakePermissions, type PeerInfo } from '../shared/peer.ts';
import { fileSessionConfirmation } from '../shared/fileSession.ts';
import { FILE_APPROVAL_PROMPT, FILE_APPROVAL_WAIT_MS, FILE_LOGIN_TIMEOUT_MS } from '../shared/fileApproval.ts';
import crypto from 'node:crypto';
import { getRuntimeConfig } from './config.ts';
import {
  DEFAULT_DIRECT_PORT,
  RELAY_PORT,
  RENDEZVOUS_PORT,
  checkPort,
  directUsername,
  isValidRelayUuid,
  passwordResponse,
} from './auth.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import {
  type CodecCaps,
  buildLoginOptions,
  buildRefreshVideoMessage,
  formatRustDeskClientId,
  punchHoleFailureMessage,
} from '../shared/control.ts';
import {
  type HandshakePermissions,
  type HostHash,
  invalidateRendezvousKeyExchangeCache,
  isRendezvousKeyExchangeAbsent,
  peerSignKey,
  readUntilHash,
  rendezvousProbeTimeoutMs,
  secureRendezvous,
} from './handshake.ts';
import {
  ConnTypeValues,
  NatTypeValues,
  decodeAddrMangle,
  decodeMessage,
  decodeRendezvous,
  encodeMessage,
  encodeRendezvous,
} from '../shared/protos.ts';

export interface DirectTarget {
  onFileApprovalPending?: () => void;
  host: string;
  port: number;
  password: string;
  fileTransfer?: boolean;
  clientId?: string;
  quality?: string;
  customQuality?: number;
  lockAfterSessionEnd?: boolean;
  fps?: number;
  preferCodec?: string;
  trueColor?: boolean;
}

export interface IdTarget {
  onFileApprovalPending?: () => void;
  peerId: string;
  password: string;
  fileTransfer?: boolean;
  idServer: string;
  relayServer: string;
  key: string;
  forceRelay: boolean;
  preferRelay?: boolean;
  clientId?: string;
  quality?: string;
  customQuality?: number;
  lockAfterSessionEnd?: boolean;
  fps?: number;
  preferCodec?: string;
  trueColor?: boolean;
}

export interface ConnectedHost {
  route: 'direct' | 'relay';
  fileTransferSession?: boolean;
  fileTransferAllowed?: boolean;
  keyboardAllowed?: boolean;
  privacyAllowed: boolean;
  clipboardAllowed: boolean;
  restartAllowed: boolean;
  audioAllowed: boolean;
  stream: EncryptedFramedStream;
  peerInfo: PeerInfo;
  username: string;
  encrypted: boolean;
}

async function loginHost(
  stream: EncryptedFramedStream,
  hash: HostHash,
  username: string,
  target: DirectTarget | IdTarget,
  codecs: CodecCaps,
  encrypted: boolean,
  route: ConnectedHost['route'],
  permissions: HandshakePermissions,
): Promise<ConnectedHost> {
  const { password, quality, fps, preferCodec, customQuality, lockAfterSessionEnd, fileTransfer, trueColor } = target;
  const loginOption = buildLoginOptions(codecs, quality, fps, preferCodec, customQuality, lockAfterSessionEnd, trueColor);
  const loginReq = {
    login_request: {
      username,
      password: fileTransfer && !password ? undefined : passwordResponse(password, hash.salt, hash.challenge),
      my_id: formatRustDeskClientId(target.clientId),
      my_name: 'Web Client',
      my_platform: 'Web',
      version: '1.5.3',
      ...(fileTransfer ? { file_transfer: {} } : { option: loginOption }),
    },
  };

  await stream.sendRaw(encodeMessage(loginReq));

  let deadline = Date.now() + (fileTransfer ? FILE_LOGIN_TIMEOUT_MS : 20_000);
  let awaitingApproval = false;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const raw = await stream.next(remaining);
    if (!raw) throw new Error('host closed the connection before LoginResponse');
    const msg = decodeMessage(raw);
    updateHandshakePermissions(permissions, msg.misc?.permission_info);
    if (msg.login_response?.union === 'error') {
      if (fileTransfer && msg.login_response.error === FILE_APPROVAL_PROMPT) {
        if (!awaitingApproval) {
          awaitingApproval = true;
          deadline = Date.now() + FILE_APPROVAL_WAIT_MS;
          target.onFileApprovalPending?.();
        }
        continue;
      }
      throw new Error(String(msg.login_response.error ?? '').trim() || 'the host rejected the login');
    }
    const peerInfo = msg.login_response?.peer_info ?? (fileTransfer ? undefined : msg.peer_info);
    if (peerInfo) {
      if (fileTransfer) {
        if (permissions.file === false) throw new Error('The host disabled file transfer.');
        const confirmation = fileSessionConfirmation(peerInfo);
        if (confirmation) await stream.sendRaw(encodeMessage(confirmation));
      } else {
        await stream.sendRaw(encodeMessage({ misc: { option: loginOption } }));
        await stream.sendRaw(encodeMessage(buildRefreshVideoMessage()));
      }
      return {
        stream, route, peerInfo, username, encrypted,
        fileTransferSession: fileTransfer === true,
        ...sessionPermissions(permissions),
      };
    }
    if (msg.auth_2fa) {
      throw new Error('The host requires two-factor authentication, which is not yet enabled on this gateway.');
    }
    if (msg.misc?.close_reason) {
      const reason = String(msg.misc.close_reason).trim();
      throw new Error(reason || 'the host closed the session');
    }
    if (msg.message_box?.text) {
      throw new Error(String(msg.message_box.text).trim());
    }
  }

  throw new Error('timed out waiting for LoginResponse');
}

async function withAbortClose<T>(
  stream: EncryptedFramedStream,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!signal) return fn();
  if (signal.aborted) {
    stream.close();
    throw new Error('connection canceled');
  }
  const onAbort = () => stream.close();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await fn();
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function connectDirect(
  target: DirectTarget,
  codecs: CodecCaps,
  signal?: AbortSignal,
): Promise<ConnectedHost> {
  const host = target.host.trim();
  if (!host) throw new Error('host address is empty');
  const port = target.port > 0 ? target.port : DEFAULT_DIRECT_PORT;
  const dial = checkPort(host, port);
  const stream = await EncryptedFramedStream.connect(dial.host, dial.port, 8_000, { signal, peerConnection: true });
  try {
    return await withAbortClose(stream, signal, async () => {
      const username = directUsername(host, dial.port, stream.remoteAddress);
      const permissions = initialPermissions();
      const { hash, encrypted } = await readUntilHash(stream, null, '', permissions);
      return await loginHost(
        stream,
        hash,
        username,
        target,
        codecs,
        encrypted,
        'direct',
        permissions,
      );
    });
  } catch (err) {
    stream.close();
    throw err;
  }
}

class UnexpectedKeyExchangeError extends Error {
  constructor() {
    super('rendezvous server initiated key exchange');
    this.name = 'UnexpectedKeyExchangeError';
  }
}

/**
 * Reads the next non-KeyExchange RendezvousMessage from hbbs (mirrors rustdesk::get_next_nonkeyexchange_msg).
 */
async function nextNonKeyExchange(
  stream: EncryptedFramedStream,
  timeoutMs: number,
  onKeyExchange?: () => void,
): Promise<ReturnType<typeof decodeRendezvous> | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const raw = await stream.next(remaining);
    if (!raw) return null;
    const msg = decodeRendezvous(raw);
    if (msg.key_exchange) {
      onKeyExchange?.();
      continue;
    }
    return msg;
  }
  return null;
}

/**
 * Coordinates a relay tunnel via hbbs (RequestRelay -> RelayResponse) and then connects to hbbr:21117.
 * Mirrors rustdesk/src/client.rs::request_relay + create_relay so NATed peers work seamlessly.
 */
async function requestRelayViaRendezvous(
  target: IdTarget,
  idDial: { host: string; port: number },
  suggestedRelayServer: string,
  secure: boolean,
  idServerSecured: boolean,
  signal?: AbortSignal,
): Promise<{ peerStream: EncryptedFramedStream; pkBytes?: Uint8Array }> {
  const peerId = target.peerId.replace(/\s+/g, '');
  const relaySocket = await EncryptedFramedStream.connect(idDial.host, idDial.port, 10_000, { signal });
  try {
    if (idServerSecured && target.key.trim()) {
      await secureRendezvous(relaySocket, target.key, 1_500);
    }

    const uuid = crypto.randomUUID();
    const relayServer = target.relayServer.trim() || suggestedRelayServer.trim();

    await relaySocket.sendRaw(
      encodeRendezvous({
        request_relay: {
          id: peerId,
          uuid,
          relay_server: relayServer,
          secure,
          licence_key: target.key.trim(),
          conn_type: target.fileTransfer ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN,
        },
      }),
    );

    const resp = await nextNonKeyExchange(relaySocket, 12_000);
    if (!resp || !resp.relay_response) {
      throw new Error('id server did not confirm relay request');
    }
    const rr = resp.relay_response;
    const refuse = String(rr.refuse_reason ?? '').trim();
    if (refuse) throw new Error(refuse);

    const finalUuid = String(rr.uuid || uuid);
    if (!isValidRelayUuid(finalUuid)) {
      throw new Error('invalid relay uuid');
    }

    const finalRelayHost =
      target.relayServer.trim() ||
      String(rr.relay_server ?? '').trim() ||
      suggestedRelayServer.trim() ||
      idDial.host;
    if (!finalRelayHost) throw new Error('relay server is empty');

    const defaultRelayPort =
      idDial.port > 0 && idDial.port < 65535 ? idDial.port + 1 : RELAY_PORT;

    const peerStream = await connectRelayEndpoint(
      finalRelayHost,
      peerId,
      finalUuid,
      target.key.trim(),
      defaultRelayPort,
      target.fileTransfer,
      signal,
    );
    const pkBytes = rr.pk ? new Uint8Array(rr.pk) : undefined;
    relaySocket.close();
    return { peerStream, pkBytes };
  } catch (err) {
    relaySocket.close();
    throw err;
  }
}

async function connectRelayEndpoint(
  relayHost: string,
  peerId: string,
  uuid: string,
  licenceKey: string,
  defaultRelayPort: number,
  fileTransfer: boolean | undefined,
  signal?: AbortSignal,
): Promise<EncryptedFramedStream> {
  const relayDial = checkPort(relayHost, defaultRelayPort);
  const peerStream = await EncryptedFramedStream.connect(relayDial.host, relayDial.port, 10_000, { signal });
  try {
    await peerStream.sendRaw(
      encodeRendezvous({
        request_relay: {
          id: peerId,
          uuid,
          licence_key: licenceKey,
          conn_type: fileTransfer ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN,
        },
      }),
    );
    return peerStream;
  } catch (err) {
    peerStream.close();
    throw err;
  }
}

interface ReadyRoute {
  stream: EncryptedFramedStream;
  route: ConnectedHost['route'];
  hash: HostHash;
  encrypted: boolean;
  permissions: HandshakePermissions;
}

/** Race handshakes, then authenticate exactly once on the winning connection. */
async function raceRoutes(
  direct: (signal: AbortSignal) => Promise<ReadyRoute>,
  relay: (signal: AbortSignal) => Promise<ReadyRoute>,
  preferRelay: boolean,
  signal?: AbortSignal,
): Promise<ReadyRoute> {
  signal?.throwIfAborted();
  const directAbort = new AbortController();
  const relayAbort = new AbortController();
  const directSignal = signal ? AbortSignal.any([signal, directAbort.signal]) : directAbort.signal;
  const relaySignal = signal ? AbortSignal.any([signal, relayAbort.signal]) : relayAbort.signal;
  let startBackup!: () => void;
  const backupReady = new Promise<void>((resolve) => { startBackup = resolve; });
  const timer = setTimeout(startBackup, 350);
  const attempt = async (dial: typeof direct, attemptSignal: AbortSignal, preferred: boolean) => {
    if (!preferred) await backupReady;
    attemptSignal.throwIfAborted();
    try {
      return await dial(attemptSignal);
    } catch (err) {
      if (preferred) startBackup();
      throw err;
    }
  };
  let winner: ReadyRoute | undefined;
  try {
    // Keep the AggregateError causes in direct/relay order regardless of the head start.
    winner = await Promise.any([
      attempt(direct, directSignal, !preferRelay),
      attempt(relay, relaySignal, preferRelay),
    ]);
    signal?.throwIfAborted();
    return winner;
  } catch (err) {
    winner?.stream.close();
    winner = undefined;
    signal?.throwIfAborted();
    if (err instanceof AggregateError) {
      const reasons = err.errors.map((reason) => reason instanceof Error ? reason.message : String(reason));
      throw new AggregateError(err.errors, `Direct connection failed: ${reasons[0]}; relay connection failed: ${reasons[1]}`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (winner?.route !== 'direct') directAbort.abort();
    if (winner?.route !== 'relay') relayAbort.abort();
    startBackup();
  }
}

export async function connectViaId(
  target: IdTarget,
  codecs: CodecCaps,
  signal?: AbortSignal,
  allowKeyExchangeRetry = true,
): Promise<ConnectedHost> {
  const peerId = target.peerId.replace(/\s+/g, '');
  const idServer = target.idServer.trim();
  const forceRelay = target.forceRelay || getRuntimeConfig().defaultForceRelay;
  if (!peerId) throw new Error('peer id is empty');
  if (!idServer) throw new Error('id server is empty');

  const idDial = checkPort(idServer, RENDEZVOUS_PORT);
  const rendezvousCacheKey = `${idDial.host}:${idDial.port}`;
  const idSocket = await EncryptedFramedStream.connect(idDial.host, idDial.port, 10_000, { signal });

  let peerStream: EncryptedFramedStream | null = null;
  let idServerSecured = false;
  let skippedKeyExchangeByCache = false;
  try {
    if (target.key.trim()) {
      skippedKeyExchangeByCache = allowKeyExchangeRetry && isRendezvousKeyExchangeAbsent(rendezvousCacheKey);
      if (!skippedKeyExchangeByCache) {
        idServerSecured = await secureRendezvous(
          idSocket,
          target.key,
          rendezvousProbeTimeoutMs(idSocket.connectRttMs),
          rendezvousCacheKey,
        );
      }
    }

    await idSocket.sendRaw(
      encodeRendezvous({
        punch_hole_request: {
          id: peerId,
          licence_key: target.key.trim(),
          nat_type: forceRelay ? NatTypeValues.SYMMETRIC : NatTypeValues.UNKNOWN_NAT,
          conn_type: target.fileTransfer ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN,
          force_relay: forceRelay,
          version: '1.5.3',
        },
      }),
    );

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const msg = await nextNonKeyExchange(
        idSocket,
        remaining,
        skippedKeyExchangeByCache
          ? () => {
              invalidateRendezvousKeyExchangeCache(rendezvousCacheKey);
              throw new UnexpectedKeyExchangeError();
            }
          : undefined,
      );
      if (!msg) throw new Error('id server closed the connection');

      if (msg.punch_hole_response) {
        const ph = msg.punch_hole_response;
        const addrBytes = ph.socket_addr;
        const relayHint = String(ph.relay_server ?? '').trim();

        if (!addrBytes || addrBytes.length === 0) {
          throw new Error(punchHoleFailureMessage(ph));
        }

        const signedPk = ph.pk ? new Uint8Array(ph.pk) : undefined;
        const signPk = peerSignKey(target.key, signedPk, peerId);

        idSocket.close();
        const prepareRelay = async (attemptSignal?: AbortSignal): Promise<ReadyRoute> => {
          const relay = await requestRelayViaRendezvous(
            target, idDial, relayHint, Boolean(signPk), idServerSecured, attemptSignal,
          );
          try {
            const finalSignPk = signPk ?? peerSignKey(target.key, relay.pkBytes, peerId);
            const permissions = initialPermissions();
            const handshake = await readUntilHash(relay.peerStream, finalSignPk, peerId, permissions);
            attemptSignal?.throwIfAborted();
            return { stream: relay.peerStream, route: 'relay', permissions, ...handshake };
          } catch (err) {
            relay.peerStream.close();
            throw err;
          }
        };
        const decodedAddr = forceRelay ? null : decodeAddrMangle(new Uint8Array(addrBytes));
        const ready = decodedAddr ? await raceRoutes(async (attemptSignal) => {
          const stream = await EncryptedFramedStream.connect(
            decodedAddr.host, decodedAddr.port, 3_500, { signal: attemptSignal, peerConnection: true },
          );
          try {
            const permissions = initialPermissions();
            const handshake = await readUntilHash(stream, signPk, peerId, permissions);
            attemptSignal.throwIfAborted();
            return { stream, route: 'direct', permissions, ...handshake };
          } catch (err) {
            stream.close();
            throw err;
          }
        }, prepareRelay, target.preferRelay === true, signal) : await prepareRelay(signal);
        peerStream = ready.stream;
        return await withAbortClose(peerStream, signal, () => loginHost(
          peerStream!,
          ready.hash,
          peerId,
          target,
          codecs,
          ready.encrypted,
          ready.route,
          ready.permissions,
        ));
      }

      if (msg.relay_response) {
        const rr = msg.relay_response;
        const refuse = String(rr.refuse_reason ?? '').trim();
        if (refuse) throw new Error(refuse);

        const uuid = String(rr.uuid ?? '');
        if (!isValidRelayUuid(uuid)) {
          throw new Error('invalid relay uuid');
        }

        const relayHost =
          target.relayServer.trim() || String(rr.relay_server ?? '').trim() || idDial.host;
        if (!relayHost) throw new Error('relay server is empty');

        const defaultRelayPort =
          idDial.port > 0 && idDial.port < 65535 ? idDial.port + 1 : RELAY_PORT;

        peerStream = await connectRelayEndpoint(
          relayHost,
          peerId,
          uuid,
          target.key.trim(),
          defaultRelayPort,
          target.fileTransfer,
          signal,
        );
        const activeRelay = peerStream;
        return await withAbortClose(activeRelay, signal, async () => {
          const pkBytes = rr.pk ? new Uint8Array(rr.pk) : undefined;
          const signPk = peerSignKey(target.key, pkBytes, peerId);
          const permissions = initialPermissions();
          const { hash, encrypted } = await readUntilHash(activeRelay, signPk, peerId, permissions);
          idSocket.close();
          return await loginHost(
            activeRelay,
            hash,
            peerId,
            target,
            codecs,
            encrypted,
            'relay',
            permissions,
          );
        });
      }
    }

    throw new Error('timed out waiting for rendezvous response');
  } catch (err) {
    idSocket.close();
    if (peerStream) peerStream.close();
    if (skippedKeyExchangeByCache && err instanceof UnexpectedKeyExchangeError) {
      return connectViaId(target, codecs, signal, false);
    }
    if (
      skippedKeyExchangeByCache &&
      err instanceof Error &&
      /closed the connection|timed out/i.test(err.message)
    ) {
      invalidateRendezvousKeyExchangeCache(rendezvousCacheKey);
    }
    throw err;
  }
}
