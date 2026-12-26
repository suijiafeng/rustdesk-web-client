import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runBrowserFixture } from './browserHarness.mjs';

function preferencesPage(cdp) {
  const evaluate = async expression => {
    const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
    return response.result.value;
  };
  const waitFor = async expression => {
    for (let i = 0; i < 150; i++) {
      if (await evaluate(expression)) return;
      await delay(20);
    }
    assert.fail(`Timed out: ${expression}`);
  };
  return { evaluate, waitFor };
}

test('windows preserve unrelated changes and cannot grant a live session more access', async () => {
  await runBrowserFixture('tests/fixtures/preferencesRestore.tsx', {
    resultName: 'preferencesResult',
    inspect: async cdp => {
      const { evaluate, waitFor } = preferencesPage(cdp);
      await evaluate(`preferencesFixture.updateDisplay({ clipboardSyncEnabled: true });
        const frame = document.createElement('iframe');
        frame.src = '/other';
        document.body.append(frame);`);
      await waitFor("frames[0].preferencesResult?.status === 'passed'");
      const here = 'preferencesFixture.snapshot()';
      const there = 'frames[0].preferencesFixture.snapshot()';
      await waitFor(`${there}.display.clipboardSyncEnabled`);
      // Complete both writes in one browser task, before either storage event can be delivered.
      await evaluate(`preferencesFixture.updateDisplay({ clipboardSyncEnabled: false, viewOnly: true });
        preferencesFixture.setDirectIpEnabled(true);
        frames[0].preferencesFixture.updateDisplay({ keepScreenAwake: false });
        frames[0].preferencesFixture.setWebRtcMode('turn');`);
      const saved = "JSON.parse(localStorage.getItem('rd_web_display_prefs'))";
      assert.deepEqual(await evaluate(`[${saved}.clipboardSyncEnabled, ${saved}.disableClipboard, ${saved}.viewOnly]`),
        [false, true, true]);
      for (const page of [here, there]) {
        await waitFor(`${page}.directIpEnabled && ${page}.webRtcMode === 'turn' && ${page}.display.viewOnly &&
          !${page}.display.clipboardSyncEnabled && !${page}.display.keepScreenAwake`);
      }

      await evaluate("preferencesFixture.setPhase('live')");
      await waitFor(`${here}.phase === 'live'`);
      await evaluate(`frames[0].preferencesFixture.updateDisplay({ clipboardSyncEnabled: true, viewOnly: false });
        frames[0].preferencesFixture.setWebRtcMode('auto');`);
      await waitFor(`${here}.webRtcMode === 'auto'`);
      assert.equal(await evaluate(`${here}.display.viewOnly && !${here}.display.clipboardSyncEnabled`), true);
      await evaluate('preferencesFixture.updateDisplay({ keepScreenAwake: true })');
      assert.equal(await evaluate(`!${saved}.viewOnly && ${saved}.clipboardSyncEnabled`), true);
      await evaluate("preferencesFixture.setPhase('idle')");
      await waitFor(`!${here}.display.viewOnly && ${here}.display.clipboardSyncEnabled`);

      await evaluate("preferencesFixture.setPhase('live')");
      await waitFor(`${here}.phase === 'live'`);
      await evaluate('frames[0].preferencesFixture.updateDisplay({ clipboardSyncEnabled: false, viewOnly: true })');
      await waitFor(`${here}.display.viewOnly && !${here}.display.clipboardSyncEnabled`);

      await evaluate(`preferencesFixture.setPhase('idle');
        frames[0].preferencesFixture.setVaultAutoLockMinutes(5);
        preferencesFixture.resetDefaults();`);
      await waitFor(`!${there}.directIpEnabled`);
      assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_prefs')).vaultAutoLockMinutes"), 5);

      // A failed read must not replace stored choices with defaults, or disable local controls.
      await evaluate(`(() => {
        const read = Storage.prototype.getItem;
        Storage.prototype.getItem = () => { throw new Error('storage unavailable'); };
        try {
          preferencesFixture.updateDisplay({ keepScreenAwake: false });
          preferencesFixture.setWebRtcMode('off');
        } finally { Storage.prototype.getItem = read; }
      })()`);
      await waitFor(`!${here}.display.keepScreenAwake && ${here}.webRtcMode === 'off'`);
      assert.equal(await evaluate(`${saved}.keepScreenAwake && ${saved}.viewOnly`), true);
      assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_prefs')).webRtcMode"), 'auto');
    },
  });
});

test('mobile preferences retain saved choices and touch mode survives real page reloads', async () => {
  const device = (cdp, mobile) => Promise.all([
    cdp('Emulation.setDeviceMetricsOverride', { width: mobile ? 390 : 1200, height: 800, deviceScaleFactor: 1, mobile }),
    cdp('Emulation.setTouchEmulationEnabled', { enabled: mobile }),
  ]);
  await runBrowserFixture('tests/fixtures/preferencesRestore.tsx', {
    resultName: 'preferencesResult', configure: cdp => device(cdp, false),
    inspect: async cdp => {
      const { evaluate, waitFor } = preferencesPage(cdp);
      const reload = async () => {
        await evaluate('window.preferencesResult.status = "running"');
        await cdp('Page.reload');
        await waitFor('window.preferencesResult?.status === "passed"');
      };
      const snapshot = () => evaluate('window.preferencesFixture.snapshot()');
      const toggleTouch = async expected => {
        assert.equal(await evaluate('document.querySelector("[data-testid=settings-toggle-touch-mode]")'), null);
        await evaluate(`window.preferencesFixture.setTouchMode(${expected})`);
        await waitFor(`JSON.parse(localStorage.getItem('rd_web_prefs')).touchMode === ${expected}`);
      };
      const clipboard = "document.querySelector('[data-testid=settings-opt-sync-clipboard]')";
      assert.equal(await evaluate(clipboard + '.checked'), false, 'Clipboard synchronization requires opt-in');
      for (const legacy of [true, false]) {
        await evaluate(`localStorage.setItem('rd_web_display_prefs', JSON.stringify({disableClipboard: ${legacy}}))`);
        await reload();
        assert.equal(await evaluate(clipboard + '.checked'), false, 'Neither legacy allow nor deny grants consent to synchronize');
      }
      await evaluate(clipboard + '.click()');
      await waitFor("JSON.parse(localStorage.getItem('rd_web_display_prefs')).clipboardSyncEnabled === true");
      assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_display_prefs')).disableClipboard"), false);
      await reload();
      assert.equal(await evaluate(clipboard + '.checked'), true, 'Explicit consent stays enabled after reload');
      await evaluate(clipboard + '.click()');
      await waitFor("JSON.parse(localStorage.getItem('rd_web_display_prefs')).clipboardSyncEnabled === false");
      assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_display_prefs')).disableClipboard"), true);
      await reload();
      assert.equal(await evaluate(clipboard + '.checked'), false, 'Disabling sync persists and is compatible with older clients');
      assert.equal((await snapshot()).touchMode, false);
      assert.equal((await snapshot()).display.autoKeyboard, false);
      assert.equal((await snapshot()).homeStyle, 'classic');
      const wallpaper = 'document.querySelector("input[name=desktop-wallpaper]:checked")';
      assert.equal(await evaluate(wallpaper), null);
      await evaluate(`(() => {
        const fixture = window.preferencesFixture;
        fixture.setConnectionField('peerId', 'office search');
        fixture.setConnectionField('host', 'unfinished:');
        fixture.setConnectionField('port', '99999');
      })()`);
      assert.equal(await evaluate('preferencesFixture.profileUpdates.length'), 0);
      assert.equal(await evaluate('preferencesFixture.profile().peerId'), '');
      assert.equal(await evaluate('preferencesFixture.profile().host'), '');
      const target = { mode: 'id', peerId: '123456789', idServer: 'id.example', relayServer: 'relay.example',
        serverKey: 'test-key', forceRelay: true };
      const updates = await evaluate(`(() => {
        const fixture = window.preferencesFixture;
        fixture.applyAuthenticatedDevice(${JSON.stringify(target)});
        fixture.applyAuthenticatedDevice(${JSON.stringify(target)});
        return fixture.profileUpdates;
      })()`);
      assert.equal(updates.length, 1, 'A login persists one complete target and skips unchanged reconnects');
      assert.equal(updates[0].host, '', 'Signing in by ID must not persist the other mode’s draft');
      for (const [key, value] of Object.entries(target)) assert.equal(updates[0][key], value, key);
      const selectStyle = async label => {
        assert.equal(await evaluate("document.querySelector('[data-testid=settings-home-style]').closest('details')"), null);
        await evaluate("document.querySelector('[data-testid=settings-home-style]').click()");
        const option = `Array.from(document.querySelectorAll('[role=option]')).find(item => item.textContent === '${label}')`;
        await waitFor(`Boolean(${option})`);
        await evaluate(option + '.click()');
        await waitFor(`!document.querySelector('[role=listbox]')`);
      };
      await selectStyle('MAC');
      assert.equal(await evaluate(wallpaper + '.value'), 'lake', 'MAC and Windows have the same default');
      for (const [style, label, initial, chosen] of [
        ['windows', 'Windows', 'lake', 'wave'],
        ['macos', 'MAC', 'wave', 'mica'],
      ]) {
        await selectStyle(label);
        assert.equal(await evaluate('document.querySelectorAll("input[name=desktop-wallpaper]").length'), 5);
        assert.equal(await evaluate(wallpaper + '.value'), initial);
        const picker = "document.querySelector('[data-testid=settings-desktop-wallpaper]').closest('details')";
        if (!await evaluate(picker + '.open')) await evaluate(picker + ".querySelector('summary').click()");
        await waitFor(picker + '.open');
        await evaluate(`document.querySelector('input[name=desktop-wallpaper][value=${chosen}]').click()`);
        await reload();
        assert.equal((await snapshot()).homeStyle, style);
        assert.equal(await evaluate(wallpaper + '.value'), chosen);
      }
      await selectStyle('Windows');
      assert.equal(await evaluate(wallpaper + '.value'), 'mica', 'Windows uses the wallpaper selected on MAC');
      await reload();
      await selectStyle('Classic (default)');
      assert.equal(await evaluate('document.querySelector("input[name=desktop-wallpaper]")'), null);
      await reload();
      await selectStyle('MAC');
      assert.equal(await evaluate(wallpaper + '.value'), 'mica', 'Classic hides the wallpaper without clearing it');
      for (const [style, old, expected] of [
        ['macos', { windowsWallpaper: 'wave', macosWallpaper: 'dusk' }, 'dusk'],
        ['windows', { windowsWallpaper: 'bloom', macosWallpaper: 'mica' }, 'bloom'],
        ['classic', { windowsWallpaper: 'invalid', macosWallpaper: 'wave' }, 'wave'],
        ['macos', { desktopWallpaper: 'lake', macosWallpaper: 'mica' }, 'lake'],
      ]) {
        await evaluate(`localStorage.setItem('rd_web_home_style', '${style}');
          localStorage.setItem('rd_web_prefs', JSON.stringify(${JSON.stringify({ ...old, webRtcMode: 'turn' })}))`);
        await reload();
        assert.deepEqual(await evaluate("JSON.parse(localStorage.getItem('rd_web_prefs'))"),
          { desktopWallpaper: expected, webRtcMode: 'turn' });
        await selectStyle(style === 'macos' ? 'Windows' : 'MAC');
        await reload();
        assert.equal(await evaluate(wallpaper + '.value'), expected, 'A style change keeps the migrated selection');
      }
      await selectStyle('Classic (default)');
      assert.equal(await evaluate('document.querySelector("[data-testid=settings-toggle-touch-mode]")'), null);
      await evaluate(`localStorage.setItem('rd_web_prefs', JSON.stringify({
        ...JSON.parse(localStorage.getItem('rd_web_prefs')), touchMode: true,
      }))`);
      await reload();
      assert.equal((await snapshot()).touchMode, true, 'Explicit desktop touch input must persist');

      const choices = { autoKeyboard: false, showRemoteCursor: false, enlargeCursor: true, followRemoteCursor: true, trueColor: true, codec: 'vp9', modifierMapping: 'swap' };
      await evaluate(`window.preferencesFixture.updateDisplay(${JSON.stringify(choices)})`);
      await waitFor("JSON.parse(localStorage.getItem('rd_web_display_prefs')).enlargeCursor === true");
      await device(cdp, true);
      await reload();
      for (const [key, value] of Object.entries(choices)) assert.equal((await snapshot()).display[key], value, key);
      await toggleTouch(false);
      await reload();
      assert.equal((await snapshot()).touchMode, false, 'Explicit mobile mouse input must persist');
      assert.equal(await evaluate('document.querySelector("[data-testid=settings-scroll]")'), null);

      await evaluate(`localStorage.setItem('rd_web_prefs', JSON.stringify({ webRtcOptIn:true }));
        localStorage.setItem('rd_web_display_prefs', JSON.stringify({ qualityPreset:'best', scrollStyle:'scrollbar' }));`);
      await reload();
      const legacy = await snapshot();
      assert.equal(legacy.touchMode, true, 'Old records lacking touchMode must use the device default');
      assert.equal(legacy.display.autoKeyboard, true, 'Missing display fields must use mobile defaults');
      assert.equal(legacy.display.targetFps, 60, 'Existing quality migration must still apply');
      await evaluate('window.preferencesFixture.updateDisplay({ autoKeyboard:false })');
      await waitFor("JSON.parse(localStorage.getItem('rd_web_display_prefs')).autoKeyboard === false");
      assert.equal(await evaluate("JSON.parse(localStorage.getItem('rd_web_display_prefs')).scrollStyle"), 'scrollbar');
      await reload();
      assert.equal((await snapshot()).display.autoKeyboard, false, 'Explicit false must survive on mobile');

      await evaluate(`localStorage.setItem('rd_web_display_prefs', '{');
        localStorage.setItem('rd_web_prefs', JSON.stringify({touchMode:'false'}));`);
      await reload();
      assert.equal((await snapshot()).display.autoKeyboard, true);
      assert.equal((await snapshot()).touchMode, true, 'Invalid preference types must not masquerade as explicit choices');
      assert.deepEqual(await evaluate('window.preferencesResult.violations'), []);
    },
  });
});
