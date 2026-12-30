// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isIPv4 } from 'node:net';
import { Duplex } from 'node:stream';
import { decodeRendezvous, encodeRendezvous } from '../shared/protos.ts';
import { EncryptedFramedStream } from './bytesCodec.ts';
import { getRuntimeConfig } from './config.ts';
import { targetAddressAllowed, targetPortAllowed } from './security.ts';

// Per gateway process, independent of the browser connection quotas. Include
// probes, established streams and children still shutting down in the count.
let activeHelpers = 0;
const helperStarts: number[] = [];

export function canStartUdpHelper(): boolean {
  const config = getRuntimeConfig();
  if (!config.udpPunchEnabled || activeHelpers >= config.udpKcpConcurrency) return false;
  const cutoff = performance.now() - 60_000;
  while (helperStarts.length && helperStarts[0] <= cutoff) helperStarts.shift();
  return helperStarts.length < config.udpKcpStartsPerMinute;
}

// The child has no listener. It owns one UDP mapping for the entire session.
// Stdin: hbbs IPv4:port, length-prefixed NAT request, peer IPv4:port, raw stream.
// Stdout: length-prefixed NAT response, raw stream. All integers are big endian.
function endpoint(host: string, port: number, peer: boolean): Buffer {
  const config = getRuntimeConfig();
  if (!isIPv4(host) || !targetAddressAllowed(host, config.allowPrivateTargets) ||
      !targetPortAllowed(port, peer, config)) {
    throw new Error('UDP target is not allowed');
  }
  const address = Buffer.alloc(6);
  address.set(host.split('.').map(Number));
  address.writeUInt16BE(port, 4);
  return address;
}

export async function readExactly(pipe: Duplex, size: number, signal: AbortSignal): Promise<Buffer> {
  for (;;) {
    signal.throwIfAborted();
    const bytes: Buffer | null = pipe.read(size);
    if (bytes) {
      if (bytes.length !== size) throw new Error('UDP mapping probe failed');
      return bytes;
    }
    if (pipe.destroyed || pipe.readableEnded) throw new Error('UDP mapping probe failed');
    await once(pipe, 'readable', { signal });
  }
}

export async function probeUdpMapping(serverIp: string, port: number, signal: AbortSignal) {
  signal.throwIfAborted();
  // Pin the probe to the already resolved, connected and approved TCP hbbs IP.
  const server = endpoint(serverIp, port, false);
  // Re-check after rendezvous. There is no await between admission and spawn.
  if (!canStartUdpHelper()) throw new Error('UDP helper unavailable');
  const child = spawn(getRuntimeConfig().udpKcpBin, [], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: {},
  });
  activeHelpers++;
  helperStarts.push(performance.now());
  let reapTimer: NodeJS.Timeout | undefined;
  child.once('close', () => {
    clearTimeout(reapTimer);
    activeHelpers--;
  });
  // A failed spawn may not create stdio pipes. Account for the attempt and
  // let the regular route race handle it without touching missing streams.
  try {
    await once(child, 'spawn');
  } catch (cause) {
    throw new Error('UDP helper failed to start', { cause });
  }
  const pipe = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const closed = new AbortController();
  const terminate = () => {
    if (closed.signal.aborted) return;
    closed.abort();
    if (child.exitCode !== null || child.signalCode !== null) return;
    // Allow the helper's 250 ms FIN window, then reclaim a wedged child.
    reapTimer = setTimeout(() => child.kill('SIGKILL'), 1000).unref();
    child.kill();
  };
  const stop = () => { terminate(); pipe.destroy(); };
  child.on('error', stop);
  pipe.on('error', stop);
  pipe.once('end', stop);
  pipe.once('close', terminate);
  const mappingSignal = AbortSignal.any([signal, closed.signal, AbortSignal.timeout(1500)]);
  try {
    // Keep the probe larger than a port-only TestNatResponse.
    const test = encodeRendezvous({ test_nat_request: { serial: 0x10000000 } });
    const length = Buffer.alloc(2);
    length.writeUInt16BE(test.length);
    pipe.write(Buffer.concat([server, length, test]));
    const size = (await readExactly(pipe, 2, mappingSignal)).readUInt16BE();
    if (size < 1 || size > 1500) throw new Error('Invalid UDP mapping response size');
    const reply = decodeRendezvous(await readExactly(pipe, size, mappingSignal));
    const mappedPort = reply.test_nat_response?.port;
    if (!mappedPort || mappedPort < 1 || mappedPort > 65535) throw new Error('Invalid UDP mapping port');
    return {
      mappedPort,
      connect(peer: { host: string; port: number }) {
        signal.throwIfAborted();
        if (pipe.destroyed) throw new Error('UDP bridge closed before peer handshake');
        pipe.write(endpoint(peer.host, peer.port, true));
        return new EncryptedFramedStream(pipe, 0, peer.host);
      },
      close: stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}
