// Copyright (C) 2026 suijiafeng. Licensed under AGPL-3.0-only.

import type { WebSocket } from 'ws';
import { AUDIO_QUEUE_LIMIT_BYTES } from './videoBuffer.ts';
import { logSessionReply } from './errorLog.ts';

export type MediaTransportKind = 'ws' | 'webrtc';

export interface GatewayMediaChannel {
  readonly kind: Exclude<MediaTransportKind, 'ws'>;
  sendVideo(frame: Uint8Array, isKey: boolean): void;
  /** Returns true when sent over the upgraded channel, or false to fall back to WS for this audio packet. */
  sendAudio(frame: Uint8Array): boolean;
  getVideoQueuedBytes(): number;
  /** Undefined while audio is routed over the anchor WebSocket. */
  getAudioQueuedBytes(): number | undefined;
  close(): void;
}

/** Control and file traffic stay on the WebSocket, which also carries media during fallback. */
export interface GatewayClientTransport {
  readonly mediaKind: MediaTransportKind;
  sendControl(payload: Record<string, unknown>): void;
  sendControlReliable(payload: Record<string, unknown> | Uint8Array): Promise<void>;
  sendVideo(frame: Uint8Array, isKey: boolean): void;
  sendAudio(frame: Uint8Array): void;
  getVideoQueuedBytes(): number;
  getAudioQueuedBytes(binary?: boolean): number;
  attachMedia(channel: GatewayMediaChannel): void;
  detachMedia(reason?: string): boolean;
  close(code?: number): void;
  terminate(): void;
}

export type MediaChange = { kind: 'webrtc' } | { kind: 'ws'; reason: string };

export interface WebSocketTransportOptions {
  onVideoSent?: () => void;
  onMediaChange?: (change: MediaChange) => void;
}

export function createWebSocketTransport(
  ws: WebSocket,
  options: WebSocketTransportOptions = {},
): GatewayClientTransport {
  let media: GatewayMediaChannel | null = null;

  const detachMedia = (reason = 'detached'): boolean => {
    if (!media) return false;
    const previous = media;
    media = null;
    try {
      previous.close();
    } catch {
      // Ignore teardown errors for an already-closed media channel.
    }
    options.onMediaChange?.({ kind: 'ws', reason });
    return true;
  };

  const sendBinaryWs = (frame: Uint8Array) => {
    if (ws.readyState !== ws.OPEN) return false;
    ws.send(frame, { binary: true });
    return true;
  };

  return {
    get mediaKind(): MediaTransportKind {
      return media ? media.kind : 'ws';
    },

    sendControl(payload: Record<string, unknown>) {
      logSessionReply(payload);
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(payload));
      }
    },

    sendControlReliable(payload: Record<string, unknown> | Uint8Array): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        ws.send(payload instanceof Uint8Array ? payload : JSON.stringify(payload), error => (error ? reject(error) : resolve()));
      });
    },

    sendVideo(frame: Uint8Array, isKey: boolean) {
      if (media) {
        try {
          media.sendVideo(frame, isKey);
        } catch {
          // This frame was admitted against RTC's queue and may be partially sent.
          // The fallback pipeline requests a new key under the WS queue budget.
          detachMedia('video-send-failed');
          return;
        }
      } else if (!sendBinaryWs(frame)) return;
      options.onVideoSent?.();
    },

    sendAudio(frame: Uint8Array) {
      if (media) {
        try {
          if (media.sendAudio(frame)) return;
        } catch {
          detachMedia('audio-send-failed');
        }
      }
      // The channel can fail after admission against the RTC queue.
      if (ws.bufferedAmount < AUDIO_QUEUE_LIMIT_BYTES) sendBinaryWs(frame);
    },

    getVideoQueuedBytes(): number {
      return media ? media.getVideoQueuedBytes() : ws.bufferedAmount;
    },

    getAudioQueuedBytes(binary = true): number {
      return binary ? media?.getAudioQueuedBytes() ?? ws.bufferedAmount : ws.bufferedAmount;
    },

    attachMedia(channel: GatewayMediaChannel) {
      if (media === channel) return;
      if (media) {
        try {
          media.close();
        } catch {
          // Ignore teardown errors when replacing a previous media channel.
        }
      }
      media = channel;
      options.onMediaChange?.({ kind: channel.kind });
    },

    detachMedia,

    close(code = 1000) {
      if (media) {
        const previous = media;
        media = null;
        try {
          previous.close();
        } catch {
          // Ignore teardown errors during session close.
        }
      }
      if (ws.readyState === ws.OPEN) {
        ws.close(code);
      }
    },

    terminate() {
      if (media) {
        const previous = media;
        media = null;
        try {
          previous.close();
        } catch {
          // Ignore teardown errors during session terminate.
        }
      }
      ws.terminate();
    },
  };
}
