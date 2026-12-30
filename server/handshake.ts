import { initialPermissions, updateHandshakePermissions, type HandshakePermissions } from '../shared/peer.ts';
import crypto from 'node:crypto';
import nacl from 'tweetnacl';
import {
  type EncryptedFramedStream,
  KX_PARAMS_DOMAIN,
  kxVersionFor,
} from './bytesCodec.ts';
import {
  decodeIdPk,
  decodeKxParams,
  decodeMessage,
  decodeRendezvous,
  encodeMessage,
  encodeRendezvous,
} from '../shared/protos.ts';

export interface HostHash {
  salt: string;
  challenge: string;
}

/**
 * Decodes a standard base64 Ed25519 server public key (must be 32 bytes).
 */
export function rsPublicKey(keyB64: string): Uint8Array {
  const trimmed = keyB64.trim();
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length !== 32) {
    throw new Error('server public key must be 32 bytes of standard base64');
  }
  return new Uint8Array(decoded);
}

/**
 * Generates an ephemeral Curve25519 keypair + random 32-byte symmetric key,
 * sealing the symmetric key to theirPk with a 24-byte zero nonce (matching hbb_common).
 */
export function createSymmetricKeyMsg(theirPk: Uint8Array): {
  asymmetric: Uint8Array;
  symmetric: Uint8Array;
  key: Uint8Array;
} {
  const pair = nacl.box.keyPair();
  const key = new Uint8Array(crypto.randomBytes(32));
  const zeroNonce = new Uint8Array(24);
  const symmetric = nacl.box(key, zeroNonce, theirPk, pair.secretKey);
  return {
    asymmetric: pair.publicKey,
    symmetric,
    key,
  };
}

export type { HandshakePermissions } from '../shared/peer.ts';

function throwIfHostRefused(msg: ReturnType<typeof decodeMessage>): void {
  const reason = String(msg.misc?.close_reason ?? '').trim() || String(msg.message_box?.text ?? '').trim();
  if (reason) throw new Error(reason);
}

async function recvHash(stream: EncryptedFramedStream, permissions: HandshakePermissions, timeoutMs = 10_000): Promise<HostHash> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const raw = await stream.next(remaining);
    if (!raw) throw new Error('host closed the connection before sending Hash');
    const msg = decodeMessage(raw);
    updateHandshakePermissions(permissions, msg.misc?.permission_info);
    throwIfHostRefused(msg);
    if (msg.hash) {
      return {
        salt: String(msg.hash.salt ?? ''),
        challenge: String(msg.hash.challenge ?? ''),
      };
    }
  }
  throw new Error('timed out waiting for host Hash');
}

/**
 * Reads the initial Hash (direct plaintext) or SignedId (NaCl handshake) from the host.
 */
export async function readUntilHash(
  stream: EncryptedFramedStream,
  peerSignPk: Uint8Array | null,
  expectedId: string,
  permissions: HandshakePermissions = initialPermissions(),
): Promise<{ hash: HostHash; encrypted: boolean }> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const raw = await stream.next(remaining);
    if (!raw) throw new Error('host closed the connection during handshake');
    const msg = decodeMessage(raw);
    updateHandshakePermissions(permissions, msg.misc?.permission_info);
    throwIfHostRefused(msg);

    if (msg.hash) {
      if (peerSignPk) throw new Error('peer signature is required before the Hash challenge');
      return {
        hash: {
          salt: String(msg.hash.salt ?? ''),
          challenge: String(msg.hash.challenge ?? ''),
        },
        encrypted: false,
      };
    }

    if (msg.signed_id) {
      const signedBytes = new Uint8Array(msg.signed_id.id ?? []);
      let opened: { id: string; pk: Uint8Array; kx_version: number } | null = null;

      if (peerSignPk) {
        if (peerSignPk.length !== 32) throw new Error('peer sign public key length is invalid');
        const verified = nacl.sign.open(signedBytes, peerSignPk);
        if (!verified) throw new Error('peer signature verification failed');
        const parsed = decodeIdPk(verified);
        if (parsed.pk.length !== 32) throw new Error('peer signed public key length is invalid');
        if (expectedId && parsed.id !== expectedId) throw new Error('peer signed identity does not match the requested ID');
        opened = parsed;
      }

      if (!opened) {
        // Preserve legacy direct connections without a trusted peer key. A failed
        // check against an existing key must never reach this compatibility path.
        await stream.sendRaw(encodeMessage({ public_key: {} }));
        const hash = await recvHash(stream, permissions);
        return { hash, encrypted: false };
      }

      const { asymmetric, symmetric, key } = createSymmetricKeyMsg(opened.pk);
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

    if (msg.misc?.permission_info) continue;
    throw new Error('expected Hash or SignedId, got another message');
  }
  throw new Error('timed out waiting for host handshake');
}

/**
 * Verifies the rendezvous server's signed IdPk for the peer.
 */
export function peerSignKey(
  serverKeyB64: string,
  signedPk: Uint8Array | undefined,
  expectedPeerId: string,
): Uint8Array | null {
  if (!serverKeyB64.trim()) return null;
  const rsPk = rsPublicKey(serverKeyB64);
  if (!signedPk?.length) throw new Error('identity server did not provide a signed peer public key');
  const verified = nacl.sign.open(signedPk, rsPk);
  if (!verified) {
    throw new Error('identity server signature verification failed');
  }
  const opened = decodeIdPk(verified);
  const normalizedExpected = expectedPeerId.replace(/\s+/g, '');
  if (opened.id !== normalizedExpected) {
    throw new Error(`identity server signed a different id (${opened.id})`);
  }
  if (opened.pk.length !== 32) {
    throw new Error('peer sign public key length is invalid');
  }
  return opened.pk;
}

const RENDEZVOUS_TTL_MS = 10 * 60_000;
const MAX_RENDEZVOUS_CACHE_ENTRIES = 512;
type RendezvousEntry = { secured: boolean; expiresAt: number };
const rendezvousCache = new Map<string, RendezvousEntry>();

/**
 * Sizes the initial hbbs KeyExchange probe window from the measured TCP connect RTT:
 * fast LAN/regional links skip most of the 700ms stall against open-source hbbs, while
 * high-RTT WAN links keep the full 700ms allowance for Pro servers that initiate KeyExchange.
 */
export function rendezvousProbeTimeoutMs(connectRttMs: number): number {
  if (!Number.isFinite(connectRttMs) || connectRttMs <= 0) return 700;
  return Math.min(700, Math.max(250, Math.round(connectRttMs * 3 + 100)));
}

export function clearRendezvousKeyExchangeCache(): void {
  rendezvousCache.clear();
}

function cachedRendezvous(endpoint: string, now = Date.now()): RendezvousEntry | undefined {
  const entry = rendezvousCache.get(endpoint);
  if (!entry) return;
  rendezvousCache.delete(endpoint);
  if (entry.expiresAt <= now) return;
  rendezvousCache.set(endpoint, entry);
  return entry;
}

export function isRendezvousKeyExchangeAbsent(endpoint: string, now = Date.now()): boolean {
  return cachedRendezvous(endpoint.trim().toLowerCase(), now)?.secured === false;
}

function rememberRendezvous(endpoint: string, secured: boolean) {
  // A delayed plaintext response cannot overwrite a concurrently verified exchange.
  if (!secured && cachedRendezvous(endpoint)?.secured) return;
  rendezvousCache.delete(endpoint);
  if (rendezvousCache.size >= MAX_RENDEZVOUS_CACHE_ENTRIES) {
    const oldest = rendezvousCache.keys().next().value;
    if (oldest !== undefined) rendezvousCache.delete(oldest);
  }
  rendezvousCache.set(endpoint, { secured, expiresAt: Date.now() + RENDEZVOUS_TTL_MS });
}

export class UnexpectedKeyExchangeError extends Error {
  constructor() {
    super('rendezvous server initiated key exchange');
  }
}

/** An optional probe timeout alone says nothing about the server's capabilities. */
export async function startRendezvous(
  stream: EncryptedFramedStream,
  keyB64: string,
  server: string,
  requireExchange = false,
) {
  const endpoint = server.trim().toLowerCase();
  const keyed = Boolean(keyB64.trim());
  const cached = keyed ? cachedRendezvous(endpoint) : undefined;
  const required = requireExchange || cached?.secured === true;
  const probe = keyed && (required || !cached);
  const secured = probe && await secureRendezvous(
    stream, keyB64, required ? 1_500 : rendezvousProbeTimeoutMs(stream.connectRttMs),
  );
  if (!secured && (required || (keyed && cachedRendezvous(endpoint)?.secured))) {
    throw new Error('Required rendezvous key exchange did not complete');
  }
  if (secured) rememberRendezvous(endpoint, true);

  let answered = false;
  const next = async (timeoutMs: number, signal?: AbortSignal) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let raw: Buffer | null;
      try {
        raw = await stream.next(Math.max(1, deadline - Date.now()));
        if (!raw) throw new Error('id server closed the connection');
      } catch (error) {
        // Only an unanswered request on this exact cached attempt can invalidate it.
        if (!answered && !signal?.aborted && !required && cached && rendezvousCache.get(endpoint) === cached) {
          rendezvousCache.delete(endpoint);
        }
        throw error;
      }
      const message = decodeRendezvous(raw);
      if (message.key_exchange) {
        if (keyed && !secured) {
          if (!cachedRendezvous(endpoint)?.secured) rendezvousCache.delete(endpoint);
          throw new UnexpectedKeyExchangeError();
        }
        continue;
      }
      if (!answered && (message.punch_hole_response || message.relay_response)) {
        answered = true;
        if (probe && !secured) rememberRendezvous(endpoint, false);
      }
      return message;
    }
    throw new Error('timed out waiting for rendezvous response');
  };
  return { secured, next };
}

async function secureRendezvous(
  stream: EncryptedFramedStream,
  keyB64: string,
  probeTimeoutMs: number,
): Promise<boolean> {
  const rsPk = rsPublicKey(keyB64);
  let raw: Buffer | null;
  try {
    raw = await stream.next(probeTimeoutMs);
  } catch (err) {
    // Open-source hbbs servers do not initiate KeyExchange on TCP 21116;
    // they wait for the client to send PunchHoleRequest first while still
    // signing peer keys with the server key.
    if (err instanceof Error && /timed out/i.test(err.message)) return false;
    throw err;
  }
  if (!raw) throw new Error('rendezvous server closed connection during key exchange');
  const msg = decodeRendezvous(raw);
  const ex = msg.key_exchange;
  if (!ex) {
    return false;
  }
  const keys = ex.keys ?? [];
  if (keys.length !== 1) {
    throw new Error(`expected 1 key in KeyExchange, got ${keys.length}`);
  }
  const their = nacl.sign.open(new Uint8Array(keys[0]), rsPk);
  if (!their || their.length !== 32) {
    throw new Error('key mismatch: rendezvous server key signature is invalid');
  }

  const version = Number(ex.version ?? 0);
  const signedParams = ex.signed_params;
  if ((their[31] & 0x80) !== 0 || (signedParams && signedParams.length > 0)) {
    if (!signedParams || signedParams.length === 0) {
      throw new Error('missing signed_params in rendezvous KeyExchange');
    }
    const openedParams = nacl.sign.open(new Uint8Array(signedParams), rsPk);
    if (!openedParams || openedParams.length < KX_PARAMS_DOMAIN.length) {
      throw new Error('invalid signed_params signature in rendezvous KeyExchange');
    }
    const prefix = Buffer.from(openedParams.subarray(0, KX_PARAMS_DOMAIN.length));
    if (!prefix.equals(KX_PARAMS_DOMAIN)) {
      throw new Error('invalid signed_params domain prefix');
    }
    const params = decodeKxParams(openedParams.subarray(KX_PARAMS_DOMAIN.length));
    if (
      params.version !== version ||
      !Buffer.from(params.pk).equals(Buffer.from(their))
    ) {
      throw new Error('signed_params mismatch in rendezvous KeyExchange');
    }
  }

  const { asymmetric, symmetric, key } = createSymmetricKeyMsg(their);
  const picked = kxVersionFor(version);
  await stream.sendRaw(
    encodeRendezvous({
      key_exchange: {
        keys: [Buffer.from(asymmetric), Buffer.from(symmetric)],
        version: picked,
      },
    }),
  );

  stream.setNegotiatedKey(key, true, {
    initiatorPk: asymmetric,
    responderPk: their,
    advertised: version,
    picked,
  });

  return true;
}
