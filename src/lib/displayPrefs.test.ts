import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISPLAY_PREFS,
  DEFAULT_MOUSE_PANEL,
  applyMouseButtonSwap,
  applyWheelDirection,
  computeZoomCommitPatch,
  currentRemoteResolution,
  extractDeviceDisplayPrefs,
  filterCodecSupport,
  isLocalMacPlatform,
  normalizeDisplayPrefs,
  omitDeviceDisplayPrefs,
  resolveEffectiveDisplayPrefs,
  resolveRestoredView,
  suggestLowerResolution,
  supportsTrueColor,
  uniqueResolutions,
} from './displayPrefs';
import { buildLoginOptions, decodingPreferenceChanged, selectCodecs } from '../../shared/control';
import { buildQualityControlMessage } from '../../shared/hostSession';
import { ChromaValues, PreferCodecValues } from '../../shared/protos';

test('Mobile privacy mode requires an explicit boolean opt-in', () => {
  assert.equal(DEFAULT_DISPLAY_PREFS.mobilePrivacyMode, false);
  for (const mobilePrivacyMode of [undefined, null, false, 'true', 1]) {
    assert.equal(normalizeDisplayPrefs({ mobilePrivacyMode }, true).mobilePrivacyMode, false);
  }
  assert.equal(normalizeDisplayPrefs({ mobilePrivacyMode: true }, true).mobilePrivacyMode, true);
});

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
  assert.equal(normalized.clipboardSyncEnabled, false);
  assert.equal(normalizeDisplayPrefs({ disableClipboard: false }).clipboardSyncEnabled, false, "Legacy allow permission is not sync consent");
  assert.equal(normalizeDisplayPrefs({ clipboardSyncEnabled: true }).clipboardSyncEnabled, true);
  assert.equal(normalizeDisplayPrefs({ clipboardSyncEnabled: "true" }).clipboardSyncEnabled, false);
  assert.equal(Object.hasOwn(normalized, 'lockAfterSessionEnd'), false, 'retired lock setting is ignored on upgrade');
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

test('clampInt rejects null, booleans, and blank strings and falls back to touch default targetFps', () => {
  for (const invalid of [null, '', '   ', false, true]) {
    const desktop = normalizeDisplayPrefs({ targetFps: invalid, customBitrate: invalid }, false);
    const touch = normalizeDisplayPrefs({ targetFps: invalid, customBitrate: invalid }, true);
    assert.equal(desktop.targetFps, 60);
    assert.equal(touch.targetFps, 30);
    assert.equal(desktop.customBitrate, DEFAULT_DISPLAY_PREFS.customBitrate);
    assert.equal(touch.customBitrate, DEFAULT_DISPLAY_PREFS.customBitrate);
  }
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

test('all advertised resolutions remain selectable once in host order, including rotated and low modes', () => {
  const sizes = [
    { width: 1366, height: 768 },
    { width: 2880, height: 1800 },
    { width: 1768, height: 992 },
    { width: 1024, height: 768 },
    { width: 768, height: 1024 },
    { width: 800, height: 600 },
    { width: 640, height: 480 },
  ];
  assert.deepEqual(uniqueResolutions([sizes[0], ...sizes, { ...sizes[3] }]), sizes);
  assert.deepEqual(uniqueResolutions([]), []);
});

test('the Mac picker uses each display scale without rescaling video, other hosts or legacy peers', () => {
  const frame = { width: 3024, height: 1964 };
  const monitor = { index: 0, name: 'Internal', x: 0, y: 0, online: true, ...frame, scale: 2 };
  const external = { ...monitor, index: 1, name: 'External', width: 1920, height: 1080, scale: 1 };
  const mac = { platform: 'Mac OS', displays: [monitor, external] };
  assert.deepEqual(currentRemoteResolution(mac, 0, frame), { width: 1512, height: 982 });
  assert.deepEqual(frame, { width: 3024, height: 1964 });
  assert.deepEqual(currentRemoteResolution(mac, 1, external), { width: 1920, height: 1080 });
  assert.deepEqual(currentRemoteResolution(mac, 0, { width: 2560, height: 1664 }), { width: 1280, height: 832 });
  assert.deepEqual(currentRemoteResolution({ ...mac, platform: 'Linux' }, 0, frame), frame);
  for (const scale of [undefined, 0, NaN, Infinity]) {
    assert.equal(currentRemoteResolution({ ...mac, displays: [{ ...monitor, scale }] }, 0, frame), undefined);
  }
});

test('weak network hints only suggest a moderately smaller advertised mode of similar proportions', () => {
  const current = { width: 1512, height: 982 };
  const smaller = { width: 1280, height: 832 };
  const unsuitable = [current, { width: 1800, height: 1169 }, { width: 1024, height: 768 },
    { width: 756, height: 491 }, { width: 1470, height: 956 }];
  assert.equal(suggestLowerResolution(current, unsuitable), undefined);
  assert.equal(suggestLowerResolution(current, [smaller]), undefined);
  assert.equal(suggestLowerResolution(current, [...unsuitable, { width: 1152, height: 748 }, smaller]), smaller);
});

test('resolveEffectiveDisplayPrefs overlays per-device overrides without mutating global defaults', () => {
  const global = { ...DEFAULT_DISPLAY_PREFS, qualityPreset: 'balanced' as const, targetFps: 30, viewStyle: 'fit' as const };
  const merged = resolveEffectiveDisplayPrefs(global, {
    qualityPreset: 'best', customBitrate: 140, targetFps: 60, codec: 'h264', trueColor: true, viewStyle: 'original', zoom: 1.5,
  });
  assert.equal(global.qualityPreset, 'balanced');
  assert.equal(global.targetFps, 30);
  assert.equal(global.viewStyle, 'fit');
  assert.equal(merged.qualityPreset, 'best');
  assert.equal(merged.customBitrate, 140);
  assert.equal(merged.targetFps, 60);
  assert.equal(merged.codec, 'h264');
  assert.equal(merged.trueColor, true);
  assert.equal(merged.viewStyle, 'original');
  assert.equal(merged.enlargeCursor, global.enlargeCursor);
  assert.equal(resolveEffectiveDisplayPrefs(global, undefined), global);
  assert.equal(resolveEffectiveDisplayPrefs(global, { viewStyle: 'custom', zoom: 0.67 }).viewStyle, 'fit');
  assert.deepEqual(extractDeviceDisplayPrefs({ viewStyle: 'original', enlargeCursor: true }), { viewStyle: 'original', zoom: 1 });
  assert.deepEqual(
    omitDeviceDisplayPrefs({
      viewStyle: 'original',
      qualityPreset: 'custom',
      customBitrate: 120,
      targetFps: 30,
      codec: 'vp9',
      trueColor: true,
      useRemoteIme: true,
      viewOnly: true,
      modifierMapping: 'swap',
    }),
    { useRemoteIme: true, viewOnly: true, modifierMapping: 'swap' },
  );
});

test('computeZoomCommitPatch normalizes fit, 1:1 original, tolerance bounds, and custom zoom', () => {
  assert.deepEqual(computeZoomCommitPatch('fit', 1), { viewStyle: 'fit', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('fit', 1.05), { viewStyle: 'fit', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('original', 1), { viewStyle: 'original', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('original', 3.28), { viewStyle: 'original', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('custom', 0.98), { viewStyle: 'fit', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('custom', 0.976), { viewStyle: 'fit', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('custom', 1.02), { viewStyle: 'fit', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('custom', 1.024), { viewStyle: 'fit', zoom: 1 });
  assert.deepEqual(computeZoomCommitPatch('custom', 0.97), { viewStyle: 'custom', zoom: 0.97 });
  assert.deepEqual(computeZoomCommitPatch('custom', 0.674), { viewStyle: 'custom', zoom: 0.67 });
  assert.deepEqual(computeZoomCommitPatch('custom', 1.03), { viewStyle: 'custom', zoom: 1.03 });
  assert.deepEqual(computeZoomCommitPatch('custom', 2.5), { viewStyle: 'custom', zoom: 2.5 });
  assert.deepEqual(computeZoomCommitPatch('custom', 0.1), { viewStyle: 'custom', zoom: 0.25 });
  assert.deepEqual(computeZoomCommitPatch('custom', 5), { viewStyle: 'custom', zoom: 4 });
  assert.equal(computeZoomCommitPatch('custom', NaN), null);
});

test('resolveRestoredView supports custom, original, fit, zoom-out, and legacy records', () => {
  assert.deepEqual(resolveRestoredView('fit', undefined), { viewMode: 'fit', zoom: 1 });
  assert.deepEqual(resolveRestoredView('original', undefined), { viewMode: 'original', zoom: 1 });
  assert.deepEqual(resolveRestoredView('fit', { viewStyle: 'original', zoom: 1 }), { viewMode: 'original', zoom: 1 });
  assert.deepEqual(resolveRestoredView('original', { viewStyle: 'fit', zoom: 1 }), { viewMode: 'fit', zoom: 1 });
  assert.deepEqual(resolveRestoredView('fit', { viewStyle: 'custom', zoom: 0.67 }), { viewMode: 'custom', zoom: 0.67 });
  assert.deepEqual(resolveRestoredView('fit', { viewStyle: 'custom', zoom: 2.5 }), { viewMode: 'custom', zoom: 2.5 });
  assert.deepEqual(resolveRestoredView('original', { viewStyle: 'custom', zoom: 1 }), { viewMode: 'fit', zoom: 1 });
  assert.deepEqual(resolveRestoredView('original', { viewStyle: 'custom' }), { viewMode: 'fit', zoom: 1 });
  // Legacy records written before viewStyle: 'custom' existed
  assert.deepEqual(resolveRestoredView('fit', { zoom: 0.67 }), { viewMode: 'custom', zoom: 0.67 });
  assert.deepEqual(resolveRestoredView('fit', { zoom: 2.5 }), { viewMode: 'custom', zoom: 2.5 });
  assert.deepEqual(resolveRestoredView('fit', { viewStyle: 'original', zoom: 0.67 }), { viewMode: 'custom', zoom: 0.67 });
  assert.deepEqual(resolveRestoredView('fit', { viewStyle: 'original', zoom: 2.5 }), { viewMode: 'custom', zoom: 2.5 });
  assert.deepEqual(resolveRestoredView('fit', { viewStyle: 'original', zoom: 1.01 }), { viewMode: 'original', zoom: 1 });
  assert.deepEqual(resolveRestoredView('fit', { zoom: 1.02 }), { viewMode: 'fit', zoom: 1 });
  assert.deepEqual(resolveRestoredView('fit', { zoom: 0.98 }), { viewMode: 'fit', zoom: 1 });
});
