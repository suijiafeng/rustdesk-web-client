import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveBuildVersion } from '../../build/version';

const base = '0.1.0-alpha';
const render = 'a'.repeat(40);
const actions = 'b'.repeat(40);
const checkout = 'c'.repeat(40);

test('uses the source commit supplied by Docker, Render or Actions without needing git', () => {
  const unavailable = () => { throw new Error('git should not be consulted'); };
  assert.equal(resolveBuildVersion(base, {
    RUSTDESK_BUILD_SHA: 'D'.repeat(40), RENDER_GIT_COMMIT: render, GITHUB_SHA: actions,
  }, unavailable), base + '+gdddddddddddd');
  assert.equal(resolveBuildVersion(base, { RENDER_GIT_COMMIT: render, GITHUB_SHA: actions }, unavailable),
    base + '+gaaaaaaaaaaaa');
  assert.equal(resolveBuildVersion(base, { GITHUB_SHA: actions }, unavailable), base + '+gbbbbbbbbbbbb');
});

test('falls back deterministically to the checkout SHA or the base version', () => {
  assert.equal(resolveBuildVersion(base, { RUSTDESK_BUILD_SHA: 'not-a-sha' }, () => checkout + '\n'),
    base + '+gcccccccccccc');
  assert.equal(resolveBuildVersion(base, {}, () => undefined), base);
  assert.equal(resolveBuildVersion(base + '+source', {}, () => render), base + '+source.gaaaaaaaaaaaa');
});
