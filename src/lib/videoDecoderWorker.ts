import {
  applyHardwareFallbackSnapshot,
  applyResolvedDecoderPrefs,
  applyResolvedHardwarePrefs,
  RemoteDecoder,
  type CheckStallOptions,
  type CodecProbeEntry,
  type DecoderMetrics,
  type HardwareFallbackEntrySnapshot,
  type HardwareFallbackSnapshot,
  type RefreshState,
  type ResolvedDecoderPrefs,
} from './decoder';
import type { VideoPacket } from './protocol';
import type { CaretLocation } from './caretBlink';
import type { Point } from './mapping';

export type WorkerInMessage =
  | {
      type: 'init';
      canvas: OffscreenCanvas;
      preferWebGL: boolean;
      lowLatency: boolean;
      initialRefresh: RefreshState;
      timeOrigin: number;
      hardwarePrefs?: Partial<Record<CodecProbeEntry['name'], HardwareAcceleration>>;
      decoderPrefs?: Partial<ResolvedDecoderPrefs>;
      hardwareBackoff?: HardwareFallbackSnapshot;
    }
  | { type: 'push'; packet: VideoPacket }
  | { type: 'warmUp' }
  | { type: 'gap' }
  | { type: 'watchCaret'; id: number; point: Point; deadlineEpochMs: number }
  | { type: 'cancelCaret' }
  | { type: 'redraw' }
  | ({ type: 'checkStall' } & CheckStallOptions)
  | { type: 'close'; preserveFrame?: boolean };

export type WorkerOutMessage =
  | { type: 'output'; width: number; height: number; renderedCount: number; renderedAtEpochMs: number; paintByEpochMs?: number; metrics: DecoderMetrics }
  | { type: 'metrics'; metrics: DecoderMetrics }
  | { type: 'caretBlink'; id: number; location: CaretLocation }
  | { type: 'error'; message: string }
  | { type: 'needRefresh' }
  | { type: 'surfaceLost' }
  | { type: 'hardwareFallback'; key: string; entry: HardwareFallbackEntrySnapshot | null };

let canvas: OffscreenCanvas | null = null;
let decoder: RemoteDecoder | null = null;
let generation = 0;
let received = 0;

export type WorkerReply = WorkerOutMessage & { generation: number; received: number };

function post(msg: WorkerOutMessage): void {
  (self as unknown as { postMessage(message: WorkerReply): void }).postMessage({ ...msg, generation, received });
}

self.addEventListener('message', (event: MessageEvent<WorkerInMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'init': {
      decoder?.close();
      applyResolvedHardwarePrefs(msg.hardwarePrefs);
      applyResolvedDecoderPrefs(msg.decoderPrefs);
      applyHardwareFallbackSnapshot(msg.hardwareBackoff);
      canvas = msg.canvas;
      const offset = msg.timeOrigin - performance.timeOrigin;
      const initialRefresh = msg.initialRefresh;
      if (initialRefresh.waitingSinceMs !== null) initialRefresh.waitingSinceMs += offset;
      initialRefresh.lastRefreshMs += offset;
      decoder = new RemoteDecoder(
        {
          onOutput: (width, height, renderedCount, nowMs, paintByEpochMs) => {
            if (!decoder) return;
            post({
              type: 'output',
              width,
              height,
              renderedCount,
              renderedAtEpochMs: performance.timeOrigin + nowMs,
              paintByEpochMs,
              metrics: decoder.getMetrics(),
            });
          },
          onError: (message) => {
            post({ type: 'error', message });
            if (decoder) post({ type: 'metrics', metrics: decoder.getMetrics() });
          },
          onNeedRefresh: () => {
            post({ type: 'needRefresh' });
          },
          onSurfaceLost: () => {
            post({ type: 'surfaceLost' });
          },
          onHardwareFallbackChange: (key, entry) => {
            post({ type: 'hardwareFallback', key, entry });
          },
        },
        { preferWebGL: msg.preferWebGL, lowLatency: msg.lowLatency, initialRefresh },
      );
      decoder.warmUp(canvas);
      break;
    }
    case 'warmUp': {
      if (decoder && canvas) decoder.warmUp(canvas);
      break;
    }
    case 'push': {
      received++;
      if (decoder && canvas) {
        decoder.push(msg.packet, canvas);
        // Decode-only packets have no paint reply to return port credit.
        // Waiting for the next poll could drop the deltas needed to catch up.
        if (msg.packet.decodeOnlyUntilEpochMs !== undefined) {
          post({ type: 'metrics', metrics: decoder.getMetrics() });
        }
      }
      break;
    }
    case 'gap':
      decoder?.handlePacketLoss();
      break;
    case 'watchCaret': {
      decoder?.watchCaret(msg.point, location => post({ type: 'caretBlink', id: msg.id, location }),
        msg.deadlineEpochMs - performance.timeOrigin);
      break;
    }
    case 'cancelCaret': {
      decoder?.cancelCaret();
      break;
    }
    case 'redraw': {
      decoder?.redraw();
      break;
    }
    case 'checkStall': {
      if (decoder) {
        decoder.checkStall(msg);
        post({ type: 'metrics', metrics: decoder.getMetrics() });
      }
      break;
    }
    case 'close': {
      generation++;
      received = 0;
      if (decoder) {
        decoder.close(msg.preserveFrame === true);
        post({ type: 'metrics', metrics: decoder.getMetrics() });
      }
      break;
    }
  }
});
