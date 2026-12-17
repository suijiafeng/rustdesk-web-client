import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseBrowserTest } from './browserMenu.mjs';

const select = (...args) => chooseBrowserTest(['file-transfer', 'direct-wss', 'session-toolbar'], args);

test('named browser selections skip the menu and default to a visible window', async () => {
  assert.deepEqual(await select('file-transfer', 'screen-lock', '--delay', '500'), {
    suite: 'file-transfer', match: '^screen lock', headed: true, delayMs: 500,
  });
  assert.deepEqual(await select('file-transfer'), {
    suite: 'file-transfer', match: undefined, headed: true, delayMs: 300,
  });
  assert.equal((await select('all', '--delay', '0')).delayMs, 0);
});

test('headless mode runs every suite by default and also accepts a single case', async () => {
  assert.deepEqual(await select('--headless'), {
    suite: undefined, match: undefined, headed: false, delayMs: 0,
  });
  assert.deepEqual(await select('direct-wss', 'fallback', '--headless'), {
    suite: 'direct-wss', match: '^a desktop reuses', headed: false, delayMs: 0,
  });
});

test('invalid selections and conflicting modes fail before launching Chrome', async () => {
  for (const args of [
    ['1', '5'], ['file-transfer', 'typo'], ['session-toolbar', 'screen-lock'],
    ['all', 'screen-lock'], ['file-transfer', 'screen-lock', '500'],
    ['--delay', '0.5'], ['--delay', ''], ['--headless', '--delay', '500'],
  ]) {
    await assert.rejects(select(...args), args.join(' '));
  }
});
