import { initialPermissions, sessionPermissions, updateHandshakePermissions, type PeerInfo } from '../shared/peer.ts';
import { fileSessionConfirmation } from '../shared/fileSession.ts';
import { AppError, asAppError, hostLoginError, rendezvousRefusalError, type ErrorPayload } from '../shared/errors.ts';
import { defaultRelayPort } from '../shared/serverAddress.ts';
import { isValidServerPublicKey } from '../shared/serverKey.ts';
import { FILE_APPROVAL_PROMPT, FILE_APPROVAL_WAIT_MS, FILE_LOGIN_TIMEOUT_MS } from '../shared/fileApproval.ts';
import { isIP } from 'node:net';
import { constants, access } from 'node:fs/promises';
import crypto from 'node:crypto';
import { getRuntimeConfig } from './config.ts';
import {
  DEFAULT_DIRECT_PORT,
  RENDEZVOUS_PORT,
  checkPort,
  directUsername,
  isValidRelayUuid,
  passwordResponse,
} from './auth.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { canStartUdpHelper, probeUdpMapping } from './udpPunch.ts';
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
  UnexpectedKeyExchangeError,
  peerSignKey,
  readUntilHash,
  startRendezvous,
} from './handshake.ts';
import {
  ConnTypeValues,
  NatTypeValues,
  decodeAddrMangle,
  decodeMessage,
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
  gatewayFamily?: 'IPv4' | 'IPv6';
  gatewayTransport?: 'udp-kcp';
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
  const peerInfo = await waitForLoginResponse(stream, target, permissions).catch(error => {
    throw error instanceof AppError ? error : asAppError(error, 'login');
  });
  if (fileTransfer) {
    const confirmation = fileSessionConfirmation(peerInfo);
    if (confirmation) await stream.sendRaw(encodeMessage(confirmation));
  } else {
    await stream.sendRaw(encodeMessage({ misc: { option: loginOption } }));
    await stream.sendRaw(encodeMessage(buildRefreshVideoMessage()));
  }
  const family = isIP(stream.remoteAddress ?? '');
  return {
    stream, route, peerInfo, username, encrypted,
    gatewayFamily: family === 6 ? 'IPv6' : family === 4 ? 'IPv4' : undefined,
    fileTransferSession: fileTransfer === true,
    ...sessionPermissions(permissions),
  };
}

async function waitForLoginResponse(
  stream: EncryptedFramedStream,
  target: DirectTarget | IdTarget,
  permissions: HandshakePermissions,
): Promise<PeerInfo> {
  const { fileTransfer } = target;
  let deadline = Date.now() + (fileTransfer ? FILE_LOGIN_TIMEOUT_MS : 20_000);
  let awaitingApproval = false;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const raw = await stream.next(remaining);
    if (!raw) throw new Error('host closed the connection before LoginResponse');
    const msg = decodeMessage(raw);
    updateHandshakePermissions(permissions, msg.misc?.permission_info);
    // RustDesk starts its probe timer before login and waits for this reply before probing again.
    if (msg.test_delay && !msg.test_delay.from_client) {
      await stream.sendRaw(encodeMessage({ test_delay: msg.test_delay }));
      continue;
    }
    if (msg.login_response?.union === 'error') {
      if (fileTransfer && msg.login_response.error === FILE_APPROVAL_PROMPT) {
        if (!awaitingApproval) {
          awaitingApproval = true;
          deadline = Date.now() + FILE_APPROVAL_WAIT_MS;
          target.onFileApprovalPending?.();
        }
        continue;
      }
      throw hostLoginError(String(msg.login_response.error ?? ''));
    }
    const peerInfo = msg.login_response?.peer_info ?? (fileTransfer ? undefined : msg.peer_info);
    if (peerInfo) {
      if (fileTransfer && permissions.file === false) throw hostLoginError('The host disabled file transfer.');
      return peerInfo;
    }
    if (msg.auth_2fa) {
      throw new AppError('TWO_FACTOR_REQUIRED', 'login', 'The host requires two-factor authentication, which is not yet enabled on this gateway.');
    }
    if (msg.misc?.close_reason) {
      const reason = String(msg.misc.close_reason).trim();
      throw hostLoginError(reason || 'the host closed the session');
    }
    if (msg.message_box?.text) {
      throw hostLoginError(String(msg.message_box.text).trim());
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

/**
 * Coordinates a relay tunnel via hbbs (RequestRelay -> RelayResponse) and then connects to hbbr:21117.
 * Mirrors rustdesk/src/client.rs::request_relay + create_relay so NATed peers work seamlessly.
 */
async function requestRelayViaRendezvous(
  target: IdTarget,
  idDial: { host: string; port: number },
  suggestedRelayServer: string,
  secure: boolean,
  idSocket: EncryptedFramedStream,
  rendezvous: Awaited<ReturnType<typeof startRendezvous>>,
  signal?: AbortSignal,
): Promise<{ peerStream: EncryptedFramedStream; pkBytes?: Uint8Array }> {
  const peerId = target.peerId.replace(/\s+/g, '');
  const uuid = crypto.randomUUID();
  const relayServer = target.relayServer.trim() || suggestedRelayServer.trim();

  const packet = encodeRendezvous({
    request_relay: {
      id: peerId,
      uuid,
      relay_server: relayServer,
      secure,
      licence_key: target.key.trim(),
      conn_type: target.fileTransfer ? ConnTypeValues.FILE_TRANSFER : ConnTypeValues.DEFAULT_CONN,
    },
  });

  async function requestRelay() {
    // Some hbbs versions close the punch-hole socket after the first reply.
    // Keyed sessions keep their independent exchange for the relay request.
    if (!target.key) {
      try {
        return await withAbortClose(idSocket, signal, async () => {
          await idSocket.sendRaw(packet);
          return rendezvous.next(12_000, signal);
        });
      } catch (error) {
        signal?.throwIfAborted();
        if (!idSocket.isClosed) throw error;
      } finally {
        idSocket.close();
      }
    }
    const fresh = await EncryptedFramedStream.connect(idDial.host, idDial.port, 10_000, { signal });
    try {
      return await withAbortClose(fresh, signal, async () => {
        const relay = await startRendezvous(fresh, target.key, `${idDial.host}:${idDial.port}`, rendezvous.secured);
        await fresh.sendRaw(packet);
        return relay.next(12_000, signal);
      });
    } finally {
      fresh.close();
    }
  }

  const resp = await requestRelay();
  if (!resp || !resp.relay_response) {
    throw new Error('id server did not confirm relay request');
  }
  const rr = resp.relay_response;
  const refuse = String(rr.refuse_reason ?? '').trim();
  if (refuse) throw rendezvousRefusalError(refuse, 'rendezvous');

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

  const peerStream = await connectRelayEndpoint(
    finalRelayHost,
    peerId,
    finalUuid,
    target.key.trim(),
    idDial.port,
    target.fileTransfer,
    signal,
  );
  const pkBytes = rr.pk ? new Uint8Array(rr.pk) : undefined;
  return { peerStream, pkBytes };
}

async function connectRelayEndpoint(
  relayHost: string,
  peerId: string,
  uuid: string,
  licenceKey: string,
  idPort: number,
  fileTransfer: boolean | undefined,
  signal?: AbortSignal,
): Promise<EncryptedFramedStream> {
  const relayDial = checkPort(relayHost, defaultRelayPort(idPort));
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
  gatewayTransport?: ConnectedHost['gatewayTransport'];
  hash: HostHash;
  encrypted: boolean;
  permissions: HandshakePermissions;
}

type Dial = (signal: AbortSignal) => Promise<ReadyRoute>;

function routeErrorPriority(error: ErrorPayload): number {
  if (error.stage === 'login' || error.stage === 'admission') return 5;
  if (error.code === 'HOST_REFUSED' || error.code === 'RATE_LIMITED') return 4;
  if (
    error.stage === 'identity' ||
    ['IDENTITY_INVALID', 'RELAY_MISMATCH', 'PEER_NOT_FOUND', 'PEER_OFFLINE', 'TARGET_ADDRESS_BLOCKED', 'TARGET_PORT_BLOCKED'].includes(error.code)
  ) return 3;
  if (error.code === 'PROTOCOL_INVALID' || error.code === 'PROTOCOL_HTTP') return 2;
  if (error.code !== 'UNKNOWN') return 1;
  return 0;
}

function pickPrimaryRouteError(errors: readonly unknown[]): ErrorPayload {
  let best = asAppError(errors[0], 'transport');
  let bestScore = routeErrorPriority(best);
  for (let i = 1; i < errors.length; i++) {
    const candidate = asAppError(errors[i], 'transport');
    const score = routeErrorPriority(candidate);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return { code: best.code, stage: best.stage, detail: best.detail };
}

/** Race handshakes, then authenticate exactly once on the winning connection.
 * Identify the winner by attempt, since UDP and TCP can both return 'direct'. */
async function raceRoutes(
  first: Dial,
  second: Dial,
  preferSecond: boolean,
  signal?: AbortSignal,
  udpRace = false,
): Promise<ReadyRoute> {
  signal?.throwIfAborted();
  const firstAbort = new AbortController();
  const secondAbort = new AbortController();
  let startBackup!: () => void;
  const backupReady = new Promise<void>((resolve) => { startBackup = resolve; });
  const timer = setTimeout(startBackup, 350);
  let winner: { route: ReadyRoute; controller: AbortController } | undefined;
  const attempt = async (dial: Dial, controller: AbortController, preferred: boolean) => {
    const attemptSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    if (!preferred) await backupReady;
    attemptSignal.throwIfAborted();
    try {
      const ready = await dial(attemptSignal);
      if (attemptSignal.aborted) ready.stream.close();
      attemptSignal.throwIfAborted();
      if (winner) {
        ready.stream.close();
        return winner.route;
      }
      winner = { route: ready, controller };
      return ready;
    } catch (err) {
      if (preferred) startBackup();
      throw err;
    }
  };
  try {
    // Keep the AggregateError causes in direct/relay order regardless of the head start.
    const ready = await Promise.any([
      attempt(first, firstAbort, !preferSecond),
      attempt(second, secondAbort, preferSecond),
    ]);
    signal?.throwIfAborted();
    return ready;
  } catch (err) {
    winner?.route.stream.close();
    winner = undefined;
    signal?.throwIfAborted();
    if (err instanceof AggregateError) {
      // Optional UDP must not hide the original gateway's actionable error.
      if (udpRace) throw err.errors[1];
      const reasons = err.errors.map((reason) => reason instanceof Error ? reason.message : String(reason));
      const detail = `Direct connection failed: ${reasons[0]}; relay connection failed: ${reasons[1]}`;
      const primary = pickPrimaryRouteError(err.errors);
      throw Object.assign(new AggregateError(err.errors, detail), {
        code: primary.code,
        stage: primary.stage,
        detail,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (winner?.controller !== firstAbort) firstAbort.abort();
    if (winner?.controller !== secondAbort) secondAbort.abort();
    startBackup();
  }
}

export async function connectViaId(
  target: IdTarget,
  codecs: CodecCaps,
  signal?: AbortSignal,
): Promise<ConnectedHost> {
  const config = getRuntimeConfig();
  // The optional UDP transport never participates in legacy unkeyed sessions.
  const udp = config.udpPunchEnabled && !target.forceRelay && !config.defaultForceRelay &&
    !target.fileTransfer && isValidServerPublicKey(target.key) && canStartUdpHelper();
  const ready = udp
    ? await raceRoutes(
      attempt => prepareUdpRoute(target, attempt),
      attempt => prepareTcpRoute(target, attempt),
      target.preferRelay === true, signal, true,
    )
    : await prepareTcpRoute(target, signal);
  try {
    const connected = await withAbortClose(ready.stream, signal, () => loginHost(
      ready.stream, ready.hash, target.peerId.replace(/\s+/g, ''), target, codecs, ready.encrypted,
      ready.route, ready.permissions,
    ));
    if (ready.gatewayTransport) connected.gatewayTransport = ready.gatewayTransport;
    return connected;
  } catch (error) {
    ready.stream.close();
    throw error;
  }
}

// A UDP punch and a TCP punch cannot share an hbbs request. The host chooses
// one socket type from udp_port, and the two mappings need not share a port.
async function prepareUdpRoute(target: IdTarget, attempt: AbortSignal): Promise<ReadyRoute> {
  const signal = AbortSignal.any([attempt, AbortSignal.timeout(5500)]);
  const peerId = target.peerId.replace(/\s+/g, '');
  const idDial = checkPort(target.idServer.trim(), RENDEZVOUS_PORT);
  if (!peerId || !target.idServer.trim()) throw new Error('Missing UDP rendezvous target');
  await access(getRuntimeConfig().udpKcpBin, constants.X_OK);
  const idSocket = await EncryptedFramedStream.connect(idDial.host, idDial.port, 3000, { signal });
  let mapping: Awaited<ReturnType<typeof probeUdpMapping>> | undefined;
  try {
    return await withAbortClose(idSocket, signal, async () => {
      const server = `${idDial.host}:${idDial.port}`;
      const rendezvous = await startRendezvous(idSocket, target.key, server);
      mapping = await probeUdpMapping(idSocket.remoteAddress ?? '', idDial.port, signal);
      await idSocket.sendRaw(encodeRendezvous({ punch_hole_request: {
        id: peerId, licence_key: target.key.trim(), nat_type: NatTypeValues.UNKNOWN_NAT,
        conn_type: ConnTypeValues.DEFAULT_CONN, udp_port: mapping.mappedPort, version: '1.5.5',
      } }));
      const { punch_hole_response: ph } = await rendezvous.next(3000, signal);
      if (!ph?.is_udp || ph.other_failure?.trim() || ph.failure !== undefined || !ph.socket_addr?.length) {
        throw new Error('ID server did not confirm UDP punch');
      }
      const peer = decodeAddrMangle(ph.socket_addr);
      if (!peer) throw new Error('Invalid UDP peer endpoint');
      const signPk = peerSignKey(target.key, ph.pk, peerId);
      if (!signPk) throw new Error('UDP requires a verified peer signing key');
      idSocket.close();
      const stream = mapping.connect(peer);
      const permissions = initialPermissions();
      const handshake = await withAbortClose(stream, signal, () => readUntilHash(stream, signPk, peerId, permissions));
      signal.throwIfAborted();
      if (!handshake.encrypted || !stream.isSecured()) throw new Error('UDP requires an encrypted host session');
      return { stream, route: 'direct', gatewayTransport: 'udp-kcp', permissions, ...handshake };
    });
  } catch (error) {
    mapping?.close();
    throw error;
  } finally {
    idSocket.close();
  }
}

async function prepareTcpRoute(
  target: IdTarget,
  signal?: AbortSignal,
  allowKeyExchangeRetry = true,
): Promise<ReadyRoute> {
  const peerId = target.peerId.replace(/\s+/g, '');
  const idServer = target.idServer.trim();
  const forceRelay = target.forceRelay || getRuntimeConfig().defaultForceRelay;
  if (!peerId) throw new Error('peer id is empty');
  if (!idServer) throw new Error('id server is empty');

  const idDial = checkPort(idServer, RENDEZVOUS_PORT);
  const rendezvousCacheKey = `${idDial.host}:${idDial.port}`;
  const idSocket = await EncryptedFramedStream.connect(idDial.host, idDial.port, 10_000, { signal });
  const closeId = () => idSocket.close();
  signal?.addEventListener('abort', closeId, { once: true });

  let peerStream: EncryptedFramedStream | null = null;
  try {
    signal?.throwIfAborted();
    const rendezvous = await startRendezvous(idSocket, target.key, rendezvousCacheKey, !allowKeyExchangeRetry);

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
      const msg = await rendezvous.next(remaining, signal);

      if (msg.punch_hole_response) {
        const ph = msg.punch_hole_response;
        const addrBytes = ph.socket_addr?.length ? ph.socket_addr : ph.socket_addr_v6;
        const relayHint = String(ph.relay_server ?? '').trim();

        if (ph.other_failure?.trim() || ph.failure !== undefined || !addrBytes?.length) {
          throw rendezvousRefusalError(punchHoleFailureMessage(ph), 'rendezvous');
        }

        const signedPk = ph.pk ? new Uint8Array(ph.pk) : undefined;
        const signPk = peerSignKey(target.key, signedPk, peerId);

        if (target.key) idSocket.close();
        const prepareRelay = async (attemptSignal?: AbortSignal): Promise<ReadyRoute> => {
          const relay = await requestRelayViaRendezvous(
            target, idDial, relayHint, Boolean(signPk), idSocket, rendezvous, attemptSignal,
          );
          try {
            const finalSignPk = signPk ?? peerSignKey(target.key, relay.pkBytes, peerId);
            const permissions = initialPermissions();
            const handshake = await withAbortClose(relay.peerStream, attemptSignal,
              () => readUntilHash(relay.peerStream, finalSignPk, peerId, permissions));
            attemptSignal?.throwIfAborted();
            return { stream: relay.peerStream, route: 'relay', permissions, ...handshake };
          } catch (err) {
            relay.peerStream.close();
            throw err;
          }
        };
        const decodedAddr = forceRelay || ph.is_udp ? null : decodeAddrMangle(new Uint8Array(addrBytes));
        const ready = decodedAddr ? await raceRoutes(async (attemptSignal) => {
          const stream = await EncryptedFramedStream.connect(
            decodedAddr.host, decodedAddr.port, 3_500, { signal: attemptSignal, peerConnection: true },
          );
          try {
            const permissions = initialPermissions();
            const handshake = await withAbortClose(stream, attemptSignal,
              () => readUntilHash(stream, signPk, peerId, permissions));
            attemptSignal.throwIfAborted();
            return { stream, route: 'direct', permissions, ...handshake };
          } catch (err) {
            stream.close();
            throw err;
          }
        }, prepareRelay, target.preferRelay === true, signal) : await prepareRelay(signal);
        idSocket.close();
        return ready;
      }

      if (msg.relay_response) {
        const rr = msg.relay_response;
        const refuse = String(rr.refuse_reason ?? '').trim();
        if (refuse) throw rendezvousRefusalError(refuse, 'rendezvous');

        const uuid = String(rr.uuid ?? '');
        if (!isValidRelayUuid(uuid)) {
          throw new Error('invalid relay uuid');
        }

        const relayHost =
          target.relayServer.trim() || String(rr.relay_server ?? '').trim() || idDial.host;
        if (!relayHost) throw new Error('relay server is empty');

        peerStream = await connectRelayEndpoint(
          relayHost,
          peerId,
          uuid,
          target.key.trim(),
          idDial.port,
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
          return { stream: activeRelay, hash, encrypted, route: 'relay', permissions };
        });
      }
    }

    throw new Error('timed out waiting for rendezvous response');
  } catch (err) {
    idSocket.close();
    if (peerStream) peerStream.close();
    if (allowKeyExchangeRetry && err instanceof UnexpectedKeyExchangeError) {
      return prepareTcpRoute(target, signal, false);
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', closeId);
  }
}
