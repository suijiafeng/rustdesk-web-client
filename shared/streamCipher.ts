import { Buffer } from 'buffer';
import nacl from 'tweetnacl';
import { blake2b } from '@noble/hashes/blake2.js';

export const KX_VERSION_LATEST = 1;
export const KX_PARAMS_DOMAIN = Buffer.from('rdkx-params', 'utf8');
const KX_SPLIT_DOMAIN = Buffer.from('rdkx-spl', 'utf8');

export interface KxTranscript {
  initiatorPk: Uint8Array;
  responderPk: Uint8Array;
  advertised: number;
  picked: number;
}

export function kxVersionFor(advertised: number): number {
  return Math.min(advertised >>> 0, KX_VERSION_LATEST);
}

function makeSeqNonce(seq: bigint): Uint8Array {
  const nonce = new Uint8Array(24);
  const view = new DataView(nonce.buffer);
  view.setBigUint64(0, seq, true);
  return nonce;
}

/**
 * Derives directional split keys for kx_version = 1 matching hbb_common::tcp::Encrypt::new_split:
 * BLAKE2b-256(key=sharedKey, "rdkx-spl" || dirByte || advertised_le32 || picked_le32 || initiatorPk || responderPk)
 */
export function deriveSplitKeys(
  key: Uint8Array,
  transcript: KxTranscript,
): { initiatorToResponder: Uint8Array; responderToInitiator: Uint8Array } {
  const meta = Buffer.alloc(8);
  meta.writeUInt32LE(transcript.advertised >>> 0, 0);
  meta.writeUInt32LE(transcript.picked >>> 0, 4);

  const derive = (dirByte: number): Uint8Array => {
    const input = Buffer.concat([
      KX_SPLIT_DOMAIN,
      Buffer.from([dirByte]),
      meta,
      Buffer.from(transcript.initiatorPk),
      Buffer.from(transcript.responderPk),
    ]);
    return blake2b(input, { key, dkLen: 32 });
  };

  return {
    initiatorToResponder: derive(1),
    responderToInitiator: derive(2),
  };
}

export class StreamCipher {
  private sendKey: Uint8Array;
  private recvKey: Uint8Array;
  private sendSeq = 0n;
  private recvSeq = 0n;

  constructor(sendKey: Uint8Array, recvKey: Uint8Array) {
    this.sendKey = new Uint8Array(sendKey);
    this.recvKey = new Uint8Array(recvKey);
  }

  static fromNegotiated(
    key: Uint8Array,
    isInitiator: boolean,
    transcript: KxTranscript,
  ): StreamCipher {
    if (transcript.picked === 0) {
      return new StreamCipher(key, key);
    }
    if (transcript.picked === 1) {
      const split = deriveSplitKeys(key, transcript);
      return isInitiator
        ? new StreamCipher(split.initiatorToResponder, split.responderToInitiator)
        : new StreamCipher(split.responderToInitiator, split.initiatorToResponder);
    }
    throw new Error(`unsupported kx_version: ${transcript.picked}`);
  }

  seal(plain: Uint8Array): Uint8Array {
    this.sendSeq += 1n;
    return nacl.secretbox(plain, makeSeqNonce(this.sendSeq), this.sendKey);
  }

  open(ciphertext: Uint8Array): Uint8Array {
    if (ciphertext.byteLength <= 1) {
      return ciphertext;
    }
    this.recvSeq += 1n;
    const plain = nacl.secretbox.open(ciphertext, makeSeqNonce(this.recvSeq), this.recvKey);
    if (!plain) {
      throw new Error('decryption failed on encrypted RustDesk stream');
    }
    return plain;
  }
}

/**
 * Generates an ephemeral Curve25519 keypair + random 32-byte symmetric key,
 * sealing the symmetric key to theirPk with a 24-byte zero nonce (matching hbb_common).
 */
export function createSealedSymmetricKey(theirPk: Uint8Array): {
  asymmetric: Uint8Array;
  symmetric: Uint8Array;
  key: Uint8Array;
} {
  const pair = nacl.box.keyPair();
  const key = nacl.randomBytes(32);
  const zeroNonce = new Uint8Array(24);
  const symmetric = nacl.box(key, zeroNonce, theirPk, pair.secretKey);
  return {
    asymmetric: pair.publicKey,
    symmetric,
    key,
  };
}

/**
 * Detects common non-RustDesk server banners/responses (HTTP, HTML, TLS, SSH) on the initial bytes
 * so users receive a clear diagnostic instead of a raw protobuf wire-type error.
 */
export function detectNonRustDeskProtocol(chunk: Uint8Array): 'http' | 'tls' | 'ssh' | null {
  if (!chunk || chunk.length < 4) return null;

  // TLS record header: Handshake (0x16) or Alert (0x15) with TLS 1.0..1.3 version bytes (0x03 0x01..0x04)
  if (
    (chunk[0] === 0x16 || chunk[0] === 0x15) &&
    chunk[1] === 0x03 &&
    chunk[2] >= 0x00 &&
    chunk[2] <= 0x04
  ) {
    return 'tls';
  }

  const head = Buffer.from(chunk.subarray(0, Math.min(chunk.length, 32))).toString('ascii');
  if (
    /^(?:HTTP\/\d\.\d|GET |POST |HEAD |PUT |DELETE |OPTIONS |<!DOCTYPE|<html|400 Bad Request|404 Not Found)/i.test(
      head,
    )
  ) {
    return 'http';
  }
  if (/^SSH-\d\.\d/i.test(head)) {
    return 'ssh';
  }
  return null;
}
