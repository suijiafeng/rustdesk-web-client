import assert from 'node:assert/strict';
import test from 'node:test';
import { CursorPublisher, type CursorData } from '../shared/cursor.ts';
import {
  buildQualityControlMessage,
  buildResolutionControlMessage,
  createSharedVideoPipeline,
  dispatchCommonHostMessage,
  handleAudioControl,
  publishResolutions,
  sendPrivacyControl,
  sendRestartControl,
  type HostSessionConnection,
  type HostSessionState,
} from '../shared/hostSession.ts';
import { HostPermission, peerToJson, PrivacyState } from '../shared/peer.ts';
import { ClipboardFormatValues, decodeMessage, encodeMessage } from '../shared/protos.ts';
import type { HostMessage } from '../shared/protoTypes.ts';
import { GatewayVideoBuffer, VIDEO_QUEUE_LIMIT_BYTES } from '../shared/videoBuffer.ts';
import { decodeRdv1Frame } from '../shared/video.ts';

for (const mode of ['send', 'receive'] as const) {
  test(mode + ' retains one large key until drain and cancels stale ACKs on capture changes', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const writes: Uint8Array[] = [];
    const frames: bigint[] = [];
    const conn = createConn({}, writes);
    const videoBuffer = new GatewayVideoBuffer(mode);
    const congested = mode === 'send' ? 64 : VIDEO_QUEUE_LIMIT_BYTES;
    let queued = congested;
    const pipeline = createSharedVideoPipeline({
      videoBuffer, state: createState(), getQueuedBytes: () => queued, isLive: () => true,
      sendJson() {}, onSendError: () => assert.fail(),
      sendBinary(packet) {
        frames.push(decodeRdv1Frame(packet)!.pts);
        if (mode === 'send') queued += packet.byteLength;
      },
    });
    t.after(pipeline.dispose);
    const push = (pts: number, key = true, size = 1200 * 1024) => pipeline.handleFrame(conn, {
      h264s: { frames: [{ pts, key, data: new Uint8Array(size) }] },
    });
    push(1);
    push(2);
    t.mock.timers.tick(125);
    assert.deepEqual(frames, []);
    assert.equal(writes.length, 0);
    queued = 0;
    t.mock.timers.tick(125);
    assert.deepEqual(frames, [2n]);
    assert.equal(videoBuffer.recovering, false);
    t.mock.timers.tick(250);
    assert.equal(writes.length, mode === 'send' ? 0 : 1);
    queued = 0;
    t.mock.timers.tick(250);
    assert.deepEqual(writes.map(raw => decodeMessage(raw).misc?.video_received), [true]);
    push(3, true, 900 * 1024);
    const count = writes.length;
    queued = 0;
    videoBuffer.resetDisplay();
    t.mock.timers.tick(250);
    assert.equal(writes.length, count);
    queued = congested;
    push(4);
    videoBuffer.setCaptureActive(false);
    videoBuffer.setCaptureActive(true);
    queued = 0;
    t.mock.timers.tick(250);
    assert.deepEqual(frames, [2n, 3n]);
    queued = congested;
    push(5);
    push(6, false, 300 * 1024);
    queued = 0;
    t.mock.timers.tick(125);
    push(7, false, 16);
    assert.deepEqual(frames, [2n, 3n, 5n]);
    assert.equal(videoBuffer.recovering, true, 'missing deltas still require a new key');
  });
}

test('transport switches retry a static display after drain and cancel old ACKs without resuming capture', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const writes: Uint8Array[] = [];
  const conn = createConn({}, writes);
  const videoBuffer = new GatewayVideoBuffer();
  let queued = 400 * 1024;
  const pipeline = createSharedVideoPipeline({
    videoBuffer, state: createState({ resolutionDisplay: 2 }), getQueuedBytes: () => queued,
    isLive: () => true, sendJson() {}, sendBinary() {}, onSendError: () => assert.fail(),
  });
  t.after(pipeline.dispose);
  pipeline.handleFrame(conn, { display: 2, h264s: { frames: [{ key: true, data: Uint8Array.of(1) }] } });
  pipeline.switchTransport(conn);
  t.mock.timers.tick(250);
  assert.equal(writes.length, 0, 'the fallback queue is still congested');
  queued = 0;
  t.mock.timers.tick(125);
  assert.equal(writes.length, 1);
  assert.equal(videoBuffer.shouldForwardRefresh(0, now), false);
  now = 2000;
  t.mock.timers.tick(125);
  assert.deepEqual(writes.map(raw => decodeMessage(raw).misc?.refresh_video), [true, true]);
  assert.equal(videoBuffer.shouldForward(2, false, 128, 0), false);
  assert.equal(videoBuffer.shouldForward(2, true, 128, 0), true);
  videoBuffer.setCaptureActive(false);
  pipeline.switchTransport(conn);
  now += 10_000;
  t.mock.timers.tick(250);
  assert.equal(videoBuffer.needsRefresh, false);
  assert.equal(videoBuffer.shouldForward(2, true, 128, 0), false);
  assert.equal(writes.length, 2);
});

function createState(overrides: Partial<HostSessionState> = {}): HostSessionState {
  return {
    resolutionDisplay: 0,
    sizes: [{ width: 1920, height: 1080 }],
    sessionCodecs: { vp8: true, vp9: false, h264: true, h265: false, av1: false, reported: true },
    preferredCodec: 'vp8',
    privacyImpl: '',
    audioRequested: false,
    audioAllowed: true,
    audioFormat: null,
    currentSize: { width: 1920, height: 1080 },
    ...overrides,
  };
}

function createConn(overrides: Partial<HostSessionConnection> = {}, sentRaw: Uint8Array[] = []): HostSessionConnection {
  return {
    peerInfo: {
      version: '1.3.0',
      platform: 'Linux',
      features: { privacy_mode: true },
      displays: [{ width: 1920, height: 1080 }],
    },
    encrypted: true,
    route: 'direct',
    privacyAllowed: true,
    clipboardAllowed: true,
    restartAllowed: true,
    audioAllowed: true,
    stream: {
      sendRaw: async (raw: Uint8Array) => {
        sentRaw.push(raw);
      },
      sendQueueBytes: 0,
    },
    ...overrides,
  };
}

function createFakeCursorPublisher() {
  const shapes = {
    decode: (_data: CursorData) => ({ width: 1, height: 1, hotX: 0, hotY: 0, rgba: 'AAAA' }),
    get: () => null,
  };
  return new CursorPublisher(shapes as unknown as ConstructorParameters<typeof CursorPublisher>[0], true);
}

test('publishResolutions updates state and emits resolutions message', () => {
  const state = createState({ sizes: [] });
  const emitted: Record<string, unknown>[] = [];
  const emit = (payload: Record<string, unknown>) => { emitted.push(payload); };
  publishResolutions(
    state,
    1,
    { resolutions: [{ width: 1280, height: 720 }, { width: 0, height: 100 }] },
    emit,
  );
  assert.equal(state.resolutionDisplay, 1);
  assert.deepEqual(state.sizes, [{ width: 1280, height: 720 }]);
  assert.deepEqual(emitted, [{ type: 'resolutions', display: 1, sizes: [{ width: 1280, height: 720 }] }]);

  // Follow-up updates for the same display without resolutions must not wipe the known list.
  publishResolutions(state, 1, undefined, emit);
  publishResolutions(state, 1, { resolutions: [] }, emit);
  assert.equal(state.resolutionDisplay, 1);
  assert.deepEqual(state.sizes, [{ width: 1280, height: 720 }]);
  assert.equal(emitted.length, 1);

  // Switching to a different display without resolutions must still replace stale sizes.
  publishResolutions(state, 2, undefined, emit);
  assert.equal(state.resolutionDisplay, 2);
  assert.deepEqual(state.sizes, []);
  assert.deepEqual(emitted[1], { type: 'resolutions', display: 2, sizes: [] });
});

test('monitor status distinguishes omitted false values from hosts without online flags', () => {
  function onlineFlags(displays: { online?: boolean }[]) {
    const peer = decodeMessage(encodeMessage({ peer_info: { displays } })).peer_info!;
    const snapshot = peerToJson(peer, createConn());
    return (snapshot.displays as { online: boolean }[]).map(d => d.online);
  }
  assert.deepEqual(onlineFlags([{ online: true }, { online: false }]), [true, false]);
  assert.deepEqual(onlineFlags([{}, {}]), [true, true]);
});

test('a Mac display refresh preserves Retina scale, active display and logical resolution commands', () => {
  const mode = { width: 1280, height: 832 };
  const state = createState({ resolutionDisplay: 1, sizes: [{ width: 1512, height: 982 }, mode] });
  const conn = createConn({
    peerInfo: {
      hostname: 'macbook-pro',
      username: 'alice',
      platform: 'Mac OS',
      version: '1.5.3',
      encoding: { vp8: true, h264: true, h265: false, av1: false },
    },
  });
  const displays = [
    { width: 1920, height: 1080, scale: 1 },
    { width: 3024, height: 1964, scale: 2 },
  ];
  const emitted: Record<string, unknown>[] = [];
  dispatchCommonHostMessage(decodeMessage(encodeMessage({ peer_info: { displays } })), conn, state, {
    sendJson: message => emitted.push(message), cursorPublisher: createFakeCursorPublisher(),
    onAudioFrame() {}, onCloseReason() {},
  });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].platform, 'Mac OS');
  assert.equal(emitted[0].version, '1.5.3');
  assert.equal(emitted[0].hostname, 'macbook-pro');
  assert.equal(emitted[0].username, 'alice');
  assert.deepEqual(emitted[0].encoding, { vp8: true, h264: true, h265: false, av1: false });
  assert.equal(emitted[0].currentDisplay, 1);
  assert.deepEqual((emitted[0].displays as { scale: number }[]).map(d => d.scale), [1, 2]);
  assert.deepEqual(state.currentSize, { width: 3024, height: 1964 });
  const change = buildResolutionControlMessage(conn, state, 1, mode.width, mode.height, () => assert.fail());
  assert.deepEqual(change, { misc: { change_display_resolution: { display: 1, resolution: mode } } });
});

test('partial peer updates preserve the active monitor, its geometry and supported sizes', () => {
  const conn = createConn();
  const primary = { width: 1920, height: 1080 };
  conn.peerInfo.displays = [primary, { width: 2560, height: 1440, scale: 2 }];
  const state = createState();
  const emitted: Record<string, unknown>[] = [];
  const dispatch = (message: HostMessage) =>
    dispatchCommonHostMessage(decodeMessage(encodeMessage(message)), conn, state, {
      sendJson: message => emitted.push(message), cursorPublisher: createFakeCursorPublisher(),
      onAudioFrame() {}, onCloseReason() {},
    });
  const size = { width: 1440, height: 900 };
  dispatch({ misc: { switch_display: {
    display: 1, x: 1920, width: 2880, height: 1800, resolutions: { resolutions: [size] },
  } } });
  emitted.length = 0;
  state.currentSize = { width: 2880, height: 1792 };
  dispatch({ peer_info: { hostname: 'workspace' } });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].hostname, 'workspace');
  assert.equal(emitted[0].currentDisplay, 1);
  const displays = emitted[0].displays as Record<string, unknown>[];
  assert.equal(displays.length, 2);
  assert.equal(displays[1].width, 2880);
  assert.equal(displays[1].height, 1792);
  assert.equal(displays[1].x, 1920);
  assert.equal(displays[1].scale, 2);
  assert.deepEqual(state.currentSize, { width: 2880, height: 1792 });
  assert.deepEqual(state.sizes, [size]);
  dispatch({ peer_info: { displays: [], resolutions: { resolutions: [primary] } } });
  assert.equal(state.resolutionDisplay, 1);
  assert.deepEqual(state.sizes, [primary]);

  // Proto3 omits current_display = 0, so use a full snapshot like the host.
  dispatch({ peer_info: { current_display: 0, displays: conn.peerInfo.displays, resolutions: {} } });
  assert.equal(state.resolutionDisplay, 0);
  assert.deepEqual(state.currentSize, primary);
  assert.deepEqual(state.sizes, []);
  dispatch({ peer_info: { current_display: 1 } });
  dispatch({ peer_info: { displays: [primary] } });
  assert.equal(state.resolutionDisplay, 0, 'the active monitor was removed');
  assert.equal(conn.peerInfo.displays?.length, 1);
});

test('peer updates only replace privacy capabilities when features are present', () => {
  const conn = createConn();
  const state = createState();
  const allowed: unknown[] = [];
  for (const peer_info of [{ features: {} }, { hostname: 'desktop' }, { features: { privacy_mode: true } }]) {
    dispatchCommonHostMessage(decodeMessage(encodeMessage({ peer_info })), conn, state, {
      sendJson: message => allowed.push(message.privacyAllowed), cursorPublisher: createFakeCursorPublisher(),
      onAudioFrame() {}, onCloseReason() {},
    });
  }
  assert.deepEqual(allowed, [false, false, true]);
});

test('a congested old monitor cannot block ACKs or forward late pictures after a switch', t => {
  for (const direction of ['send', 'receive'] as const) {
    const writes: Uint8Array[] = [];
    const conn = createConn({}, writes);
    const state = createState();
    const videoBuffer = new GatewayVideoBuffer(direction);
    const frames: Uint8Array[] = [];
    let queued = VIDEO_QUEUE_LIMIT_BYTES;
    const pipeline = createSharedVideoPipeline({
      state, videoBuffer, getQueuedBytes: () => queued, isLive: () => true,
      sendJson() {}, sendBinary: packet => frames.push(packet), onSendError: () => assert.fail(),
    });
    t.after(pipeline.dispose);
    const push = (display: number, key: boolean) => {
      const wire = encodeMessage({ video_frame: { display, vp8s: { frames: [{ data: Uint8Array.of(1), key }] } } });
      pipeline.handleFrame(conn, decodeMessage(wire).video_frame!);
    };
    push(0, false);
    assert.equal(videoBuffer.recovering, true);
    dispatchCommonHostMessage({ misc: { switch_display: { display: 1 } } }, conn, state, {
      onDisplayChanged: () => videoBuffer.resetDisplay(),
      sendJson() {}, cursorPublisher: createFakeCursorPublisher(), onAudioFrame() {}, onCloseReason() {},
    });
    queued = 0;
    push(0, true);
    assert.equal(frames.length, 0, 'a late proto3 default display must not unlock the new desktop');
    push(1, true);
    push(0, true);
    push(1, false);
    assert.equal(videoBuffer.recovering, false);
    assert.equal(frames.length, 2);
    assert.deepEqual(writes.map(raw => decodeMessage(raw).misc?.video_received), [true, true]);
  }
});

test('dispatchCommonHostMessage handles switch_display, peer_info, and close_reason', () => {
  const state = createState();
  const conn = createConn();
  const emitted: Record<string, unknown>[] = [];
  const closedReasons: string[] = [];

  const closed1 = dispatchCommonHostMessage(
    {
      misc: {
        follow_current_display: 2,
        switch_display: {
          display: 1,
          width: 2560,
          height: 1440,
          x: 1920,
          y: 0,
          cursor_embedded: true,
          resolutions: { resolutions: [{ width: 2560, height: 1440 }] },
        },
      },
    },
    conn,
    state,
    {
      sendJson: (p) => emitted.push(p),
      cursorPublisher: createFakeCursorPublisher(),
      onAudioFrame: () => {},
      onCloseReason: (r) => closedReasons.push(r),
    },
  );
  assert.equal(closed1, false);
  assert.deepEqual(state.currentSize, { width: 2560, height: 1440 });
  // switch_display identifies the active monitor even before a new peer_info arrives.
  assert.equal(conn.peerInfo.displays?.length, 1);
  assert.equal(state.resolutionDisplay, 1);
  assert.deepEqual(state.sizes, [{ width: 2560, height: 1440 }]);
  assert.equal(emitted[0]?.type, 'focusedDisplay');
  assert.equal(emitted[1]?.type, 'display');
  assert.equal(emitted[1]?.width, 2560);
  assert.equal(emitted[2]?.type, 'resolutions');

  const closed2 = dispatchCommonHostMessage(
    { misc: { close_reason: 'peer_closed' } },
    conn,
    state,
    {
      sendJson: (p) => emitted.push(p),
      cursorPublisher: createFakeCursorPublisher(),
      onAudioFrame: () => {},
      onCloseReason: (r) => closedReasons.push(r),
    },
  );
  assert.equal(closed2, true);
  assert.deepEqual(closedReasons, ['peer_closed']);
});

test('keyboard permission defaults only apply to present messages and disable input on transitions', () => {
  const state = createState();
  const conn = createConn();
  let disabled = 0;
  const emitted: Record<string, unknown>[] = [];
  const handlers = {
    sendJson: (payload: Record<string, unknown>) => emitted.push(payload),
    cursorPublisher: createFakeCursorPublisher(),
    onAudioFrame: () => {},
    onCloseReason: () => {},
    onInputDisabled: () => {
      assert.equal(conn.keyboardAllowed, false);
      disabled++;
    },
  };
  const dispatch = (msg: HostMessage) => dispatchCommonHostMessage(decodeMessage(encodeMessage(msg)), conn, state, handlers);
  dispatch({ misc: {} });
  assert.equal(conn.keyboardAllowed, undefined);
  assert.equal(Object.hasOwn(peerToJson(conn.peerInfo, conn), 'keyboardAllowed'), false);
  assert.equal(emitted.length, 0);
  dispatch({ misc: { permission_info: {} } });
  assert.equal(conn.keyboardAllowed, false);
  assert.equal(disabled, 1);
  assert.equal(peerToJson(conn.peerInfo, conn).keyboardAllowed, false);
  assert.equal(emitted.at(-1)?.keyboardAllowed, false);
  assert.equal(emitted.at(-1)?.type, 'permissions');
  dispatch({ misc: { permission_info: { permission: HostPermission.Keyboard, enabled: false } } });
  dispatch({ misc: { permission_info: { permission: HostPermission.Audio, enabled: true } } });
  assert.equal(conn.keyboardAllowed, false);
  assert.equal(disabled, 1);
  dispatch({ misc: { permission_info: { enabled: true } } });
  assert.equal(conn.keyboardAllowed, true);
  assert.equal(emitted.at(-1)?.keyboardAllowed, true);
  dispatch({ misc: { permission_info: { permission: HostPermission.Keyboard } } });
  assert.equal(conn.keyboardAllowed, false);
  assert.equal(disabled, 2);
});

test('dispatchCommonHostMessage handles permissions, privacy, audio, clipboard, and cursor', () => {
  const state = createState({ audioRequested: true, audioAllowed: true });
  const conn = createConn();
  const emitted: Record<string, unknown>[] = [];
  const binaryFrames: Uint8Array[] = [];

  dispatchCommonHostMessage(
    {
      misc: {
        permission_info: { permission: HostPermission.Audio, enabled: false },
        back_notification: { privacy_mode_state: PrivacyState.Enabled, impl_key: 'win_mag' },
      },
    },
    conn,
    state,
    {
      sendJson: (p) => emitted.push(p),
      cursorPublisher: createFakeCursorPublisher(),
      onAudioFrame: (pkt) => binaryFrames.push(pkt),
      onCloseReason: () => {},
    },
  );
  assert.equal(state.audioAllowed, false);
  assert.equal(state.audioRequested, false);
  assert.equal(state.privacyImpl, 'win_mag');
  assert.ok(emitted.some((m) => m.type === 'audioDenied'));
  assert.ok(emitted.some((m) => m.type === 'privacyResult' && m.enabled === true && m.failed === false));

  // Enable audio, set format, send audio frame, clipboard, and cursor position
  state.audioAllowed = true;
  state.audioRequested = true;
  emitted.length = 0;

  dispatchCommonHostMessage(
    {
      misc: { audio_format: { sample_rate: 48000, channels: 2 } },
      audio_frame: { data: new Uint8Array([1, 2, 3, 4]) },
      clipboard: { content: new TextEncoder().encode('hello'), compress: false },
      cursor_position: { x: 120, y: 340 },
    },
    conn,
    state,
    {
      sendJson: (p) => emitted.push(p),
      cursorPublisher: createFakeCursorPublisher(),
      onAudioFrame: (pkt) => binaryFrames.push(pkt),
      onCloseReason: () => {},
    },
  );
  assert.equal(binaryFrames.length, 1);
  assert.ok(emitted.some((m) => m.type === 'audioFormat' && m.sampleRate === 48000));
  assert.ok(emitted.some((m) => m.type === 'clipboard' && m.text === 'hello'));
  assert.ok(emitted.some((m) => m.type === 'cursor' && m.x === 120 && m.y === 340));
});

test('host clipboard images cannot replace or clear text and mixed formats retain plain text', () => {
  const conn = createConn();
  const state = createState();
  const emitted: Record<string, unknown>[] = [];
  const cursorPublisher = createFakeCursorPublisher();
  const receive = (msg: HostMessage) => dispatchCommonHostMessage(msg, conn, state, {
    sendJson: message => emitted.push(message), cursorPublisher,
    onAudioFrame() {}, onCloseReason() {},
  });
  const image = { format: ClipboardFormatValues.ImageRgba, width: 1, height: 1, content: Uint8Array.of(255, 0, 0, 255) };
  const empty = { format: ClipboardFormatValues.Text, content: Buffer.alloc(0) };
  const caption = { content: Buffer.from('  图注  ') };

  receive({ clipboard: image });
  receive({ multi_clipboards: { clipboards: [image] } });
  receive({ multi_clipboards: { clipboards: [image, empty] } });
  receive({ multi_clipboards: { clipboards: [empty, image] } });
  assert.deepEqual(emitted, []);

  receive({ multi_clipboards: { clipboards: [image, empty, caption] } });
  receive({ clipboard: empty });
  assert.deepEqual(emitted, [{ type: 'clipboard', text: '  图注  ' }, { type: 'clipboard', text: '' }]);

  conn.clipboardAllowed = false;
  receive({ clipboard: caption });
  receive({ multi_clipboards: { clipboards: [image, caption] } });
  assert.equal(emitted.length, 2);
});

test('shared control helpers validate and encode privacy, restart, audio, resolution, and quality', async () => {
  const sentRaw: Uint8Array[] = [];
  const conn = createConn({}, sentRaw);
  const state = createState({ privacyImpl: 'impl1' });
  const emitted: Record<string, unknown>[] = [];

  await sendPrivacyControl(conn, state, true, (p) => emitted.push(p));
  assert.equal(sentRaw.length, 2);
  assert.equal(decodeMessage(sentRaw[0]).misc?.option?.lock_after_session_end, 2);
  assert.equal(decodeMessage(sentRaw[1]).misc?.toggle_privacy_mode?.on, true);

  await sendRestartControl(conn, (p) => emitted.push(p));
  assert.equal(sentRaw.length, 3);
  assert.deepEqual(emitted.at(-1), { type: 'restartResult', sent: true });

  state.audioAllowed = false;
  assert.equal(handleAudioControl(state, true, (p) => emitted.push(p)), false);
  assert.deepEqual(emitted.at(-1), { type: 'audioDenied' });

  state.audioAllowed = true;
  state.audioFormat = { sampleRate: 48000, channels: 2 };
  assert.equal(handleAudioControl(state, true, (p) => emitted.push(p)), true);
  assert.deepEqual(emitted.at(-1), { type: 'audioFormat', sampleRate: 48000, channels: 2 });

  const badRes = buildResolutionControlMessage(conn, state, 0, 800, 600, (p) => emitted.push(p));
  assert.equal(badRes, null);
  assert.equal(emitted.at(-1)?.type, 'error');

  const goodRes = buildResolutionControlMessage(conn, state, 0, 1920, 1080, (p) => emitted.push(p));
  assert.deepEqual(goodRes, {
    misc: { change_display_resolution: { display: 0, resolution: { width: 1920, height: 1080 } } },
  });

  const qualityBuilt = buildQualityControlMessage(
    state,
    { type: 'quality', quality: 'high', fps: 60, codec: 'h264' },
    (p) => emitted.push(p),
  );
  assert.ok(qualityBuilt);
  assert.equal(qualityBuilt.refreshVideo, true);
  assert.equal(state.preferredCodec, 'h264');
});

test('host privacy never starts before the lock request is written and fails safely on a rejected write', async () => {
  const writes: Uint8Array[] = [];
  const conn = createConn({}, writes);
  const state = createState();
  const replies: Record<string, unknown>[] = [];
  let fail!: (error: Error) => void;
  conn.stream.sendRaw = raw => {
    writes.push(raw);
    return new Promise((_, reject) => { fail = reject; });
  };
  const pending = sendPrivacyControl(conn, state, true, msg => replies.push(msg));
  assert.equal(writes.length, 1);
  assert.equal(decodeMessage(writes[0]).misc?.option?.lock_after_session_end, 2);
  fail(new Error('host stream unavailable'));
  await pending;
  assert.equal(writes.length, 1, 'failed lock write must never send the privacy request');
  assert.equal(state.privacyLockArmed, true, 'ambiguous transport failure must remain conservative');
  assert.deepEqual(replies, [{ type: 'privacyResult', failed: true }]);
});
