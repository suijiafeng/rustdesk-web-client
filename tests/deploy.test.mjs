import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkContainer } from '../build/checkContainer.mjs';

test('a healthy gateway alone cannot make an incomplete web deployment ready', async t => {
  const entry = '/assets/index-ABcd1234.js';
  const page = `<!doctype html><script type="module" src="${entry}"></script>`;
  const routes = {
    '/api/health': [200, 'application/json', '{"ok":true}'],
    '/': [200, 'text/html; charset=utf-8', page],
    [entry]: [200, 'text/javascript; charset=utf-8', 'export const client = true;'],
  };
  const server = createServer((req, res) => {
    const [status, type, body] = routes[req.url];
    res.writeHead(status, { 'Content-Type': type, 'X-RustDesk-Client': 'ABcd1234' });
    res.end(body);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  await checkContainer(origin);
  for (const [route, status, type, body] of [
    ['/', 404, 'text/html', page],
    ['/', 200, 'text/plain', page],
    ['/', 200, 'text/html', ''],
    ['/', 200, 'text/html', page.replace('ABcd1234', 'OldEntry')],
    [entry, 404, 'text/javascript', 'Missing script'],
    [entry, 200, 'text/html', page],
    [entry, 200, 'application/javascript', page],
    [entry, 200, 'text/javascript', '  '],
  ]) {
    const original = routes[route];
    routes[route] = [status, type, body];
    await assert.rejects(checkContainer(origin), /Invalid response|Client entry/);
    routes[route] = original;
  }
});

// Exercise the real script in a clean directory. No Docker daemon, host ports or real secrets.
function deployment(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'rustdesk-deploy-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (file, value) => writeFileSync(join(cwd, file), value, { mode: 0o700 });
  const read = file => readFileSync(join(cwd, file), 'utf8');
  copyFileSync(new URL('../deploy.sh', import.meta.url), join(cwd, 'deploy.sh'));
  write('docker', `#!/bin/sh
case "$1 $2" in
  "compose version") exit 0 ;;
  "ps --format") printf '%s\\n' "$DOCKER_PORTS" ;;
  "compose --env-file")
    [ "$4" = up ] || exit 2
    cp "$3" compose.env || exit 2
    echo "$HOST_BIND:$HOST_PORT $CONTAINER_NAME" > published
    if [ "$FAIL" = up ]; then exit 1; fi ;;
  "inspect --format")
    if [ "$FAIL" = health ]; then echo unhealthy; else echo healthy; fi ;;
  *) exit 2 ;;
esac
`);
  write('ss', '#!/bin/sh\nfor endpoint in $LISTENERS; do echo "LISTEN 0 1 $endpoint"; done\n');
  write('sleep', '#!/bin/sh\nexit 0\n');
  function run(args = [], env = {}, success = true) {
    const result = spawnSync('./deploy.sh', args, {
      cwd, env: { PATH: cwd + ':/usr/bin:/bin', ...env }, encoding: 'utf8', timeout: 15_000,
    });
    assert.ifError(result.error);
    const log = result.stdout + result.stderr;
    assert.equal(result.status === 0, success, log);
    assert.deepEqual(readdirSync(cwd).filter(name => name.startsWith('.env.docker.')), []);
    return log;
  }
  return { cwd, read, write, run };
}

test('first deployment binds to loopback and reuses the chosen port and quoted token', t => {
  const { cwd, read, run } = deployment(t);
  const token = 'example$VAR="x"\\secret';
  const log = run([], { RUSTDESK_GATEWAY_TOKEN: token, LISTENERS: '127.0.0.1:21120' });
  assert.ok(!log.includes('example'));
  assert.equal(read('published'), '127.0.0.1:21121 rustdesk-web-client\n');
  const saved = read('.env.docker');
  assert.equal(statSync(join(cwd, '.env.docker')).mode & 0o777, 0o600);
  assert.ok(saved.includes('RUSTDESK_GATEWAY_TOKEN="example$$VAR=\\"x\\"\\\\secret"'));
  run();
  assert.equal(read('compose.env'), saved);
  assert.equal(read('.env.docker'), saved);
  assert.equal(read('published'), '127.0.0.1:21121 rustdesk-web-client\n');
});

test('the running container keeps its own port when redeployed without arguments', t => {
  const { read, run } = deployment(t);
  run(['--name', 'my-gateway', '--bind', '127.0.0.2', '--port', '28080', '--token', 'initial']);
  const env = {
    DOCKER_PORTS: 'my-gateway 127.0.0.2:28080->3000/tcp',
    LISTENERS: '127.0.0.1:28080 127.0.0.2:28080',
  };
  const log = run([], env);
  assert.ok(log.includes('http://127.0.0.2:28080'));
  assert.equal(read('published'), '127.0.0.2:28080 my-gateway\n');
  for (const bind of ['127.0.0.1', '0.0.0.0']) {
    run(['--bind', bind, '--port', '28080'], env);
    assert.equal(read('published'), `${bind}:28081 my-gateway\n`);
  }
});

test('port selection checks host addresses, wildcard listeners and Docker-only publications', t => {
  const { read, run } = deployment(t);
  for (const [bind, LISTENERS, DOCKER_PORTS, selected] of [
    ['127.0.0.2', '127.0.0.1:28080', '', 28080],
    ['127.0.0.1', '0.0.0.0:28080 *:28081', '', 28082],
    ['[::1]', '[::1]:28080', '', 28081],
    ['::1', '[::]:28080', '', 28081],
    ['127.0.0.1', '', 'other 127.0.0.1:28080->80/tcp, 127.0.0.1:28081->80/udp', 28081],
    ['127.0.0.1', '*:28080', 'my-gateway 0.0.0.0:28080->3000/tcp, [::]:28080->3000/tcp', 28080],
  ]) {
    run(['--name', 'my-gateway', '--bind', bind, '--port', '28080', '--token', 'initial'], { LISTENERS, DOCKER_PORTS });
    assert.equal(read('published'), `${bind}:${selected} my-gateway\n`, JSON.stringify({ LISTENERS, DOCKER_PORTS }));
  }
  run(['--port', '21116', '--bind', '127.0.0.1']);
  assert.equal(read('published'), '127.0.0.1:21120 my-gateway\n');
});

test('redeployment retains old settings, accepts overrides and reads fresh Compose options', t => {
  const { read, write, run } = deployment(t);
  write('.env', 'HOST_PORT=21800\nRUSTDESK_GATEWAY_TOKEN=base\nRUSTDESK_ENABLE_WEBRTC=false\n');
  run();
  assert.equal(read('published'), '127.0.0.1:21800 rustdesk-web-client\n');
  assert.match(read('compose.env'), /RUSTDESK_ENABLE_WEBRTC=false/);
  assert.doesNotMatch(read('.env.docker'), /WEBRTC/);
  write('.env.docker', 'HOST_BIND="0.0.0.0"\nHOST_PORT=22000\nCONTAINER_NAME="custom"\n' +
    'RUSTDESK_GATEWAY_TOKEN="saved"\nRUSTDESK_REQUIRE_ORIGIN=true\n');
  write('.env', 'HOST_PORT=21800\nRUSTDESK_GATEWAY_TOKEN=base\nRUSTDESK_ENABLE_WEBRTC=true');
  assert.match(run(), /all interfaces/);
  assert.equal(read('published'), '0.0.0.0:22000 custom\n');
  assert.match(read('compose.env'), /RUSTDESK_ENABLE_WEBRTC=true\n/);
  assert.match(read('compose.env'), /RUSTDESK_GATEWAY_TOKEN="saved"/);
  const env = { HOST_BIND: '127.0.0.2', HOST_PORT: '23000', CONTAINER_NAME: 'new', RUSTDESK_GATEWAY_TOKEN: 'exported' };
  run(['--bind', '127.0.0.1', '--token', 'override'], env);
  run();
  assert.equal(read('published'), '127.0.0.1:23000 new\n');
  assert.match(read('.env.docker'), /RUSTDESK_REQUIRE_ORIGIN=true/);
  assert.match(read('.env.docker'), /RUSTDESK_GATEWAY_TOKEN="override"/);
  assert.doesNotMatch(read('.env.docker'), /WEBRTC|saved|exported/);
});

test('invalid settings and failed deployments leave the last working configuration intact', t => {
  const { run, read, write } = deployment(t);
  write('.env', 'RUSTDESK_REQUIRE_ORIGIN=true\n');
  run([], {}, false);
  run(['--token', 'initial']);
  const saved = read('.env.docker');
  run(['--bind', ''], {}, false);
  run(['--port', '65536'], {}, false);
  run(['--token', 'CHANGE_ME'], {}, false);
  for (const FAIL of ['up', 'health']) {
    run(['--name', 'replacement', '--port', '24000', '--token', 'changed'], { FAIL }, false);
    assert.equal(read('.env.docker'), saved);
  }
});
