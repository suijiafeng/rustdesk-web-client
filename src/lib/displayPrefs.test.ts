import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISPLAY_PREFS,
  DEFAULT_MOUSE_PANEL,
  applyMouseButtonSwap,
  applyWheelDirection,
  filterCodecSupport,
  filterCommonResolutions,
  isLocalMacPlatform,
  normalizeDisplayPrefs,
  supportsTrueColor,
} from './displayPrefs';
import { buildLoginOptions, decodingPreferenceChanged, selectCodecs } from '../../shared/control';
import { buildQualityControlMessage } from '../../shared/hostSession';
import { ChromaValues, PreferCodecValues } from '../../shared/protos';

test('Mouse panel preferences restore safely and stay within the available screen', () => {
  for (const mousePanel of [undefined, null, {}, { size: 'other', opacity: '0', x: NaN, y: Infinity }]) {
    assert.deepEqual(normalizeDisplayPrefs({ mousePanel }).mousePanel, DEFAULT_MOUSE_PANEL);
  }
  const saved = { size: 'large', x: 0.25, y: 0.6, opacity: 75 };
  assert.deepEqual(normalizeDisplayPrefs({ mousePanel: saved }).mousePanel, saved);
  assert.deepEqual(normalizeDisplayPrefs({ mousePanel: { x: -1, y: 2, opacity: 0, size: 'small' } }).mousePanel,
    { x: 0, y: 1, opacity: 40, size: 'small' });
});

test('Trackpad settings preserve the previous speed for legacy preferences', () => {
  assert.equal(normalizeDisplayPrefs({}).trackpadSensitivity, 100);
  assert.equal(normalizeDisplayPrefs({ trackpadAcceleration: 'true' }).trackpadAcceleration, false);
  assert.equal(normalizeDisplayPrefs({ trackpadSensitivity: null }).trackpadSensitivity, 100);
  assert.equal(normalizeDisplayPrefs({ trackpadSensitivity: 0 }).trackpadSensitivity, 25);
  assert.equal(normalizeDisplayPrefs({ trackpadSensitivity: 500 }).trackpadSensitivity, 300);
  assert.equal(normalizeDisplayPrefs({ trackpadAcceleration: true }).trackpadAcceleration, true);
  assert.equal(normalizeDisplayPrefs({}).touchFeedback, true);
  assert.equal(normalizeDisplayPrefs({ touchFeedback: false }).touchFeedback, false);
});

test('normalizeDisplayPrefs restores safe defaults and clamps bounds', () => {
  const empty = normalizeDisplayPrefs(null);
  assert.deepEqual(empty, DEFAULT_DISPLAY_PREFS);

  const normalized = normalizeDisplayPrefs({
    viewStyle: 'original',
    scrollStyle: 'scrollbar',
    qualityPreset: 'custom',
    customBitrate: 999,
    customFps: 3,
    codec: 'vp9',
    viewOnly: true,
    showRemoteCursor: false,
    disableClipboard: true,
    lockAfterSessionEnd: true,
    keepScreenAwake: false,
    reverseMouseWheel: true,
    swapMouseButtons: true,
    useRemoteIme: true,
    modifierMapping: 'physical',
  });

  assert.equal(normalized.viewStyle, 'original');
  assert.equal(normalized.scrollStyle, 'scrollbar');
  assert.equal(normalized.qualityPreset, 'custom');
  assert.equal(normalized.customBitrate, 200);
  assert.equal(normalized.targetFps, 10);
  assert.equal(normalized.codec, 'vp9');
  assert.equal(normalized.viewOnly, true);
  assert.equal(normalized.showRemoteCursor, false);
  assert.equal(normalized.disableClipboard, true);
  assert.equal(normalized.lockAfterSessionEnd, true);
  assert.equal(normalized.keepScreenAwake, false);
  assert.equal(normalized.reverseMouseWheel, true);
  assert.equal(normalized.swapMouseButtons, true);
  assert.equal(normalized.useRemoteIme, true);
  assert.equal(normalized.modifierMapping, 'physical');
  assert.equal(normalizeDisplayPrefs({ modifierMapping: 'invalid' }).modifierMapping, 'auto');
  assert.equal(normalizeDisplayPrefs({ trueColor: true }).trueColor, true);
  assert.equal(normalizeDisplayPrefs({ trueColor: 'true' }).trueColor, false);
});

test('True Color (4:4:4) availability and protocol negotiation switch cleanly at login and mid-session', () => {
  const support = {
    vp8: true,
    vp9: true,
    h264: true,
    h265: false,
    av1: true,
    i444: { vp9: true, av1: false },
    reported: true,
  };
  assert.equal(supportsTrueColor(support, 'auto'), true);
  assert.equal(supportsTrueColor(support, 'vp9'), true);
  assert.equal(supportsTrueColor(support, 'av1'), false);
  assert.equal(supportsTrueColor(support, 'h264'), false);
  assert.equal(supportsTrueColor(support, 'vp8'), false);

  const caps = selectCodecs(support);
  // Default (trueColor = false) prefers H.264 + I420 while still reporting VP9 i444 decode ability
  const i420Login = buildLoginOptions(caps, 'balanced', 30, 'auto', undefined, false, false) as any;
  assert.equal(i420Login.supported_decoding.prefer, PreferCodecValues.H264);
  assert.equal(i420Login.supported_decoding.prefer_chroma, ChromaValues.I420);
  assert.equal(i420Login.supported_decoding.i444.vp9, true);

  // True Color in auto mode steers host to VP9 + I444 without enabling slow software AV1
  const i444Login = buildLoginOptions(caps, 'balanced', 30, 'auto', undefined, false, true) as any;
  assert.equal(i444Login.supported_decoding.prefer, PreferCodecValues.VP9);
  assert.equal(i444Login.supported_decoding.prefer_chroma, ChromaValues.I444);
  assert.equal(i444Login.supported_decoding.ability_av1, 0);

  // Mid-session toggle triggers refreshVideo and updates state.trueColor
  const hostState = { sessionCodecs: caps, preferredCodec: 'auto', trueColor: false };
  assert.equal(decodingPreferenceChanged(caps, 'auto', 'auto', false, true), true);
  const built = buildQualityControlMessage(
    hostState,
    { type: 'quality', quality: 'balanced', fps: 30, codec: 'auto', trueColor: true },
    () => {},
  );
  assert.ok(built);
  assert.equal(built.refreshVideo, true);
  assert.equal(hostState.trueColor, true);
  assert.equal((built.hostMsg as any).misc.option.supported_decoding.prefer_chroma, ChromaValues.I444);
});

test('isLocalMacPlatform distinguishes macOS/iOS from Windows/Linux', () => {
  assert.equal(isLocalMacPlatform('Win32'), false);
  assert.equal(isLocalMacPlatform('Linux x86_64'), false);
  assert.equal(isLocalMacPlatform('MacIntel'), true);
});

test('legacy quality preferences migrate their effective FPS and retain a continuous quality ratio', () => {
  assert.equal(normalizeDisplayPrefs({ qualityPreset: 'best', customFps: 30 }).targetFps, 60);
  assert.equal(normalizeDisplayPrefs({ qualityPreset: 'low', customFps: 30 }).targetFps, 15);
  assert.equal(normalizeDisplayPrefs({ qualityPreset: 'custom', customFps: 45 }).targetFps, 45);
  const custom = normalizeDisplayPrefs({ qualityPreset: 'custom', customBitrate: 75, customFps: 45 });
  assert.equal(custom.qualityPreset, 'custom');
  assert.equal(custom.customBitrate, 76);
  assert.equal(normalizeDisplayPrefs({ customBitrate: 10 }).customBitrate, 20);
  assert.equal(normalizeDisplayPrefs({ customBitrate: 100 }).customBitrate, 100);
});

test('touch defaults fill missing preferences without overriding explicit saved choices', () => {
  assert.equal(normalizeDisplayPrefs(null, true).autoKeyboard, true);
  assert.equal(normalizeDisplayPrefs(null, true).targetFps, 30);
  assert.equal(normalizeDisplayPrefs(null, false).targetFps, 60);
  assert.equal(normalizeDisplayPrefs({}, true).autoKeyboard, true);
  assert.equal(normalizeDisplayPrefs({ autoKeyboard: 'false' }, true).autoKeyboard, true);
  assert.equal(normalizeDisplayPrefs({ autoKeyboard: false }, true).autoKeyboard, false);
  assert.equal(normalizeDisplayPrefs({ autoKeyboard: true }, false).autoKeyboard, true);
  assert.equal(normalizeDisplayPrefs(null, false).autoKeyboard, false);
  const choices = { autoKeyboard: false, showRemoteCursor: false, enlargeCursor: true, followRemoteCursor: true };
  for (const mobile of [true, false]) {
    const restored = normalizeDisplayPrefs(choices, mobile);
    for (const [key, value] of Object.entries(choices)) assert.equal(restored[key as keyof typeof choices], value);
  }
  assert.equal(normalizeDisplayPrefs({ scrollStyle: 'scrollbar' }, true).scrollStyle, 'scrollbar',
    'Hiding an unsupported UI control must not erase an older preference');
});

test('new FPS preferences remain independent of quality presets after persistence', () => {
  for (const qualityPreset of ['low', 'balanced', 'best', 'custom']) {
    const prefs = normalizeDisplayPrefs({ qualityPreset, targetFps: 25, customFps: 60 });
    assert.equal(prefs.targetFps, 25);
    assert.equal(normalizeDisplayPrefs(JSON.parse(JSON.stringify(prefs))).targetFps, 25);
  }
  assert.equal(normalizeDisplayPrefs({ targetFps: 999 }).targetFps, 60);
  assert.equal(normalizeDisplayPrefs({ targetFps: 0 }).targetFps, 10);
});

test('filterCodecSupport disables AV1 in auto mode when faster codecs exist, isolates explicit codecs, and falls back gracefully', () => {
  const support = {
    vp8: true,
    vp9: true,
    h264: true,
    h265: false,
    av1: true,
    reported: true,
  };

  assert.deepEqual(filterCodecSupport(support, 'auto'), {
    vp8: true,
    vp9: true,
    h264: true,
    h265: false,
    av1: false,
    reported: true,
  });
  assert.deepEqual(filterCodecSupport(support, 'av1'), {
    vp8: false,
    vp9: false,
    h264: false,
    h265: false,
    av1: true,
    reported: true,
  });
  assert.deepEqual(filterCodecSupport(support, 'vp9'), {
    vp8: false,
    vp9: true,
    h264: false,
    h265: false,
    av1: false,
    reported: true,
  });
  // Unsupported preferred codec falls back to auto (AV1 disabled when faster codecs exist)
  assert.deepEqual(filterCodecSupport(support, 'h265'), {
    vp8: true,
    vp9: true,
    h264: true,
    h265: false,
    av1: false,
    reported: true,
  });
});

test('mouse button swap and wheel inversion behave deterministically', () => {
  assert.equal(applyMouseButtonSwap('left', false), 'left');
  assert.equal(applyMouseButtonSwap('left', true), 'right');
  assert.equal(applyMouseButtonSwap('right', true), 'left');
  assert.equal(applyMouseButtonSwap('middle', true), 'middle');

  assert.equal(applyWheelDirection(1, false), 1);
  assert.equal(applyWheelDirection(1, true), -1);
  assert.equal(applyWheelDirection(-1, true), 1);
  assert.equal(applyWheelDirection(0, true), 0);
});

test('filterCommonResolutions keeps common, native, and current sizes while dropping legacy clutter', () => {
  const sizes = [
    { width: 2880, height: 1800 }, // unusual native laptop panel
    { width: 2560, height: 1600 },
    { width: 2560, height: 1440 },
    { width: 2048, height: 1152 }, // uncommon
    { width: 1920, height: 1200 },
    { width: 1920, height: 1080 },
    { width: 1768, height: 992 },  // uncommon
    { width: 1680, height: 1050 },
    { width: 1600, height: 900 },
    { width: 1440, height: 900 },
    { width: 1366, height: 768 },  // uncommon legacy 16:9
    { width: 1360, height: 768 },  // uncommon, currently active
    { width: 1280, height: 800 },
    { width: 1280, height: 720 },
    { width: 1024, height: 768 },  // legacy 4:3
    { width: 800, height: 600 },   // legacy 4:3
    { width: 640, height: 480 },   // legacy 4:3
  ];
  assert.deepEqual(filterCommonResolutions(sizes, 1360, 768), [
    { width: 2880, height: 1800 },
    { width: 2560, height: 1600 },
    { width: 2560, height: 1440 },
    { width: 1920, height: 1200 },
    { width: 1920, height: 1080 },
    { width: 1680, height: 1050 },
    { width: 1600, height: 900 },
    { width: 1440, height: 900 },
    { width: 1360, height: 768 },
    { width: 1280, height: 800 },
    { width: 1280, height: 720 },
  ]);
});
