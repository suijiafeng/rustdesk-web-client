import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runBrowserFixture } from './browserHarness.mjs';

test('each reconnect round is claimed once by timer or online and can be cancelled immediately', async () => {
  await runBrowserFixture('tests/fixtures/autoReconnect.tsx', {
    resultName: 'reconnectResult',
    configure: cdp => cdp('Emulation.setFocusEmulationEnabled', { enabled: true }),
    inspect: async cdp => {
      const evaluate = async expression => {
        const response = await cdp('Runtime.evaluate', { expression, returnByValue: true });
        assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
        return response.result.value;
      };
      const until = async expression => {
        for (let i = 0; i < 70; i++) {
          if (await evaluate(expression)) return;
          await delay(100);
        }
        assert.fail('Timed out: ' + expression);
      };
      const state = 'window.reconnectResult';
      const fixture = 'window.reconnectFixture';
      const requestedPeers = () => evaluate(`${state}.requests`);

      await evaluate(`${fixture}.raceNextRetry(); ${fixture}.schedule(true)`);
      await until(`${state}.secondsLeft === 2`);
      await until(`${state}.secondsLeft === null && ${state}.requests.length > 0`);
      assert.deepEqual(await requestedPeers(), ['123456789'], 'online must not re-enter a retry already claimed by the timer');

      await evaluate(`${fixture}.schedule(false)`);
      await until(`${state}.secondsLeft === 4`);
      await evaluate(`${fixture}.online()`);
      await until(`${state}.secondsLeft === null && ${state}.requests.length === 2`);
      assert.deepEqual(await requestedPeers(), ['123456789', '123456789'], 'a later round still gets one retry');

      await evaluate(`${fixture}.schedule(false)`);
      await until(`${state}.secondsLeft === 8`);
      await evaluate(`${fixture}.cancelAndComeOnline()`);
      await until(`${state}.secondsLeft === null`);
      assert.deepEqual(await requestedPeers(), ['123456789', '123456789'], 'cancel must close the race before the listener is removed');
    },
  });
});
