import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidDevicePassword, isValidGatewayToken, parsePeerId } from '../../shared/connectionInput.ts';
import { parseConnectionTarget } from './connectionTarget.ts';

test('IDs preserve custom names and only remove grouping spaces from numbers', () => {
  assert.equal(parsePeerId(' 123 456\u00a0789 '), '123456789');
  for (const id of ['12345', 'Desk', 'workstation-01', 'Desk_2', 'a'.repeat(64)]) {
    assert.equal(parsePeerId(id), id);
  }
  for (const value of [123, null, [], '', ' ', 'a'.repeat(65), 'Lab PC', 'ab\u200bcd', '123\n45',
    'host:80', 'user@host', '<tag>', '../../file', '----']) {
    assert.equal(parsePeerId(value), null);
  }
});

test('typed and restored ID targets only retain the addresses needed to connect', () => {
  const target = { mode: 'id', peerId: '123 456', idServer: 'https://box.example:21116/path?private=1',
    relayServer: 'https://relay.example/ignore', serverKey: '', password: 'secret' } as const;
  assert.deepEqual(parseConnectionTarget(target), {
    mode: 'id', peerId: '123456', idServer: 'box.example:21116', relayServer: 'relay.example', serverKey: '',
  });
  assert.equal(parseConnectionTarget({ ...target, peerId: 'not an ID' }).error, 'errInvalidPeerId');
  assert.equal(parseConnectionTarget({ ...target, idServer: '' }).error, 'idServerRequired');
  assert.equal(parseConnectionTarget({ ...target, idServer: '[::1]:9x' }).error, 'errInvalidIdServer');
  assert.equal(parseConnectionTarget({ ...target, relayServer: 'a:0' }).error, 'errInvalidRelayServer');
  assert.equal(parseConnectionTarget({ ...target, serverKey: 'invalid' }).error, 'serverPublicKeyInvalid');
  assert.equal(parseConnectionTarget({ ...target, directWssUrl: 'wss://a:0' }).error, 'directWssInvalid');
  assert.equal(parseConnectionTarget({ ...target, password: 'x'.repeat(1025) }).error, 'errDevicePasswordFormat');
  assert.equal(parseConnectionTarget({ ...target, gatewayToken: '  ' }).error, 'errGatewayTokenFormat');
});

test('credentials keep password whitespace and reject malformed strings without truncation', () => {
  for (const password of ['', ' ', ' 密码🔑 ', 'a'.repeat(1024)]) assert.ok(isValidDevicePassword(password));
  for (const value of [null, 1, ['secret'], 'a'.repeat(1025), 'a\0b', 'a\rb', 'a\nb', '\ud800']) {
    assert.equal(isValidDevicePassword(value), false);
    assert.equal(isValidGatewayToken(value), false);
  }
  assert.equal(isValidGatewayToken('  '), false);
  assert.ok(isValidGatewayToken('token'.padEnd(1024, 'x')));
});

test('old server settings accept a path after an explicit port without accepting malformed authorities', () => {
  const target = { mode: 'id', peerId: 'office-01', idServer: 'rd_server:21116/proxy', relayServer: '[::1]：21117/relay' } as const;
  assert.deepEqual(parseConnectionTarget(target), {
    mode: 'id', peerId: 'office-01', idServer: 'rd_server:21116', relayServer: '[::1]:21117', serverKey: '',
  });
  for (const raw of ['box:0/path', 'box:65536/path', 'box:abc/path', 'user@box:21116/path',
    'box:21116/\n', '127.1:21116/path', 'box:21116/' + 'x'.repeat(512)]) {
    assert.equal(parseConnectionTarget({ ...target, idServer: raw }).error, 'errInvalidIdServer', raw);
    assert.equal(parseConnectionTarget({ ...target, relayServer: raw }).error, 'errInvalidRelayServer', raw);
  }
});
