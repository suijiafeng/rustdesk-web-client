// Run: node --test --test-timeout=60000 tests/webrtc-csp.browser.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('WebRTC verifies desktop and file logins and transfers a fragmented file block under production CSP', async () => {
  const result = await runBrowserFixture('tests/fixtures/webrtcCsp.ts', {
    // Make numeric host ICE candidates available in the isolated Chrome profile even without working multicast DNS.
    chromeArgs: ['--use-fake-device-for-media-stream', '--allow-loopback-in-peer-connection'],
    configure: cdp => cdp('Browser.grantPermissions', { permissions: ['audioCapture'] }),
  });
  assert.equal(result.verified, true);
  assert.equal(result.loggedIn, true);
  assert.equal(result.fileBytes, 128 * 1024);
  assert.deepEqual(result.violations.filter(event => event.blockedURI !== 'wasm-eval'), []);
});
