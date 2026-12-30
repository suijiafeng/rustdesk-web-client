import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { buildWebRtcIceServers, getRuntimeConfig, parseRuntimeConfig, setRuntimeConfig } from './config.ts';
import { originAllowed, targetPortAllowed } from './security.ts';

const production = { NODE_ENV: 'production', RUSTDESK_GATEWAY_TOKEN: 'config-test-token' };

test('per-transport gateway admission settings are bounded and immutable', () => {
  assert.deepEqual(parseRuntimeConfig({}).admission, {
    ws: { concurrent: 128, perIp: 4, perMinute: 24 },
    http: { concurrent: 32, perIp: 4, perMinute: 24 },
  });
  const { admission } = parseRuntimeConfig({
    RUSTDESK_WS_CONCURRENCY: '200', RUSTDESK_WS_CONCURRENCY_PER_IP: '6', RUSTDESK_WS_PER_MINUTE_PER_IP: '45',
    RUSTDESK_HTTP_CONCURRENCY: '50', RUSTDESK_HTTP_CONCURRENCY_PER_IP: '8', RUSTDESK_HTTP_PER_MINUTE_PER_IP: '90',
  });
  assert.deepEqual(admission.ws, { concurrent: 200, perIp: 6, perMinute: 45 });
  assert.deepEqual(admission.http, { concurrent: 50, perIp: 8, perMinute: 90 });
  assert.ok(Object.isFrozen(admission) && Object.isFrozen(admission.http) && Object.isFrozen(admission.ws));
  for (const kind of ['WS', 'HTTP']) {
    for (const [suffix, value] of [['CONCURRENCY', '0'], ['CONCURRENCY_PER_IP', '4097'], ['PER_MINUTE_PER_IP', '60001']]) {
      const name = `RUSTDESK_${kind}_${suffix}`;
      assert.throws(() => parseRuntimeConfig({ [name]: value }), new RegExp(name));
    }
  }
});

test('UDP helper concurrency and launch budgets are independent of WebSocket admission', () => {
  const defaults = parseRuntimeConfig(production);
  assert.equal(defaults.udpPunchEnabled, false);
  assert.equal(defaults.udpKcpConcurrency, 8);
  assert.equal(defaults.udpKcpStartsPerMinute, 60);
  const limits = parseRuntimeConfig({
    ...production, RUSTDESK_UDP_KCP_CONCURRENCY: '1', RUSTDESK_UDP_KCP_STARTS_PER_MINUTE: '10',
  });
  assert.equal(limits.udpKcpConcurrency, 1);
  assert.equal(limits.udpKcpStartsPerMinute, 10);
  assert.deepEqual(limits.admission, defaults.admission);
  for (const [setting, max] of [['CONCURRENCY', 128], ['STARTS_PER_MINUTE', 4096]] as const) {
    const name = 'RUSTDESK_UDP_KCP_' + setting;
    for (const value of ['0', '-1', 'NaN', '1.2', String(max + 1)]) {
      assert.throws(() => parseRuntimeConfig({ [name]: value }), new RegExp(name));
    }
  }
});

test('configuration applies explicit defaults and preserves production target restrictions', () => {
  const development = parseRuntimeConfig({});
  assert.equal(development.host, '127.0.0.1');
  assert.equal(development.port, 3000);
  assert.equal(development.webRtcEnabled, false);
  assert.equal(development.requireOrigin, false);
  assert.equal(development.defaultForceRelay, false);
  assert.equal(development.udpPunchEnabled, false);
  assert.equal(parseRuntimeConfig({ RUSTDESK_ENABLE_UDP_PUNCH: 'true' }).udpPunchEnabled, true);
  assert.equal(development.allowPrivateTargets, true);
  const config = parseRuntimeConfig({ ...production, RUSTDESK_ALLOWED_TARGET_PORTS: '32116, 32117,32116' });
  assert.equal(config.production, true);
  assert.equal(config.allowPrivateTargets, false);
  assert.deepEqual(config.allowedTargetPorts, [32116, 32117]);
  assert.equal(targetPortAllowed(32116, false, config), true);
  assert.equal(targetPortAllowed(8080, false, config), false);
  assert.equal(parseRuntimeConfig({ ...production, RUSTDESK_ALLOW_PRIVATE_TARGETS: ' true ' }).allowPrivateTargets, true);
});

test('malformed configuration fails before any listener or dialer starts', () => {
  for (const setting of ['RUSTDESK_ENABLE_WEBRTC', 'RUSTDESK_REQUIRE_ORIGIN', 'RUSTDESK_ALLOW_PRIVATE_TARGETS',
    'RUSTDESK_DEFAULT_FORCE_RELAY', 'RUSTDESK_ENABLE_UDP_PUNCH', 'RENDER']) {
    for (const value of ['Y', '1', 'treu']) assert.throws(() => parseRuntimeConfig({ [setting]: value }), new RegExp(setting));
    assert.doesNotThrow(() => parseRuntimeConfig({ [setting]: ' TRUE ' }));
    assert.doesNotThrow(() => parseRuntimeConfig({ [setting]: 'false' }));
  }
  for (const port of ['0', '-1', '65536', '1.5', '1e3', '3000oops']) {
    assert.throws(() => parseRuntimeConfig({ PORT: port }), /PORT/);
    assert.throws(() => parseRuntimeConfig({ RUSTDESK_ALLOWED_TARGET_PORTS: `21116,${port}` }), /RUSTDESK_ALLOWED_TARGET_PORTS/);
  }
  for (const origin of ['https://host/path', 'https://user:pass@host', 'https:host', 'null', 'wss://host', 'https://host?secret=1']) {
    assert.throws(() => parseRuntimeConfig({ RUSTDESK_ALLOWED_ORIGINS: origin }), /RUSTDESK_ALLOWED_ORIGINS/);
  }
  assert.throws(() => parseRuntimeConfig({ RUSTDESK_TRUSTED_PROXIES: '*' }), /RUSTDESK_TRUSTED_PROXIES/);
  assert.throws(() => parseRuntimeConfig({ RUSTDESK_CLIENT_IP_HEADER: 'forwarded' }), /RUSTDESK_CLIENT_IP_HEADER/);
  assert.throws(() => parseRuntimeConfig({ HOST: 'localhost:3000' }), /HOST/);
  assert.throws(() => parseRuntimeConfig({ NODE_ENV: 'prodution' }), /NODE_ENV/);
});

test('origin rules preserve exact sites and accept port wildcards only for localhost', () => {
  const config = parseRuntimeConfig({
    ...production,
    RUSTDESK_ALLOWED_ORIGINS: 'HTTPS://Desk.Example:443, HTTP://LocalHost:*,http://localhost:*,https://localhost:*',
  });
  assert.equal(config.allowedOrigins, 'https://desk.example,http://localhost:*,https://localhost:*');
  for (const entry of ['localhost:*', 'ws://localhost:*', 'http://localhost:*/path', 'http://localhost:8*',
    'https://desk.example:*', 'https://*.example', 'http://127.0.0.1:*', 'http://[::1]:*']) {
    assert.throws(() => parseRuntimeConfig({ ...production, RUSTDESK_ALLOWED_ORIGINS: `http://localhost:*,${entry}` }),
      /RUSTDESK_ALLOWED_ORIGINS/, entry);
  }
});

test('production token normalization never returns or logs a rejected token in errors', () => {
  for (const token of ['', '  ', 'CHANGE_ME', '"YOUR_GATEWAY_TOKEN"']) {
    assert.throws(() => parseRuntimeConfig({ ...production, RUSTDESK_GATEWAY_TOKEN: token }), /Set RUSTDESK_GATEWAY_TOKEN/);
  }
  assert.equal(parseRuntimeConfig({ ...production, RUSTDESK_GATEWAY_TOKEN: ' "test-token" ' }).gatewayToken, 'test-token');
  assert.throws(() => parseRuntimeConfig({ ...production, PORT: 'secret-like-invalid-value' }), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes('secret-like-invalid-value'), false);
    assert.equal(error.message.includes(production.RUSTDESK_GATEWAY_TOKEN), false);
    return true;
  });
});

test('Render public origin comes only from the documented deployment URL and explicit allowlists win', () => {
  const renderEnv = { ...production, RENDER: 'true', RENDER_EXTERNAL_URL: 'https://rustdesk-web-client.onrender.com' };
  const config = parseRuntimeConfig(renderEnv);
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.allowedOrigins, renderEnv.RENDER_EXTERNAL_URL);
  assert.equal(originAllowed(renderEnv.RENDER_EXTERNAL_URL, 'internal:3000', config.allowedOrigins, true, {
    protocol: config.requestProtocol('192.0.2.1', {}),
  }), true);
  assert.equal(originAllowed('https://attacker.onrender.com', 'internal:3000', config.allowedOrigins, true), false);
  assert.equal(originAllowed('http://rustdesk-web-client.onrender.com', 'internal:3000', config.allowedOrigins, true), false);
  assert.equal(parseRuntimeConfig({ ...renderEnv, RENDER: 'false' }).allowedOrigins, '');
  assert.equal(parseRuntimeConfig({ ...renderEnv, RUSTDESK_ALLOWED_ORIGINS: 'HTTPS://DESK.EXAMPLE:443' }).allowedOrigins, 'https://desk.example');
  assert.equal(parseRuntimeConfig({ ...renderEnv, RUSTDESK_ALLOWED_ORIGINS: '*' }).allowedOrigins, '*');
  for (const url of ['http://app.onrender.com', 'https://app.onrender.com/extra', 'https://app.onrender.com.evil.test',
    'https://app.onrender.com:444', 'https://user@app.onrender.com']) {
    assert.throws(() => parseRuntimeConfig({ ...renderEnv, RENDER_EXTERNAL_URL: url }), /RENDER_EXTERNAL_URL/);
  }
});

test('a parsed runtime snapshot is immutable and can be injected without mutating process.env', () => {
  const env = { ...production, RUSTDESK_TRUSTED_PROXIES: '127.0.0.1', RUSTDESK_DEFAULT_FORCE_RELAY: 'true' };
  const config = parseRuntimeConfig(env);
  const restore = setRuntimeConfig(config);
  try {
    env.RUSTDESK_DEFAULT_FORCE_RELAY = 'false';
    env.RUSTDESK_TRUSTED_PROXIES = '';
    assert.equal(getRuntimeConfig(), config);
    assert.equal(getRuntimeConfig().defaultForceRelay, true);
    assert.equal(config.clientAddress('127.0.0.1', { 'x-forwarded-for': '192.0.2.7' }), '192.0.2.7');
    assert.equal(config.requestProtocol('127.0.0.1', { 'x-forwarded-proto': 'https' }), 'https:');
    assert.equal(Object.isFrozen(config), true);
    assert.equal(Object.isFrozen(config.allowedTargetPorts), true);
  } finally { restore(); }
});

test('WebRTC ICE/TURN configuration validates URLs and issues coturn HMAC-SHA1 or static credentials', () => {
  const defaultIce = buildWebRtcIceServers(parseRuntimeConfig({}).webRtcIce);
  assert.deepEqual(defaultIce, [{ urls: 'stun:stun.cloudflare.com:3478' }]);

  const dynamicConfig = parseRuntimeConfig({
    ...production,
    RUSTDESK_WEBRTC_ICE_SERVERS: 'stun:stun.example.com:3478, turn:turn.example.com:3478?transport=udp',
    RUSTDESK_WEBRTC_TURN_SECRET: 'super-secret-turn-key',
    RUSTDESK_WEBRTC_TURN_TTL: '1800',
  });
  const dynamicServers = buildWebRtcIceServers(dynamicConfig.webRtcIce, 1_700_000_000);
  assert.equal(dynamicServers.length, 2);
  assert.deepEqual(dynamicServers[0], { urls: 'stun:stun.example.com:3478' });
  assert.equal(dynamicServers[1].urls, 'turn:turn.example.com:3478?transport=udp');
  assert.ok(dynamicServers[1].username?.startsWith('1700001800:'));
  const expectedCred = crypto
    .createHmac('sha1', 'super-secret-turn-key')
    .update(dynamicServers[1].username!)
    .digest('base64');
  assert.equal(dynamicServers[1].credential, expectedCred);

  const staticConfig = parseRuntimeConfig({
    ...production,
    RUSTDESK_WEBRTC_ICE_SERVERS: 'turns:turn.example.com:5349?transport=tcp',
    RUSTDESK_WEBRTC_TURN_USERNAME: 'alice',
    RUSTDESK_WEBRTC_TURN_CREDENTIAL: 'pass123',
  });
  assert.deepEqual(buildWebRtcIceServers(staticConfig.webRtcIce), [
    { urls: 'turns:turn.example.com:5349?transport=tcp', username: 'alice', credential: 'pass123' },
  ]);

  assert.throws(
    () => parseRuntimeConfig({ RUSTDESK_WEBRTC_ICE_SERVERS: 'https://not-ice.example.com' }),
    /RUSTDESK_WEBRTC_ICE_SERVERS/,
  );
  assert.throws(
    () => parseRuntimeConfig({ RUSTDESK_WEBRTC_TURN_USERNAME: 'only-user' }),
    /RUSTDESK_WEBRTC_TURN_USERNAME/,
  );
  assert.throws(
    () => parseRuntimeConfig({ RUSTDESK_WEBRTC_TURN_TTL: '10' }),
    /RUSTDESK_WEBRTC_TURN_TTL/,
  );
});

test('persistent session configuration validates TTL, idle limits, and store path', () => {
  const defaults = parseRuntimeConfig(production);
  assert.equal(defaults.sessionTtlDays, 30);
  assert.equal(defaults.sessionIdleDays, 14);
  assert.equal(defaults.sessionStorePath, '');
  assert.equal(defaults.assetHistoryDir, '');

  const disabled = parseRuntimeConfig({ ...production, RUSTDESK_SESSION_TTL_DAYS: '0' });
  assert.equal(disabled.sessionTtlDays, 0);
  assert.equal(disabled.sessionIdleDays, 0);

  const shortTtl = parseRuntimeConfig({ ...production, RUSTDESK_SESSION_TTL_DAYS: '7' });
  assert.equal(shortTtl.sessionTtlDays, 7);
  assert.equal(shortTtl.sessionIdleDays, 7);

  const explicit = parseRuntimeConfig({
    ...production,
    RUSTDESK_SESSION_TTL_DAYS: '60',
    RUSTDESK_SESSION_IDLE_DAYS: '10',
    RUSTDESK_SESSION_STORE_PATH: ' .data/sessions.json ',
    RUSTDESK_ASSET_HISTORY_DIR: ' /var/lib/rustdesk/assets ',
  });
  assert.equal(explicit.sessionTtlDays, 60);
  assert.equal(explicit.sessionIdleDays, 10);
  assert.equal(explicit.sessionStorePath, path.resolve('.data/sessions.json'));
  assert.equal(explicit.assetHistoryDir, path.resolve('/var/lib/rustdesk/assets'));

  for (const bad of ['-1', '366', '1.5', 'abc']) {
    assert.throws(() => parseRuntimeConfig({ ...production, RUSTDESK_SESSION_TTL_DAYS: bad }), /RUSTDESK_SESSION_TTL_DAYS/);
  }
  for (const bad of ['0', '31', '-1', '1.5']) {
    assert.throws(() => parseRuntimeConfig({ ...production, RUSTDESK_SESSION_IDLE_DAYS: bad }), /RUSTDESK_SESSION_IDLE_DAYS/);
  }
  assert.throws(
    () => parseRuntimeConfig({ ...production, RUSTDESK_SESSION_TTL_DAYS: '0', RUSTDESK_SESSION_IDLE_DAYS: '1' }),
    /RUSTDESK_SESSION_IDLE_DAYS/,
  );
  assert.throws(
    () => parseRuntimeConfig({ ...production, RUSTDESK_SESSION_STORE_PATH: '/tmp/bad\npath.json' }),
    /RUSTDESK_SESSION_STORE_PATH/,
  );
  assert.throws(
    () => parseRuntimeConfig({ ...production, RUSTDESK_ASSET_HISTORY_DIR: '/tmp/bad\x00dir' }),
    /RUSTDESK_ASSET_HISTORY_DIR/,
  );
});

test('RUSTDESK_SESSION_STORE_PATH refuses source, static, and non-production repository paths', () => {
  const appRoot = '/srv/app';

  // Non-production mode rejects paths inside appRoot outside .data
  for (const unsafeDevPath of [`${appRoot}/sessions.json`, `${appRoot}/src/s.json`, `${appRoot}/data/s.json`]) {
    assert.throws(
      () => parseRuntimeConfig({ NODE_ENV: 'development', RUSTDESK_SESSION_STORE_PATH: unsafeDevPath }, { appRoot }),
      /RUSTDESK_SESSION_STORE_PATH/,
    );
  }
  assert.equal(
    parseRuntimeConfig({ NODE_ENV: 'development', RUSTDESK_SESSION_STORE_PATH: `${appRoot}/.data/s.json` }, { appRoot }).sessionStorePath,
    path.resolve(`${appRoot}/.data/s.json`),
  );
  assert.equal(
    parseRuntimeConfig({ NODE_ENV: 'development', RUSTDESK_SESSION_STORE_PATH: '/var/lib/rd/s.json' }, { appRoot }).sessionStorePath,
    path.resolve('/var/lib/rd/s.json'),
  );

  // Production mode allows data/ outside static dirs, but refuses source/static/build trees
  assert.equal(
    parseRuntimeConfig({ ...production, RUSTDESK_SESSION_STORE_PATH: `${appRoot}/data/sessions.json` }, { appRoot }).sessionStorePath,
    path.resolve(`${appRoot}/data/sessions.json`),
  );
  for (const unsafeProdPath of [
    `${appRoot}/dist/client/s.json`,
    `${appRoot}/public/s.json`,
    `${appRoot}/src/x.json`,
    `${appRoot}/node_modules/x.json`,
  ]) {
    assert.throws(
      () => parseRuntimeConfig({ ...production, RUSTDESK_SESSION_STORE_PATH: unsafeProdPath }, { appRoot }),
      /RUSTDESK_SESSION_STORE_PATH/,
    );
  }

  // Default appRoot rejects repository source paths
  assert.throws(
    () => parseRuntimeConfig({ ...production, RUSTDESK_SESSION_STORE_PATH: path.resolve('src/s.json') }),
    /RUSTDESK_SESSION_STORE_PATH/,
  );

  // Names beginning with '..' inside forbidden dirs must not bypass isInside()
  for (const unsafeProdPath of [
    `${appRoot}/public/..sessions.json`,
    `${appRoot}/dist/..sessions.json`,
  ]) {
    assert.throws(
      () => parseRuntimeConfig({ ...production, RUSTDESK_SESSION_STORE_PATH: unsafeProdPath }, { appRoot }),
      /RUSTDESK_SESSION_STORE_PATH/,
    );
  }
  assert.throws(
    () => parseRuntimeConfig({ NODE_ENV: 'development', RUSTDESK_SESSION_STORE_PATH: `${appRoot}/..sessions.json` }, { appRoot }),
    /RUSTDESK_SESSION_STORE_PATH/,
  );
});
