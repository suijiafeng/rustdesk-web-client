import test from 'node:test';
import assert from 'node:assert/strict';
import {
  STAGE_SURFACE_COLOR,
  applyDocumentTheme,
  resolveEffectiveTheme,
  resolveThemePreference,
  setLiveStageSurface,
} from './theme';

test('resolveThemePreference defaults to system and preserves valid light/dark/system values', () => {
  assert.equal(resolveThemePreference(null), 'system');
  assert.equal(resolveThemePreference(''), 'system');
  assert.equal(resolveThemePreference('invalid'), 'system');
  assert.equal(resolveThemePreference('light'), 'light');
  assert.equal(resolveThemePreference('dark'), 'dark');
  assert.equal(resolveThemePreference('system'), 'system');
});

test('resolveEffectiveTheme resolves explicit and system theme preferences accurately', () => {
  assert.equal(resolveEffectiveTheme('light', true), 'light');
  assert.equal(resolveEffectiveTheme('dark', false), 'dark');
  assert.equal(resolveEffectiveTheme('system', true), 'dark');
  assert.equal(resolveEffectiveTheme('system', false), 'light');
});

test('setLiveStageSurface tints chrome to the dark stage surface while live and restores active theme color after', () => {
  const originalDocument = globalThis.document;
  const dataset: Record<string, string | undefined> = {};
  const scheme = { content: 'only light' };
  const meta = { content: '#1466b6', dataset: { light: '#1466b6', dark: '#121519' } };
  globalThis.document = {
    documentElement: { dataset },
    querySelector: (selector: string) => selector === 'meta[name="theme-color"]' ? meta
      : selector === 'meta[name="color-scheme"]' ? scheme : null,
  } as unknown as Document;
  try {
    applyDocumentTheme('light');
    assert.equal(dataset.theme, 'light');
    assert.equal(scheme.content, 'only light');
    assert.equal(meta.content, '#1466b6');

    setLiveStageSurface(true);
    assert.equal(dataset.stageLive, 'true');
    assert.equal(meta.content, STAGE_SURFACE_COLOR);

    applyDocumentTheme('dark');
    assert.equal(dataset.theme, 'dark');
    assert.equal(scheme.content, 'dark');
    assert.equal(meta.content, STAGE_SURFACE_COLOR);

    setLiveStageSurface(false);
    assert.equal(dataset.stageLive, undefined);
    assert.equal(meta.content, '#121519');
  } finally {
    globalThis.document = originalDocument;
  }
});
