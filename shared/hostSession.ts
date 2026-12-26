import { encodeAudioFrame } from './audio.ts';
import { decodeClipboard } from './clipboard.ts';
import {
  buildRefreshVideoMessage,
  buildVideoReceivedMessage,
  decodingPreferenceChanged,
  humanizeError,
  toHostMessage,
  type CodecCaps,
} from './control.ts';
import type { CursorPublisher } from './cursor.ts';
import { errorPayload } from './errors.ts';
import {
  canRestart,
  HostPermission,
  initialDisplaySize,
  peerToJson,
  permissions,
  permissionType,
  PrivacyState,
  privacyResult,
  supportedResolutions,
  supportsModernDisplayControls,
  type PeerInfo,
  type SessionPeer,
} from './peer.ts';
import { encodeMessage } from './protos.ts';
import type { HostMessage } from './protoTypes.ts';
import {
  CODEC_VP8,
  encodedFrameIsKey,
  encodeRdv1Frame,
  extractEncodedFrames,
  vp8KeyframeSize,
  type EncodedVideo,
  type VideoPacket,
} from './video.ts';
import type { GatewayVideoBuffer } from './videoBuffer.ts';

const EMPTY_FRAME_DATA = new Uint8Array(0);

export interface HostSessionState {
  resolutionDisplay: number;
  sizes: { width: number; height: number }[];
  sessionCodecs: CodecCaps | undefined;
  preferredCodec: string | undefined;
  trueColor?: boolean;
  privacyImpl: string;
  privacyLockArmed?: boolean;
  privacyLockPrior?: boolean;
  privacyLockOpening?: boolean;
  audioRequested: boolean;
  audioAllowed: boolean;
  audioFormat: { sampleRate: number; channels: number } | null;
  currentSize: { width: number; height: number };
}

export interface HostSessionConnection extends SessionPeer {
  audioAllowed?: boolean;
  stream: {
    sendRaw: (raw: Uint8Array) => Promise<unknown>;
    sendQueueBytes: number;
  };
}

export interface HostMessageHandlers {
  sendJson: (payload: Record<string, unknown>) => void;
  cursorPublisher: CursorPublisher;
  onAudioFrame: (packet: Uint8Array) => void;
  onAudioBase64?: (packet: Uint8Array) => void;
  onInputDisabled?: () => void;
  onDisplayChanged?: () => void;
  canSendAudio?: () => boolean;
  onCloseReason: (reason: string) => void;
  audioBinary?: boolean;
}

export function publishResolutions(
  state: Pick<HostSessionState, 'resolutionDisplay' | 'sizes'>,
  display: number,
  supported: PeerInfo['resolutions'] | undefined,
  sendJson: (payload: Record<string, unknown>) => void,
): void {
  const nextSizes = supportedResolutions(supported);
  // Hosts often omit resolutions in follow-up switch_display/peer_info updates after a
  // resolution change on the same monitor; keep the known list so the control stays usable.
  if (nextSizes.length === 0 && display === state.resolutionDisplay && state.sizes.length > 0) {
    return;
  }
  state.resolutionDisplay = display;
  state.sizes = nextSizes;
  sendJson({ type: 'resolutions', display, sizes: state.sizes });
}

/**
 * Handles host-to-client protocol messages shared between the gateway pump and
 * direct WebRTC sessions (misc controls, permissions, privacy, audio, clipboard,
 * cursor, and mid-session peer_info updates).
 *
 * Returns `true` if `close_reason` terminated the session.
 */
export function dispatchCommonHostMessage(
  msg: HostMessage,
  conn: HostSessionConnection,
  state: HostSessionState,
  handlers: HostMessageHandlers,
): boolean {
  const { sendJson, cursorPublisher, onAudioFrame, onAudioBase64, canSendAudio, onCloseReason } = handlers;
  const audioBinary = handlers.audioBinary ?? true;

  if (msg.misc) {
    if (Number.isInteger(msg.misc.follow_current_display)) {
      sendJson({ type: 'focusedDisplay', display: msg.misc.follow_current_display });
    }
    if (msg.misc.switch_display) {
      const sd = msg.misc.switch_display;
      const w = Number(sd.width ?? 0);
      const h = Number(sd.height ?? 0);
      const resized = w > 0 && h > 0 && (w !== state.currentSize.width || h !== state.currentSize.height);
      if (w > 0 && h > 0) {
        state.currentSize = { width: w, height: h };
      }
      const displayIdx = Number(sd.display ?? 0);
      if (resized || displayIdx !== state.resolutionDisplay) handlers.onDisplayChanged?.();
      conn.peerInfo.current_display = displayIdx;
      const monitor = conn.peerInfo.displays?.[displayIdx];
      if (monitor) {
        if (w > 0 && h > 0) Object.assign(monitor, { width: w, height: h });
        monitor.x = sd.x ?? 0;
        monitor.y = sd.y ?? 0;
        monitor.cursor_embedded = sd.cursor_embedded ?? false;
      }
      sendJson({
        type: 'display',
        display: displayIdx,
        width: w,
        height: h,
        x: Number(sd.x ?? 0),
        y: Number(sd.y ?? 0),
        cursorEmbedded: Boolean(sd.cursor_embedded),
        name: '',
      });
      publishResolutions(state, displayIdx, sd.resolutions, sendJson);
    }
    if (msg.misc.close_reason) {
      onCloseReason(String(msg.misc.close_reason));
      return true;
    }
    const permission = msg.misc.permission_info;
    if (permissionType(permission) === HostPermission.Keyboard) {
      const wasAllowed = conn.keyboardAllowed !== false;
      conn.keyboardAllowed = permission?.enabled === true;
      if (wasAllowed && !conn.keyboardAllowed) handlers.onInputDisabled?.();
      sendJson({ type: 'permissions', ...permissions(conn) });
    }
    if (permission?.permission === HostPermission.PrivacyMode || permission?.permission === HostPermission.Clipboard ||
        permission?.permission === HostPermission.File) {
      if (permission.permission === HostPermission.PrivacyMode) conn.privacyAllowed = permission.enabled === true;
      else if (permission.permission === HostPermission.File) conn.fileTransferAllowed = permission.enabled === true;
      else conn.clipboardAllowed = permission.enabled === true;
      sendJson({ type: 'permissions', ...permissions(conn) });
    }
    const notice = msg.misc.back_notification;
    if (typeof notice?.privacy_mode_state === 'number') {
      const code = notice.privacy_mode_state;
      if (code === PrivacyState.Enabled) {
        state.privacyImpl = notice.impl_key || '';
        state.privacyLockArmed = true;
        state.privacyLockOpening = false;
      }
      if (code === PrivacyState.Unsupported) {
        conn.privacyAllowed = false;
        sendJson({ type: 'permissions', ...permissions(conn) });
      }
      // Unknown/off-failed and generic enable failure cannot prove that privacy ended.
      const reportedOff = code === PrivacyState.Disabled || code === PrivacyState.DisabledByPeer;
      // Stock hosts may turn off the previous privacy implementation before
      // enabling another. That intermediate OFF must not disarm or settle.
      if (!(reportedOff && state.privacyLockOpening)) {
        const lockRelease = reportedOff ? 'off'
          : state.privacyLockOpening && [PrivacyState.Unsupported, 5, 6].includes(code) ? 'rejected' : undefined;
        if (lockRelease === 'off' || (lockRelease === 'rejected' && !state.privacyLockPrior)) {
          state.privacyLockArmed = false;
        }
        if (lockRelease) state.privacyLockOpening = false;
        sendJson({ type: 'privacyResult', ...privacyResult(code), ...(lockRelease && { lockRelease }) });
      }
    }
    if (permission?.permission === HostPermission.Restart) {
      conn.restartAllowed = permission.enabled === true;
      sendJson({ type: 'restartPermission', allowed: canRestart(conn) });
    }
    if (permission?.permission === HostPermission.Audio) {
      state.audioAllowed = permission.enabled === true;
      conn.audioAllowed = state.audioAllowed;
      if (!state.audioAllowed && state.audioRequested) {
        state.audioRequested = false;
        sendJson({ type: 'audioDenied' });
      }
    }
    if (msg.misc.audio_format) {
      const { sample_rate: sampleRate, channels } = msg.misc.audio_format;
      state.audioFormat = typeof sampleRate === 'number' && typeof channels === 'number' ? { sampleRate, channels } : null;
      if (state.audioRequested && state.audioAllowed && state.audioFormat) {
        sendJson({ type: 'audioFormat', ...state.audioFormat });
      }
    }
  }

  const packet = msg.audio_frame?.data;
  if (
    state.audioAllowed &&
    state.audioRequested &&
    packet &&
    packet.length > 0 &&
    packet.length <= 8192 &&
    (!canSendAudio || canSendAudio())
  ) {
    if (audioBinary) {
      onAudioFrame(encodeAudioFrame(packet));
    } else if (onAudioBase64) {
      onAudioBase64(packet);
    }
  }

  if (conn.clipboardAllowed) {
    const clips = msg.clipboard ? [msg.clipboard] : msg.multi_clipboards?.clipboards ?? [];
    for (const clip of clips) {
      const text = decodeClipboard(clip);
      // Empty fallback text alongside another format is not a request to clear the clipboard.
      if (text === null || (text === '' && clips.length > 1)) continue;
      sendJson({ type: 'clipboard', text });
      break;
    }
  }

  if (msg.cursor_data) {
    sendJson(cursorPublisher.update({
      ...msg.cursor_data,
      id: msg.cursor_data.id !== undefined ? String(msg.cursor_data.id) : undefined,
    }));
  } else if (msg.cursor_id !== undefined) {
    sendJson(cursorPublisher.select(String(msg.cursor_id)));
  } else if (msg.cursor_position) {
    sendJson({
      type: 'cursor',
      x: Number(msg.cursor_position.x ?? 0),
      y: Number(msg.cursor_position.y ?? 0),
    });
  }

  if (msg.peer_info) {
    // A metadata-only or resolutions-only patch has no new monitor inventory.
    // A full snapshot with resolutions can omit display zero in proto3.
    const update = msg.peer_info;
    const peer = conn.peerInfo;
    const hasDisplays = Boolean(update.displays?.length);
    if (hasDisplays) peer.displays = update.displays;
    const keepDisplay = !hasDisplays || (!update.resolutions && peer.displays?.[state.resolutionDisplay]);
    const display = update.current_display ?? (keepDisplay ? state.resolutionDisplay : 0);
    const switched = display !== state.resolutionDisplay;
    peer.current_display = display;
    if (update.platform) peer.platform = update.platform;
    if (update.version) peer.version = update.version;
    if (update.hostname) peer.hostname = update.hostname;
    if (update.username) peer.username = update.username;
    if (update.encoding) peer.encoding = update.encoding;
    if (update.features) peer.features = update.features;
    // A decoded keyframe may have provided a more recent size than the login snapshot.
    let snapshot = peer;
    if (hasDisplays || switched) {
      const updatedSize = initialDisplaySize(peer);
      const valid = updatedSize.width > 0 && updatedSize.height > 0;
      if (switched || (valid && (updatedSize.width !== state.currentSize.width || updatedSize.height !== state.currentSize.height))) {
        handlers.onDisplayChanged?.();
      }
      if (valid) state.currentSize = updatedSize;
    } else if (peer.displays?.[display] && state.currentSize.width > 0 && state.currentSize.height > 0) {
      // A name or resolution-list update must not reannounce the login geometry.
      const displays = peer.displays.slice();
      displays[display] = { ...displays[display], ...state.currentSize };
      snapshot = { ...peer, displays };
    }
    sendJson(peerToJson(snapshot, conn));
    publishResolutions(state, display, update.resolutions, sendJson);
  }

  return false;
}

export async function sendPrivacyControl(
  conn: HostSessionConnection,
  state: Pick<HostSessionState, 'privacyImpl' | 'privacyLockArmed' | 'privacyLockPrior' | 'privacyLockOpening'>,
  enabled: unknown,
  sendJson: (payload: Record<string, unknown>) => void,
): Promise<void> {
  if (!permissions(conn).privacyAllowed || conn.keyboardAllowed === false || typeof enabled !== 'boolean') {
    sendJson({ type: 'privacyResult', failed: true, ...(enabled === true && { lockRelease: 'rejected' }) });
    return;
  }
  const modern = supportsModernDisplayControls(conn.peerInfo.version);
  const misc = modern
    ? { toggle_privacy_mode: { on: enabled, impl_key: state.privacyImpl } }
    : { option: { privacy_mode: enabled ? 2 : 1 } };
  try {
    state.privacyLockOpening = enabled;
    if (enabled) {
      state.privacyLockPrior = state.privacyLockArmed === true;
      state.privacyLockArmed = true;
      // Arm the stock host option BEFORE privacy can be active, including when
      // the acknowledgement is lost or the connection drops immediately.
      await conn.stream.sendRaw(encodeMessage(toHostMessage({ type: 'lockAfterSessionEnd', enabled: true })!));
    }
    await conn.stream.sendRaw(encodeMessage({ misc }));
  } catch {
    sendJson({ type: 'privacyResult', failed: true });
  }
}

export async function sendRestartControl(
  conn: HostSessionConnection,
  sendJson: (payload: Record<string, unknown>) => void,
): Promise<void> {
  if (!canRestart(conn)) {
    sendJson({ type: 'restartResult', sent: false });
    return;
  }
  try {
    await conn.stream.sendRaw(encodeMessage({ misc: { restart_remote_device: true } }));
    sendJson({ type: 'restartResult', sent: true });
  } catch {
    sendJson({ type: 'restartResult', sent: false });
  }
}

export function handleAudioControl(
  state: Pick<HostSessionState, 'audioAllowed' | 'audioRequested' | 'audioFormat'>,
  enabled: unknown,
  sendJson: (payload: Record<string, unknown>) => void,
): boolean {
  if (typeof enabled !== 'boolean') return false;
  if (enabled && !state.audioAllowed) {
    sendJson({ type: 'audioDenied' });
    return false;
  }
  state.audioRequested = enabled;
  if (state.audioRequested && state.audioFormat) {
    sendJson({ type: 'audioFormat', ...state.audioFormat });
  }
  return true;
}

export function buildResolutionControlMessage(
  conn: HostSessionConnection,
  state: Pick<HostSessionState, 'resolutionDisplay' | 'sizes'>,
  display: number,
  width: number,
  height: number,
  sendJson: (payload: Record<string, unknown>) => void,
): Record<string, unknown> | null {
  if (display !== state.resolutionDisplay || !state.sizes.some(size => size.width === width && size.height === height)) {
    sendJson({ type: 'error', message: 'The active display does not offer that resolution.' });
    return null;
  }
  const modern = supportsModernDisplayControls(conn.peerInfo.version ?? '');
  const resolution = { width, height };
  return {
    misc: modern
      ? { change_display_resolution: { display, resolution } }
      : { change_resolution: resolution },
  };
}

export function buildQualityControlMessage(
  state: Pick<HostSessionState, 'sessionCodecs' | 'preferredCodec' | 'trueColor'>,
  parsed: Parameters<typeof toHostMessage>[0] & { type: 'quality'; codec?: string; trueColor?: boolean },
  sendJson: (payload: Record<string, unknown>) => void,
): { hostMsg: Record<string, unknown>; refreshVideo: boolean } | null {
  try {
    const nextCodec = parsed.codec ?? state.preferredCodec;
    const nextTrueColor = typeof parsed.trueColor === 'boolean' ? parsed.trueColor : Boolean(state.trueColor);
    const refreshVideo = Boolean(
      state.sessionCodecs &&
        decodingPreferenceChanged(
          state.sessionCodecs,
          state.preferredCodec,
          parsed.codec,
          Boolean(state.trueColor),
          parsed.trueColor,
        ),
    );
    const hostMsg = toHostMessage(
      refreshVideo
        ? { ...parsed, codec: nextCodec, trueColor: nextTrueColor }
        : { ...parsed, codec: undefined, trueColor: undefined },
      state.sessionCodecs,
    );
    if (!hostMsg) return null;
    if (refreshVideo) {
      if (parsed.codec) state.preferredCodec = parsed.codec;
      if (typeof parsed.trueColor === 'boolean') state.trueColor = parsed.trueColor;
    }
    return { hostMsg, refreshVideo };
  } catch (error) {
    sendJson({ type: 'error', message: humanizeError(error), ...errorPayload(error) });
    return null;
  }
}

export interface SharedVideoPipelineOptions<TConn extends Pick<HostSessionConnection, 'stream'>> {
  state: Pick<HostSessionState, 'currentSize'> & Partial<Pick<HostSessionState, 'resolutionDisplay'>>;
  videoBuffer: GatewayVideoBuffer;
  getQueuedBytes: () => number;
  canSendAck?: () => boolean;
  isLive: (conn: TConn) => boolean;
  sendJson: (payload: Record<string, unknown>) => void;
  sendBinary: (packet: Uint8Array, isKey?: boolean) => void;
  onSendError: (conn: TConn, err: unknown) => void;
  ignoreAckErrors?: boolean;
}

export interface SharedVideoPipeline<TConn extends Pick<HostSessionConnection, 'stream'>> {
  handleFrame: (conn: TConn, vf: EncodedVideo) => void;
  switchTransport: (conn: TConn) => void;
  dispose: () => void;
}

/**
 * Shared video frame extraction, RDV1 framing, congestion shedding, keyframe recovery timer,
 * and RustDesk 1.5 QoS `video_received` ACK logic used by both the Node.js gateway and WebRTC sessions.
 */
export function createSharedVideoPipeline<TConn extends Pick<HostSessionConnection, 'stream'>>(
  options: SharedVideoPipelineOptions<TConn>,
): SharedVideoPipeline<TConn> {
  const {
    state,
    videoBuffer,
    getQueuedBytes,
    canSendAck,
    isLive,
    sendJson,
    sendBinary,
    onSendError,
    ignoreAckErrors = false,
  } = options;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let ackTimer: ReturnType<typeof setTimeout> | undefined;
  let ackGeneration = videoBuffer.generation;
  let warnedRawVideo = false;

  const cancelPendingAck = () => {
    if (ackTimer === undefined) return;
    clearTimeout(ackTimer);
    ackTimer = undefined;
  };
  const acknowledge = (conn: TConn) => {
    if (ackGeneration !== videoBuffer.generation) cancelPendingAck();
    ackGeneration = videoBuffer.generation;
    if (videoBuffer.recovering) {
      cancelPendingAck();
      return;
    }
    if (!videoBuffer.canAcknowledge(getQueuedBytes()) || (canSendAck && !canSendAck())) {
      // Coalesce eligible frames so a static desktop can still receive its last ACK.
      ackTimer ??= setTimeout(() => {
        ackTimer = undefined;
        if (isLive(conn) && ackGeneration === videoBuffer.generation) {
          acknowledge(conn);
        }
      }, 250);
      ackTimer.unref?.();
      return;
    }
    cancelPendingAck();
    void conn.stream.sendRaw(encodeMessage(buildVideoReceivedMessage())).catch((err) => {
      if (!ignoreAckErrors) onSendError(conn, err);
    });
  };

  const forward = (packet: VideoPacket) => {
    const generation = videoBuffer.generation;
    sendBinary(encodeRdv1Frame(packet), packet.key);
    // A failed RTC send can switch to WS synchronously and discard this packet.
    if (packet.key && generation === videoBuffer.generation) {
      state.currentSize = { width: packet.width, height: packet.height };
    }
  };

  const flushDrained = () => {
    let count = 0;
    // Each write changes the socket budget. Recheck it before the next delta.
    for (let packet; (packet = videoBuffer.takeDrainedPacket(getQueuedBytes()));) {
      forward(packet.key ? packet : { ...packet, ...state.currentSize });
      count++;
    }
    return count;
  };

  const requestRecoveryKey = (conn: TConn) => {
    if (videoBuffer.shouldRequestRefresh(getQueuedBytes(), performance.now())) {
      void conn.stream.sendRaw(encodeMessage(buildRefreshVideoMessage())).catch((err) => {
        onSendError(conn, err);
      });
    }
  };

  const scheduleVideoRecovery = (conn: TConn) => {
    if (recoveryTimer || !videoBuffer.needsRefresh) return;
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      if (!isLive(conn) || !videoBuffer.needsRefresh) return;
      try {
        if (flushDrained()) acknowledge(conn);
      } catch (error) {
        onSendError(conn, error);
        return;
      }
      requestRecoveryKey(conn);
      scheduleVideoRecovery(conn);
    }, 125);
    recoveryTimer.unref?.();
  };

  const handleFrame = (conn: TConn, vf: EncodedVideo) => {
    if ((vf.rgb || vf.yuv) && !warnedRawVideo) {
      warnedRawVideo = true;
      sendJson({
        type: 'error',
        message:
          'the host sent uncompressed video; this client only decodes vp8, vp9, h264, h265, and av1',
      });
    }

    const extracted = extractEncodedFrames(vf);
    if (!extracted) return;

    // VideoFrame.display is a proto3 int32. An omitted zero still identifies
    // monitor 0, even when the switch notification arrived before this packet.
    const display = vf.display ?? 0;
    // A late frame from the previous monitor must not replace the current
    // dimensions or put the inactive monitor back into keyframe recovery.
    if (state.resolutionDisplay !== undefined && display !== state.resolutionDisplay) return;
    const nowMs = BigInt(Date.now());
    let forwarded = 0;

    for (const f of extracted.frames) {
      const payload = f.data ?? EMPTY_FRAME_DATA;
      const isKey = encodedFrameIsKey(extracted.codec, payload, f.key);
      if (!isKey && videoBuffer.needsRefresh) forwarded += flushDrained();
      const parsed = extracted.codec === CODEC_VP8 && isKey ? vp8KeyframeSize(payload) : null;
      const packet: VideoPacket = {
        codec: extracted.codec,
        key: isKey,
        display,
        ...(parsed ?? state.currentSize),
        pts: BigInt(f.pts ?? 0),
        gatewayUnixMs: nowMs,
        data: payload,
      };
      if (!videoBuffer.offer(packet, getQueuedBytes())) {
        scheduleVideoRecovery(conn);
        continue;
      }
      forward(packet);
      forwarded++;
    }

    // RustDesk 1.5 QoS ACK once per message containing video frames (non-blocking).
    if (forwarded > 0) {
      acknowledge(conn);
    } else cancelPendingAck();
  };

  return {
    handleFrame,
    switchTransport(conn) {
      cancelPendingAck();
      videoBuffer.resetTransport(state.resolutionDisplay ?? 0);
      requestRecoveryKey(conn);
      scheduleVideoRecovery(conn);
    },
    dispose: () => {
      cancelPendingAck();
      videoBuffer.resetDisplay();
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
    },
  };
}
