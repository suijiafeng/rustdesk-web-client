import assert from 'node:assert/strict';
import test from 'node:test';
import type { Dispatch, SetStateAction } from 'react';
import type { SessionStats } from './sessionStats.ts';
import { createDiagnosticsState, recordPingSent } from './diagnostics';
import { normalizeDisplayPrefs } from './displayPrefs';
import type { PeerMessage, ServerMessage } from './protocol';
import { createSessionMessageHandler, type SessionMessageContext } from './sessionMessages';

function cell<T>(initial: T) {
  let value = initial;
  const set: Dispatch<SetStateAction<T>> = next => { value = typeof next === 'function' ? (next as (previous: T) => T)(value) : next; };
  return { get value() { return value; }, set };
}
const initialStats: SessionStats = {
  codec: '—', width: 0, height: 0, fps: 0, rxFps: 0, renderFps: 0, decodeQueueSize: 0,
  delayMs: 0, bitrate: 0, decoded: 0, dropped: 0, streamState: 'waiting',
};
const peer: PeerMessage = {
  type: 'peer', hostname: 'Example', platform: 'Linux', username: 'user', version: '1.5.3',
  currentDisplay: 0, encrypted: true,
  displays: [
    { index: 0, name: 'first', x: 100, y: 200, width: 800, height: 600, online: true },
    { index: 1, name: 'second', x: 900, y: 200, width: 640, height: 480, online: true },
    { index: 2, name: 'offline', x: 0, y: 0, width: 1, height: 1, online: false },
  ],
};
function fixture(connection: Partial<SessionMessageContext['connection']> = {}) {
  const events: Array<[string, ...unknown[]]> = [];
  const effect = (name: string) => (...args: unknown[]) => { events.push([name, ...args]); };
  const phase = cell<'idle' | 'connecting' | 'live' | 'error'>('connecting');
  const remotePeer = cell<PeerMessage | null>(null);
  const stats = cell(initialStats);
  const devices = cell<import('./devices').SavedDevice[]>([]);
  const cursorShape = cell<{ pixels: ImageData; hotX: number; hotY: number } | null>(null);
  const context: SessionMessageContext = {
    isDesktopPaused: () => false,
    peerId: '123 456 789', idServer: ' id.example ', relayServer: '', serverKey: '', forceRelay: false,
    host: ' host.example ', port: '', reconnectRequest: { current: null }, phaseRef: { current: 'connecting' },
    sizeRef: { current: { width: 1280, height: 720 } }, displayPrefsRef: { current: normalizeDisplayPrefs({ followWindow: true }) },
    cursorRef: { current: { x: 640, y: 360 } },
    cursorElRef: { current: { style: { visibility: '' } } as HTMLDivElement }, audioRef: { current: {
      configure: effect('audioFormat'), push: effect('audioFrame'),
    } }, diagStateRef: { current: createDiagnosticsState() },
    restart: { clear: effect('restartClear'), onResult: effect('restartResult') },
    setGatewayTokenRejected: effect('tokenRejected'),
    setGatewayAuthenticated: effect('gatewayAuth'), setPhase: phase.set, setConnectDialog: effect('dialog'), setMenuOpen: effect('menu'),
    setAuthRequired: effect('authRequired'), setPeer: remotePeer.set, setDisplay: effect('display'),
    setCursorEmbedded: effect('embedded'), setStats: stats.set, setDevices: devices.set,
    privacy: { onPermission: effect('privacyPermission'), onResult: effect('privacyResult') },
    setSessionWarning: effect('warning'),
    setViewMode: effect('viewMode'), setZoom: effect('zoom'), setPan: effect('pan'),
    onZoomReset: effect('zoomReset'),
    onPeerSaved: effect('peerSaved'),
    setResolutionOptions: effect('resolutions'), setCursorShape: cursorShape.set, setRtt: effect('rtt'),
    setGatewayVideo: effect('gatewayVideo'), setDiagSummary: effect('diagnostics'), setStatusDetail: effect('detail'),
    rememberDevicePassword: effect('remember'), handleClearSavedPassword: effect('clearPassword'), focusDesktopCapture: effect('focus'),
    placeCursor(x, y) {
      context.cursorRef.current = { x, y };
      context.cursorElRef.current!.style.visibility = '';
      events.push(['cursor', x, y]);
    },
    showSessionTip: effect('tip'), stopAudio: effect('stopAudio'), send: effect('send'),
    clipboard: { receive: effect('clipboard'), permission: effect('clipboardPermission') }, onSessionError: effect('terminal'),
    connection: {
      activeMode: 'id', targetPeerId: '123456789', targetIdServer: 'id.example', targetRelayServer: '', targetServerKey: '',
      targetForceRelay: false, targetHost: '', targetPortStr: '21118', targetPassword: 'test-password',
      shouldRemember: true, targetGatewayToken: 'test-token', targetDeviceKey: 'id:123456789', req: { gatewayToken: 'test-token' },
      ...connection,
    },
  };
  return { context, events, phase, remotePeer, stats, devices, cursorShape, handle: createSessionMessageHandler(context) };
}

test('live status retains reconnect credentials, saves requested password and clears gateway rejection', () => {
  const f = fixture();
  f.handle({ type: 'status', state: 'live', detail: 'encrypted' });
  assert.equal(f.phase.value, 'live');
  assert.equal(f.context.phaseRef.current, 'live');
  assert.equal(f.context.reconnectRequest.current?.peerId, '123456789');
  assert.equal(f.context.reconnectRequest.current?.gatewayToken, 'test-token');
  assert.ok(f.events.some(event => event[0] === 'remember' && event[1] === 'id:123456789'));
  assert.ok(f.events.some(event => event[0] === 'gatewayAuth' && event[1] === true));
  assert.ok(f.events.some(event => event[0] === 'detail' && event[1] === 'detailEncryptedSession'));
});

test('window following syncs once when ready and never restarts during a paused display change', () => {
  for (const peerFirst of [true, false]) {
    const f = fixture();
    const sent = () => f.events.filter(([name]) => name === 'send');
    if (peerFirst) f.handle(peer);
    f.handle({ type: 'status', state: 'live' });
    if (!peerFirst) f.handle(peer);
    f.handle(peer);
    f.handle({ type: 'status', state: 'live' });
    assert.deepEqual(sent(), [['send', { type: 'followWindow', enabled: true }]]);
    f.context.isDesktopPaused = () => true;
    f.handle({ ...peer, displays: peer.displays.slice(0, 1) });
    f.handle(peer);
    assert.equal(sent().length, 1);
  }
});

test('only the first authenticated login applies an explicit password choice', () => {
  for (const shouldRemember of [true, false, undefined]) {
    const f = fixture({ shouldRemember });
    f.handle({ type: 'status', state: 'live' });
    f.handle({ type: 'status', state: 'live' });
    const updates = f.events.filter(([name]) => name === 'remember' || name === 'clearPassword');
    assert.deepEqual(updates, shouldRemember === undefined ? [] : shouldRemember
      ? [['remember', 'id:123456789', 'test-password']]
      : [['clearPassword', 'id:123456789']]);
    assert.equal(f.context.reconnectRequest.current?.password, 'test-password');
    assert.equal(f.context.reconnectRequest.current?.remember, undefined);
  }
});

test('a failed reconnect still invalidates the rejected password only', () => {
  const f = fixture({ shouldRemember: undefined });
  f.handle({ type: 'status', state: 'error', code: 'PASSWORD_INVALID', stage: 'login', detail: 'Rejected' });
  assert.deepEqual(f.events.filter(([name]) => name === 'clearPassword'),
    [['clearPassword', 'id:123456789', 'test-password']]);
});

test('only an authenticated desktop commits its target, without its credentials', () => {
  const f = fixture();
  const targets: unknown[] = [];
  f.context.onDesktopAuthenticated = target => targets.push(target);
  f.handle({ type: 'status', state: 'connecting', detail: 'connecting' });
  f.handle(peer);
  assert.equal(targets.length, 0);
  f.handle({ type: 'status', state: 'live', detail: 'encrypted' });
  assert.deepEqual(targets, [{ mode: 'id', peerId: '123456789', idServer: 'id.example', relayServer: '',
    serverKey: '', forceRelay: false, host: '', port: '21118' }]);
  const failed = fixture();
  failed.context.onDesktopAuthenticated = () => assert.fail('Rejected login cannot change the desktop target');
  failed.handle({ type: 'status', state: 'error', code: 'PASSWORD_INVALID', stage: 'login', detail: 'Rejected' });
});

test('connection progress uses a translation key for gateway and legacy messages', () => {
  const f = fixture();
  f.handle({ type: 'status', state: 'connecting', detail: 'dialing the host' });
  f.handle({ type: 'status', state: 'connecting' });
  assert.deepEqual(f.events, [['detail', 'detailDialingHost'], ['detail', 'detailDialingHost']]);
});

test('authentication errors preserve terminal status, clear stale passwords and request tokens', () => {
  for (const detail of ['Wrong Password', 'gateway token required']) {
    const f = fixture();
    f.handle({ type: 'status', state: 'error', detail });
    assert.equal(f.phase.value, 'error');
    assert.equal(f.context.phaseRef.current, 'error');
    assert.ok(f.events.some(event => event[0] === 'terminal'));
    assert.ok(f.events.some(event => event[0] === 'dialog' && event[1] === true));
    assert.ok(f.events.some(event => event[0] === (detail.includes('token') ? 'authRequired' : 'clearPassword')));
  }
});

test('password rejection identifies the attempted value while a gateway rejection leaves device passwords alone', () => {
  for (const type of ['status', 'error'] as const) {
    const rejected = fixture();
    const token = fixture();
    if (type === 'status') {
      rejected.handle({ type, state: 'error', detail: 'Wrong Password' });
      token.handle({ type, state: 'error', detail: 'Invalid gateway token' });
    } else {
      rejected.handle({ type, message: 'Wrong Password' });
      token.handle({ type, message: 'Invalid gateway token' });
    }
    assert.deepEqual(rejected.events.filter(([name]) => name === 'clearPassword'),
      [['clearPassword', 'id:123456789', 'test-password']]);
    assert.ok(!token.events.some(([name]) => name === 'clearPassword'));
    assert.ok(token.events.some(([name, value]) => name === 'tokenRejected' && value === true));
  }
});

test('peer and display messages preserve per-session cursor origins, dimensions and device history', () => {
  const f = fixture();
  f.handle(peer);
  assert.deepEqual(f.context.sizeRef.current, { width: 800, height: 600 });
  assert.equal(f.devices.value[0].peerId, '123456789');
  f.events.length = 0;
  f.handle({ type: 'cursor', x: 130, y: 240 });
  assert.deepEqual(f.events, [['cursor', 30, 40]]);
  f.handle({ type: 'display', display: 0, x: 100, y: 200, width: 800, height: 600 });
  assert.ok(!f.events.some(([name]) => ['viewMode', 'zoom', 'pan'].includes(String(name))),
    'Reconfirming the same desktop after reconnect must keep its viewport');
  f.handle({ type: 'display', display: 1, x: 900, y: 200, width: 640, height: 480, cursorEmbedded: true });
  f.handle({ type: 'cursor', x: 940, y: 250 });
  assert.deepEqual(f.events.at(-1), ['cursor', 40, 50]);
  assert.equal(f.stats.value.width, 640);
  assert.ok(f.events.some(event => event[0] === 'viewMode' && event[1] === 'fit'));
  f.handle({ type: 'cursor', x: 10, y: 10 });
  assert.equal(f.context.cursorElRef.current?.style.visibility, 'hidden');
  const other = fixture();
  other.handle({ type: 'cursor', x: 30, y: 40 });
  assert.deepEqual(other.events, [['cursor', 30, 40]]);

  // Active local cursor movement suppresses stale remote echo rubber-banding, then resumes cleanly
  const activeUntil = { current: performance.now() + 5000 };
  const localActive = fixture();
  localActive.context.localCursorActiveUntilRef = activeUntil;
  localActive.handle(peer);
  localActive.events.length = 0;
  localActive.handle({ type: 'cursor', x: 130, y: 240 });
  assert.deepEqual(localActive.events, [], 'stale remote cursor echo must be suppressed during local move');
  activeUntil.current = performance.now() - 1;
  localActive.handle({ type: 'cursor', x: 130, y: 240 });
  assert.deepEqual(localActive.events, [['cursor', 30, 40]], 'remote cursor updates resume once suppression expires');
});

test('only the first peer centers the pointer and repeat updates preserve local drag precision', () => {
  const f = fixture();
  f.handle(peer);
  assert.deepEqual(f.context.cursorRef.current, { x: 400, y: 300 });
  f.context.placeCursor(320.25, 360.5);
  f.events.length = 0;
  f.handle(peer);
  f.handle({ type: 'display', display: 0, x: 100, y: 200, width: 800, height: 600 });
  assert.deepEqual(f.context.cursorRef.current, { x: 320.25, y: 360.5 });
  assert.ok(!f.events.some(([name]) => name === 'cursor'), 'A metadata refresh must not move the pointer or pan the view');
});

test('a held virtual button keeps its position through late cursor updates until release', () => {
  const f = fixture();
  let held = true;
  f.context.isMousePanelDragging = () => held;
  f.context.localCursorActiveUntilRef = { current: performance.now() - 1 };
  f.handle(peer);
  f.context.placeCursor(320, 360);
  f.handle({ type: 'cursor', x: 130, y: 240 });
  f.handle({ type: 'cursor', x: -100, y: 200 });
  assert.deepEqual(f.context.cursorRef.current, { x: 320, y: 360 });
  assert.equal(f.context.cursorElRef.current?.style.visibility, '');
  held = false;
  f.handle({ type: 'cursor', x: 130, y: 240 });
  assert.deepEqual(f.context.cursorRef.current, { x: 30, y: 40 });
});

test('only screen changes and explicit replies settle a switch after the initial snapshot', () => {
  const f = fixture();
  const reports = () => f.events.filter(([name]) => name === 'display').map(([, index]) => index);
  f.handle(peer);
  f.handle({ ...peer, hostname: 'New name' });
  f.handle({ ...peer, displays: [{ ...peer.displays[0], width: 760 }, ...peer.displays.slice(1)] });
  assert.equal(f.context.sizeRef.current.width, 760, 'screen geometry still updates');
  assert.deepEqual(reports(), [0], 'a repeated snapshot must not reject the pending request');
  f.handle({ ...peer, currentDisplay: 1 });
  f.handle({ ...peer, currentDisplay: 1, hostname: 'Renamed again' });
  assert.deepEqual(reports(), [0, 1], 'a peer snapshot can confirm a switch');
  f.handle({ type: 'display', display: 1, ...peer.displays[1] });
  assert.deepEqual(reports(), [0, 1, 1], 'an explicit refusal must still settle the request');
  f.handle({ type: 'focusedDisplay', display: 0 });
  assert.deepEqual(f.events.at(-1), ['send', { type: 'switchDisplay', display: 0 }]);
  f.handle(peer);
  assert.deepEqual(reports(), [0, 1, 1, 0], 'follow-window changes still update the selected screen');
});

test('a peer refresh before the monitor list catches up keeps the switched display geometry', () => {
  const f = fixture();
  f.handle({ ...peer, displays: [peer.displays[0]] });
  f.handle({ type: 'display', display: 1, ...peer.displays[1], cursorEmbedded: true });
  f.handle({ ...peer, currentDisplay: 1, displays: [peer.displays[0]] });
  f.handle({ type: 'cursor', x: 940, y: 250 });
  assert.deepEqual(f.events.at(-1), ['cursor', 40, 50]);
  assert.deepEqual(f.context.sizeRef.current, { width: 640, height: 480 });
  assert.deepEqual(f.events.filter(([name]) => name === 'embedded').at(-1), ['embedded', true]);
});

test('shrinking a display through either message clamps only out-of-range coordinates', () => {
  for (const source of ['peer', 'display']) {
    const f = fixture();
    f.handle(peer);
    f.context.placeCursor(780, 450.25);
    const smaller = { ...peer.displays[0], width: 640, height: 480 };
    if (source === 'peer') f.handle({ ...peer, displays: [smaller] });
    else f.handle({ type: 'display', display: 0, ...smaller });
    assert.deepEqual(f.context.cursorRef.current, { x: 639, y: 450.25 });
    f.handle({ type: 'display', display: 0, ...smaller, height: 400 });
    assert.deepEqual(f.context.cursorRef.current, { x: 639, y: 399 });
  }
});

test('switching displays restores a hidden pointer at its new local position unless it has since moved', () => {
  const f = fixture();
  f.handle(peer);
  f.handle({ type: 'cursor', x: 940, y: 250 });
  assert.equal(f.context.cursorElRef.current?.style.visibility, 'hidden');
  f.handle(peer);
  assert.equal(f.context.cursorElRef.current?.style.visibility, 'hidden');
  f.handle({ type: 'display', display: 1, ...peer.displays[1] });
  assert.equal(f.context.cursorElRef.current?.style.visibility, '');
  assert.deepEqual(f.context.cursorRef.current, { x: 40, y: 50 });

  f.handle({ type: 'cursor', x: 130, y: 240 });
  f.context.placeCursor(125, 150);
  f.handle(peer);
  assert.deepEqual(f.context.cursorRef.current, { x: 125, y: 150 });

  f.handle({ type: 'cursor', x: -600, y: 300 });
  f.handle({ ...peer, displays: [{ ...peer.displays[0], x: -800 }] });
  assert.equal(f.context.cursorElRef.current?.style.visibility, '');
  assert.deepEqual(f.context.cursorRef.current, { x: 200, y: 100 });
});

test('peer calls onPeerSaved with the saved device key after upserting the device', () => {
  let savedCountDuringCallback = 0;
  const f = fixture();
  f.context.onPeerSaved = (key) => {
    savedCountDuringCallback = f.devices.value.filter((device) => device.key === key).length;
    f.events.push(['peerSaved', key]);
  };
  const handle = createSessionMessageHandler(f.context);
  handle(peer);
  const saved = f.devices.value[0];
  assert.ok(saved);
  assert.equal(savedCountDuringCallback, 1);
  assert.deepEqual(f.events.find(([name]) => name === 'peerSaved'), ['peerSaved', saved.key]);
});

test('display changes cancel pending zoom persistence before resetting the view to fit', () => {
  const f = fixture();
  f.handle(peer);
  f.events.length = 0;
  f.handle({ type: 'display', display: 0, ...peer.displays[0] });
  assert.deepEqual(f.events.filter(([name]) => name === 'zoomReset' || name === 'viewMode'), []);
  f.handle({ type: 'display', display: 1, ...peer.displays[1] });
  assert.deepEqual(
    f.events.filter(([name]) => name === 'zoomReset' || name === 'viewMode' || name === 'zoom' || name === 'pan'),
    [['zoomReset'], ['viewMode', 'fit'], ['zoom', 1], ['pan', { panX: 0, panY: 0 }]],
  );
});

test('focused display follows only a different online display while enabled', () => {
  const f = fixture(); f.handle(peer); f.events.length = 0;
  for (const display of [0, 2, 99, 1]) f.handle({ type: 'focusedDisplay', display });
  assert.deepEqual(f.events, [['send', { type: 'switchDisplay', display: 1 }]]);
  f.context.displayPrefsRef.current.followWindow = false;
  f.handle({ type: 'focusedDisplay', display: 1 });
  assert.equal(f.events.length, 1);
});

test('permissions, privacy and restart results delegate to domain controllers and update peer flags', () => {
  const f = fixture(); f.handle(peer);
  f.handle({ type: 'permissions', privacyAllowed: false, clipboardAllowed: false });
  assert.equal(f.remotePeer.value?.privacyAllowed, false);
  assert.equal(f.remotePeer.value?.clipboardAllowed, false);
  assert.ok(f.events.some(event => event[0] === 'privacyPermission' && event[1] === false));
  f.handle({ type: 'restartPermission', allowed: false });
  assert.equal(f.remotePeer.value?.restartAllowed, false);
  f.handle({ type: 'privacyResult', enabled: true, failed: false });
  assert.ok(f.events.some(event => event[0] === 'privacyResult' && (event[1] as { enabled?: boolean; failed: boolean }).enabled === true));
  f.handle({ type: 'restartResult', sent: false });
  assert.ok(f.events.some(event => event[0] === 'restartResult' && event[1] === false));
  f.handle({ type: 'status', state: 'live', detail: 'encrypted' });
  assert.ok(f.events.some(event => event[0] === 'restartClear'));
  f.events.length = 0;
  f.context.phaseRef.current = 'connecting';
  f.handle({ type: 'status', state: 'error', code: 'PASSWORD_INVALID', stage: 'login', detail: 'Rejected' });
  assert.ok(f.events.some(event => event[0] === 'restartClear'));
});

test('audio, clipboard and resolution messages reach their effects with existing preference guards', () => {
  const f = fixture();
  f.handle({ type: 'audioFormat', sampleRate: 48000, channels: 2 });
  f.handle({ type: 'audioFrame', packet: 'packet' });
  f.handle({ type: 'audioDenied' });
  assert.deepEqual(f.events.slice(0, 3), [['audioFormat', 48000, 2], ['audioFrame', 'packet'], ['stopAudio']]);
  f.context.displayPrefsRef.current.clipboardSyncEnabled = true;
  f.handle({ type: 'clipboard', text: 'first' });
  f.context.displayPrefsRef.current.clipboardSyncEnabled = false;
  f.handle({ type: 'clipboard', text: 'ignored' });
  assert.deepEqual(f.events.filter(event => event[0] === 'clipboard'), [['clipboard', 'first']]);
  const resolution: ServerMessage = { type: 'resolutions', display: 1, sizes: [{ width: 800, height: 600 }] };
  f.handle(resolution);
  assert.deepEqual(f.events.at(-1), ['resolutions', resolution]);
});

test('clipboard permission revocation and grant remain independent of sync consent', () => {
  const f = fixture();
  f.context.displayPrefsRef.current.clipboardSyncEnabled = true;
  f.handle({ type: 'permissions', privacyAllowed: true, clipboardAllowed: false });
  f.handle(peer); // A legacy peer refresh must not accidentally restore permission.
  f.handle({ type: 'clipboard', text: 'blocked' });
  assert.equal(f.remotePeer.value?.clipboardAllowed, false);
  assert.equal(f.events.some(event => event[0] === 'clipboard'), false);
  f.handle({ type: 'permissions', privacyAllowed: true, clipboardAllowed: true });
  f.handle({ type: 'clipboard', text: 'allowed' });
  assert.deepEqual(f.events.filter(event => event[0] === 'clipboardPermission'), [['clipboardPermission', false], ['clipboardPermission', false], ['clipboardPermission', true]]);
  assert.deepEqual(f.events.filter(event => event[0] === 'clipboard'), [['clipboard', 'allowed']]);
  assert.equal(f.context.displayPrefsRef.current.clipboardSyncEnabled, true);
});

test('legacy clipboard images cannot clear local text and mixed messages keep only non-empty text', () => {
  const f = fixture();
  f.context.displayPrefsRef.current.clipboardSyncEnabled = true;
  f.handle(JSON.parse('{"type":"clipboard","image":"iVBORw0KGgo="}'));
  f.handle(JSON.parse('{"type":"clipboard","image":"iVBORw0KGgo=","text":""}'));
  f.handle(JSON.parse('{"type":"clipboard","image":"iVBORw0KGgo=","text":"caption"}'));
  f.handle({ type: 'clipboard', text: '' });
  assert.deepEqual(f.events, [['clipboard', 'caption'], ['clipboard', '']]);
});

test('ICE changes reset stale probes and update the WebRTC label without repeating peer effects', () => {
  const f = fixture();
  f.handle({ type: 'rtt', ms: 5, route: 'webrtc-direct' });
  assert.equal(f.remotePeer.value, null);
  f.handle({ ...peer, route: 'webrtc' });
  const devices = f.devices.value;
  f.events.length = 0;
  f.context.diagStateRef.current = recordPingSent(createDiagnosticsState(), 1, performance.now() - 10);
  f.handle({ type: 'rtt', ms: 15, route: 'webrtc-relay' });
  assert.deepEqual(f.remotePeer.value, { ...peer, route: 'webrtc-relay' });
  assert.equal(f.context.diagStateRef.current.probes.length, 0);
  f.handle({ type: 'pong', seq: 1, clientTs: 0, serverTs: 0 });
  f.handle({ type: 'rtt', ms: 25, route: 'webrtc-direct' });
  assert.deepEqual(f.remotePeer.value, { ...peer, route: 'webrtc-direct' });
  assert.equal(f.devices.value, devices);
  assert.deepEqual(f.events.map(event => event[0]), ['diagnostics', 'rtt', 'diagnostics', 'rtt']);
  f.context.diagStateRef.current = recordPingSent(createDiagnosticsState(), 2, performance.now());
  f.handle({ type: 'rtt', ms: 25, route: 'webrtc-direct' });
  assert.equal(f.context.diagStateRef.current.probes.length, 1, 'same route keeps the current window');
  for (const route of ['direct', 'relay', 'wss-relay'] as const) {
    f.handle({ ...peer, route });
    f.handle({ type: 'rtt', ms: 10, route: 'webrtc-relay' });
    assert.deepEqual(f.remotePeer.value, { ...peer, route });
  }
});

test('desktop retry and connection details retain the latest path across partial peer updates', () => {
  const f = fixture();
  assert.equal(f.handle.getRoute(), undefined);
  f.handle({ ...peer, route: 'webrtc-direct' });
  f.handle({ type: 'rtt', ms: 35, route: 'webrtc-relay' });
  f.handle({ ...peer, currentDisplay: 1 });
  assert.equal(f.handle.getRoute(), 'webrtc-relay');
  assert.equal(f.remotePeer.value?.route, 'webrtc-relay');
  f.handle({ type: 'rtt', ms: 17, route: 'webrtc-direct' });
  assert.equal(f.handle.getRoute(), 'webrtc-direct');
  f.handle({ ...peer, route: 'relay' });
  f.handle(peer);
  assert.equal(f.handle.getRoute(), 'relay');
  assert.equal(f.remotePeer.value?.route, 'relay');
  assert.equal(fixture().handle.getRoute(), undefined);
});

test('monitor refreshes preserve gateway diagnostics until the socket reports a new path', () => {
  const f = fixture();
  const kcp = { route: 'direct', gatewayFamily: 'IPv6', gatewayTransport: 'udp-kcp' } as const;
  f.handle({ ...peer, ...kcp });
  f.handle({ ...peer, currentDisplay: 1 });
  assert.deepEqual(f.remotePeer.value, { ...peer, ...kcp, currentDisplay: 1 });
  f.handle({ ...peer, route: 'direct', gatewayFamily: 'IPv4' });
  f.handle(peer);
  assert.deepEqual(f.remotePeer.value, { ...peer, route: 'direct', gatewayFamily: 'IPv4' });
  f.handle({ ...peer, route: 'webrtc-direct' });
  assert.deepEqual(f.remotePeer.value, { ...peer, route: 'webrtc-direct' });
  const next = fixture();
  next.handle(peer);
  assert.deepEqual(next.remotePeer.value, peer);
});

test('target bitrate updates and clears independently of received bytes', () => {
  const f = fixture();
  f.handle({ type: 'targetBitrate', bps: 2_500_000 });
  assert.equal(f.stats.value.targetBitrate, 2_500_000);
  assert.equal(f.stats.value.bitrate, 0);
  f.handle({ type: 'targetBitrate', bps: null });
  assert.equal(f.stats.value.targetBitrate, undefined);
});

test('pong updates gateway metrics and WebRTC fallback shows a short session tip', () => {
  const f = fixture();
  f.context.diagStateRef.current = recordPingSent(createDiagnosticsState(), 1, performance.now() - 10);
  const gatewayVideo = { queuedBytes: 42, droppedFrames: 1, recovering: true };
  f.handle({ type: 'pong', seq: 1, clientTs: 0, serverTs: 0, gatewayVideo });
  assert.deepEqual(f.events[0], ['gatewayVideo', gatewayVideo]);
  assert.equal(f.events[1][0], 'diagnostics');
  f.context.diagStateRef.current = createDiagnosticsState();
  f.handle({ type: 'pong', seq: 1, clientTs: 0, serverTs: 0, gatewayVideo });
  assert.equal(f.events.length, 2, 'a late pong must not restore old recovery state after closing diagnostics');
  f.handle({ type: 'rtt', ms: 15 });
  assert.deepEqual(f.events.at(-1), ['rtt', 15, 15]);
  f.handle({ type: 'rtt', ms: 300, pacingMs: 0 });
  assert.deepEqual(f.events.at(-1), ['rtt', 300, 0]);
  f.handle({ type: 'delayProbe', id: 7 });
  assert.deepEqual(f.events.at(-1), ['send', { type: 'delayAck', id: 7 }]);
  f.handle({ type: 'webrtcFallback', reason: 'signaling timeout' });
  assert.deepEqual(f.events.at(-1), ['tip', 'webRtcFallback']);
  f.handle({ type: 'webrtcFallback', reason: 'signaling timeout', route: 'wss-relay' });
  assert.deepEqual(f.events.at(-1), ['tip', 'webRtcWssFallback']);
  assert.equal(f.phase.value, 'connecting');
});

test('generic errors are terminal while connecting and leave a live session active', () => {
  const f = fixture();
  f.handle({ type: 'error', message: 'Wrong Password' });
  assert.equal(f.phase.value, 'error');
  assert.ok(f.events.some(event => event[0] === 'terminal'));
  const live = fixture(); live.context.phaseRef.current = 'live';
  const payload = { code: 'TARGET_PORT_BLOCKED', stage: 'transport', detail: 'temporary problem' } as const;
  live.handle({ type: 'error', message: 'temporary problem', ...payload });
  assert.deepEqual(live.events.find(event => event[0] === 'warning'), ['warning', payload]);
  assert.equal(live.context.phaseRef.current, 'live');
  assert.equal(live.events.some(event => event[0] === 'terminal'), false);
});

test('invalid cursor shapes clear the cursor and unknown message types are ignored', () => {
  const f = fixture();
  f.handle({ type: 'cursorShape', shape: { width: 1, height: 1, hotX: 0, hotY: 0, rgba: '@@@' } });
  assert.equal(f.cursorShape.value, null);
  for (const type of ['hello', 'unknown', 'constructor', '__proto__']) f.handle({ type } as ServerMessage);
  assert.deepEqual(f.events, []);
});


test('a disposed session drops cursor recovery requests and cannot mutate a new session', () => {
  const f = fixture();
  f.handle({ type: 'cursorId', id: '7' });
  assert.deepEqual(f.events.at(-1), ['send', { type: 'cursorRequest', id: '7' }]);
  f.handle.dispose();
  const count = f.events.length;
  f.handle({ type: 'cursorId', id: '8' });
  f.handle(peer);
  assert.equal(f.events.length, count);
  assert.equal(f.cursorShape.value, null);
  assert.equal(f.remotePeer.value, null);
});


test('host keyboard authorization is optional, tracks partial updates and is isolated per socket', () => {
  const f = fixture();
  f.context.onKeyboardPermission = allowed => f.events.push(['keyboardPermission', allowed]);
  f.handle({ ...peer, keyboardAllowed: false });
  assert.equal(f.remotePeer.value?.keyboardAllowed, false);
  f.handle({ type: 'permissions', privacyAllowed: false, clipboardAllowed: true });
  assert.equal(f.remotePeer.value?.keyboardAllowed, false);
  f.handle(peer);
  assert.equal(f.remotePeer.value?.keyboardAllowed, false);
  f.handle({ type: 'permissions', keyboardAllowed: true, privacyAllowed: false, clipboardAllowed: true });
  assert.equal(f.remotePeer.value?.keyboardAllowed, true);
  assert.deepEqual(f.events.filter(([name]) => name === 'keyboardPermission'), [
    ['keyboardPermission', false], ['keyboardPermission', true],
  ]);
  f.handle.dispose();
  const next = fixture();
  next.handle(peer);
  assert.equal(next.remotePeer.value?.keyboardAllowed, undefined);
});

test('WebRTC route switch clears in-flight probes while preserving cumulative diagnostics and unanswered timestamp', () => {
  const f = fixture();
  f.handle({ ...peer, route: 'webrtc' });
  f.context.diagStateRef.current = {
    probes: [{ seq: 1, sentAt: 100, rttMs: null, lost: false }],
    totalSent: 5,
    totalReceived: 4,
    totalLost: 0,
    lastPongAt: 90,
  };
  f.handle({ type: 'rtt', ms: 20, route: 'webrtc-direct' });
  assert.deepEqual(f.context.diagStateRef.current, {
    probes: [],
    totalSent: 5,
    totalReceived: 4,
    totalLost: 0,
    lastPongAt: 90,
    carriedUnansweredAt: [100],
  });
});

test('pre-login, login, and post-login errors enforce stage and phase rules for credential invalidation', () => {
  for (const stage of ['rendezvous', 'signaling', 'identity'] as const) {
    const f = fixture();
    f.handle({ type: 'status', state: 'error', code: 'PASSWORD_INVALID', stage, detail: 'Wrong Password' });
    assert.equal(f.events.some(event => event[0] === 'clearPassword'), false, `pre-login ${stage} must not clear password`);
    assert.equal(f.events.some(event => event[0] === 'authRequired'), false);
    assert.deepEqual(f.events.find(event => event[0] === 'detail'), ['detail', null, { code: 'HOST_REFUSED', stage, detail: 'Wrong Password' }]);
  }

  const loginHostToken = fixture();
  loginHostToken.handle({ type: 'status', state: 'error', code: 'GATEWAY_TOKEN_INVALID', stage: 'login', detail: 'Invalid token' });
  assert.equal(loginHostToken.events.some(event => event[0] === 'authRequired'), false, 'host login cannot reject gateway token');
  assert.deepEqual(loginHostToken.events.find(event => event[0] === 'detail'), ['detail', null, { code: 'HOST_REFUSED', stage: 'login', detail: 'Invalid token' }]);

  const admissionToken = fixture();
  admissionToken.handle({ type: 'status', state: 'error', code: 'GATEWAY_TOKEN_INVALID', stage: 'admission', detail: 'Invalid token' });
  assert.equal(admissionToken.events.some(event => event[0] === 'authRequired'), true);

  for (const message of [
    { type: 'status', state: 'error', code: 'PASSWORD_INVALID', stage: 'session', detail: 'Wrong Password' },
    { type: 'status', state: 'error', detail: 'Wrong Password' },
    { type: 'status', state: 'error', detail: 'Invalid token' },
  ] as const) {
    const live = fixture();
    live.context.phaseRef.current = 'live';
    live.handle(message);
    assert.equal(live.events.some(event => event[0] === 'clearPassword'), false, 'post-login error must not clear password');
    assert.equal(live.events.some(event => event[0] === 'authRequired'), false, 'post-login error must not reject gateway token');
  }
});
