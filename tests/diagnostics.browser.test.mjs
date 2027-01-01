// Run: node --test --test-timeout=60000 tests/diagnostics.browser.test.mjs
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { runBrowserFixture } from './browserHarness.mjs';

test('connection trends stay compact, accurate and transparent to remote input', async t => {
  const result = await runBrowserFixture('tests/fixtures/diagnostics.tsx', {
    resultName: 'diagnosticsResult',
    configure: async cdp => {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    },
    inspect: async cdp => {
      const evaluate = async expression => {
        const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        assert.equal(response.exceptionDetails, undefined, JSON.stringify(response.exceptionDetails));
        return response.result.value;
      };
      const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const click = async testId => {
        const point = await evaluate(`(() => { const r = document.querySelector('[data-testid="${testId}"]').getBoundingClientRect(); return { x:r.x+r.width/2, y:r.y+r.height/2 }; })()`);
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
        await settle();
      };
      const enter = async () => {
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: String.fromCharCode(13) });
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        await settle();
      };
      const metricLabel = id => evaluate(`document.querySelector('[data-testid="${id}"]').closest('div').querySelector('dt').textContent`);
      const metricGroups = () => evaluate(`[...document.querySelectorAll('.diag-metrics')].map(group =>
        [...group.querySelectorAll('dt')].map(label => label.textContent))`);
      assert.deepEqual(await metricGroups(), [
        ['目标码率', '视频码率', '请求画质'],
        ['帧率上限', '接收帧率', '渲染帧率'],
        ['解码耗时', '网关往返延迟'],
      ]);
      assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.diag-startup > div'), e =>
        [e.firstElementChild.textContent, e.lastElementChild.textContent])`),
        [['登录完成', '175 ms'], ['首帧绘制', '283 ms'], ['画面就绪', '350 ms']]);
      const title = () => evaluate('document.querySelector(".diag-header .diag-route").textContent');
      const protocol = () => evaluate('document.querySelector(".diag-path")?.textContent');
      assert.equal(await title(), '网关中继 · WebSocket');
      assert.equal(await protocol(), 'TCP → 网关 → IPv4 TCP');
      await evaluate('window.diagnosticsFixture.setVideo("webrtc")');
      assert.equal(await title(), '网关中继 · WebRTC');
      await evaluate('window.diagnosticsFixture.setPath({family:"IPv6",protocol:"UDP"})');
      assert.equal(await protocol(), 'IPv6 UDP → 网关 → IPv4 TCP');
      await evaluate('window.diagnosticsFixture.setRoute("direct")');
      assert.equal(await title(), '网关直连 · WebRTC');
      await evaluate('window.diagnosticsFixture.setRoute("direct", "udp-kcp")');
      assert.equal(await title(), '网关 UDP 直连 · WebRTC');
      assert.equal(await protocol(), 'IPv6 UDP → 网关 → IPv4 UDP/KCP');
      assert.equal(await metricLabel('diag-value-rtt'), '网关往返延迟');
      await evaluate('window.diagnosticsFixture.setVideo("ws")');
      assert.equal(await title(), '网关 UDP 直连 · WebSocket');
      assert.equal(await protocol(), 'TCP → 网关 → IPv4 UDP/KCP');
      await evaluate('window.diagnosticsFixture.setRoute("direct")');
      assert.equal(await title(), '网关直连 · WebSocket');
      assert.equal(await protocol(), 'TCP → 网关 → IPv4 TCP');
      for (const [route, label] of [
        ['webrtc-relay', 'TURN 中继 · WebRTC'],
        ['webrtc', '路径待确认 · WebRTC'],
        ['wss-relay', '浏览器中继 · WSS'],
        [undefined, '连接路径未知'],
      ]) {
        await evaluate(`window.diagnosticsFixture.setRoute(${JSON.stringify(route)})`);
        assert.equal(await title(), label);
      }
      await evaluate('window.diagnosticsFixture.setRoute("webrtc-direct"); window.diagnosticsFixture.step({fps:47,bitrate:2100000,rtt:26})');
      assert.equal(await title(), '浏览器直连 · WebRTC');
      assert.equal(await protocol(), 'IPv6 · UDP · P2P');
      await evaluate('window.diagnosticsFixture.setPath({family:"IPv4",protocol:"TCP",lan:true})');
      assert.equal(await protocol(), '疑似局域网 · IPv4 · TCP · P2P');
      await evaluate('window.diagnosticsFixture.setPath({family:"IPv6",protocol:"UDP"})');
      assert.equal(await metricLabel('diag-value-rtt'), '远端往返延迟');
      assert.equal(await evaluate('document.querySelector("[data-testid=diag-value-rtt]").textContent'), '26 ms');
      await evaluate('window.diagnosticsFixture.setRoute("relay"); window.diagnosticsFixture.setVideo("webrtc")');
      const trend = await evaluate(`(() => {
        const r = document.querySelector('[data-metric="fps"] svg').getBoundingClientRect();
        return { x: r.right - r.width * 3 / 120, y: r.top + r.height / 2, width: r.width };
      })()`);
      const hover = async (x, y = trend.y) => {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await settle();
        return evaluate('document.querySelector(".diag-tooltip")?.textContent');
      };
      assert.match(await hover(trend.x), /渲染帧率.*最新采样.*47 帧\/秒/);
      assert.match(await hover(trend.x - trend.width + 6), /暂无采样/);
      await evaluate('window.diagnosticsFixture.step({fps:36,requestedQualityRatio:112,targetQualityRatio:150,targetBitrate:850000})');
      const targetY = await evaluate('document.querySelector("[data-metric=targetBitrate] svg").getBoundingClientRect().top + 10');
      assert.match(await hover(trend.x, targetY), /目标码率.*最新采样.*850 kb\/s/);
      assert.match(await hover(trend.x - trend.width * 114 / (120 * 23), targetY), /1 秒前.*3\.0 Mb\/s/);
      const qualityY = await evaluate('document.querySelector("[data-metric=quality] svg").getBoundingClientRect().top + 10');
      assert.match(await hover(trend.x + 15, qualityY), /请求画质.*112%.*目标画质 150%/);
      assert.match(await hover(trend.x - trend.width * 114 / (120 * 23), qualityY), /1 秒前.*67%/);
      assert.match(await hover(trend.x - trend.width * 114 / (120 * 23)), /1 秒前.*47 帧\/秒/);
      assert.equal(await evaluate('document.querySelector("[data-testid=diag-value-fps]").textContent'), '36 帧/秒');
      assert.equal(await evaluate(`document.elementFromPoint(${trend.x}, ${trend.y})?.dataset.testid`), 'fixture-desktop');
      const clicks = await evaluate('window.diagnosticsFixture.pointerCount()');
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: trend.x, y: trend.y });
      }
      assert.equal(await evaluate('window.diagnosticsFixture.pointerCount()'), clicks + 2);
      assert.match(await hover(trend.x - 2), /渲染帧率/);
      assert.equal(await hover(600, 100), undefined);
      const rttY = await evaluate('document.querySelector("[data-metric=rtt] svg").getBoundingClientRect().top + 10');
      await evaluate('window.diagnosticsFixture.step({fresh:false})');
      assert.match(await hover(trend.x, rttY), /等待响应/);
      await evaluate('window.diagnosticsFixture.step({rtt:38})');
      assert.match(await hover(trend.x - trend.width * 114 / (120 * 23), rttY), /心跳失败/);
      await evaluate('window.diagnosticsFixture.step({elapsed:200,rtt:17})');
      assert.match(await hover(trend.x, rttY), /最新采样.*17 ms/);
      assert.equal(await hover(600, 100), undefined);
      const sizes = [];
      for (const [width, height, mobile, screenshot] of [
        [1440, 900, false, '/tmp/rd-diagnostics-desktop.png'],
        [390, 844, true, '/tmp/rd-diagnostics-mobile.png'],
        [290, 620, true, '/tmp/rd-diagnostics-narrow.png'],
        [844, 390, true, '/tmp/rd-diagnostics-landscape.png'],
      ]) {
        await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
        await cdp('Emulation.setTouchEmulationEnabled', { enabled: mobile });
        await settle();
        for (const dark of [false, true]) {
          await evaluate(`window.diagnosticsFixture.setTheme(${dark})`);
          await settle();
          const layout = await evaluate(`(() => {
            const overlay = document.querySelector('[data-testid="diagnostic-overlay"]');
            const r = overlay.getBoundingClientRect();
            const value = document.querySelector('[data-testid="diag-value-fps"]').getBoundingClientRect();
            const close = document.querySelector('[data-testid="diag-close"]').getBoundingClientRect();
            const signal = document.querySelector('[data-testid="diag-picture-state"]').getBoundingClientRect();
            return { x:r.x, width:r.width, height:r.height, scroll:document.documentElement.scrollWidth,
              rows:[...overlay.querySelectorAll('.diag-metrics > div')].map(row => {
                const [label, metric] = row.children;
                const labelRect = label.getBoundingClientRect();
                const metricRect = metric.getBoundingClientRect();
                return { y:labelRect.top+labelRect.height/2, metricY:metricRect.top+metricRect.height/2, left:labelRect.left, right:metricRect.right,
                  labelAlign:getComputedStyle(label).textAlign, metricAlign:getComputedStyle(metric).textAlign };
              }),
              textTarget:document.elementFromPoint(value.x+value.width/2,value.y+value.height/2)?.getAttribute('data-testid'),
              buttonTarget:document.elementFromPoint(close.x+close.width/2,close.y+close.height/2)?.closest('button')?.getAttribute('data-testid'),
              signalTarget:document.elementFromPoint(signal.x+signal.width/2,signal.y+signal.height/2)?.closest('[data-testid]')?.getAttribute('data-testid'),
              blur:getComputedStyle(overlay).backdropFilter, background:getComputedStyle(overlay).backgroundImage,
              unexpectedSections:overlay.querySelectorAll('details, [data-testid="diag-collapse"], [data-testid="diag-pacing"]').length };
          })()`);
          assert.equal(layout.width, Math.min(300, width - 16));
          assert.ok(layout.x + layout.width < width, JSON.stringify(layout));
          assert.ok(layout.scroll <= width, JSON.stringify(layout));
          assert.equal(layout.rows.length, 8);
          assert.equal(new Set(layout.rows.map(row => row.y)).size, 8);
          for (const row of layout.rows) {
            assert.equal(row.y, row.metricY);
            assert.equal(row.left, layout.rows[0].left);
            assert.equal(row.right, layout.rows[0].right);
            assert.equal(row.labelAlign, 'left');
            assert.equal(row.metricAlign, 'right');
          }
          assert.equal(layout.textTarget, 'fixture-desktop', 'Text must pass pointer input to the desktop');
          assert.equal(layout.buttonTarget, 'diag-close');
          assert.equal(layout.signalTarget, 'diag-picture-state', 'The signal icon must accept hover for its status tooltip');
          assert.equal(layout.unexpectedSections, 0);
          assert.equal(layout.blur, 'none', 'The desktop remains sharp beneath the text bar');
          assert.match(layout.background, /rgba\(/, 'The background remains translucent');
          if (!dark) sizes.push(`${width}×${height}: ${layout.height}px`);
          const image = await cdp('Page.captureScreenshot', { format: 'png' });
          await writeFile(dark ? screenshot.replace('.png', '-dark.png') : screenshot, Buffer.from(image.data, 'base64'));
        }
      }
      t.diagnostic(sizes.join('; '));
      await cdp('Emulation.setDeviceMetricsOverride', { width: 568, height: 320, deviceScaleFactor: 1, mobile: true });
      await cdp('Emulation.setSafeAreaInsetsOverride', { insets: { left: 44, right: 32, bottom: 21 } });
      await evaluate('window.diagnosticsFixture.setLocale("en"); window.diagnosticsFixture.setVideo("ws")');
      await settle();
      assert.equal(await title(), 'Gateway relay · WebSocket');
      // Exercise wide labels even on hosts whose default UI font is narrow.
      for (const font of ['', 'monospace']) {
        const bounds = await evaluate(`(() => {
          const overlay = document.querySelector('.diag-overlay');
          overlay.style.fontFamily = ${JSON.stringify(font)};
          const { left, right, bottom } = overlay.getBoundingClientRect();
          return { left, right, bottom, width: innerWidth, height: innerHeight };
        })()`);
        assert.ok(bounds.left >= 44 && bounds.right <= bounds.width - 32 && bounds.bottom <= bounds.height - 21,
          `Gateway details must fit within the landscape safe area (${font || 'default'}): ${JSON.stringify(bounds)}`);
      }
      await evaluate('document.querySelector(".diag-overlay").style.removeProperty("font-family")');
      await cdp('Emulation.setSafeAreaInsetsOverride', { insets: {} });
      await evaluate('window.diagnosticsFixture.setLocale("zh")');
      const activeColor = await evaluate('getComputedStyle(document.querySelector("[data-testid=diag-picture-state]")).color');
      await evaluate('window.diagnosticsFixture.step({fps:0,bitrate:0,idle:true,inFlightFrames:5,oldestFrameAgeMs:450})');
      const status = await evaluate(`(() => { const e=document.querySelector('[data-testid="diag-picture-state"]'); return {
        state:e.dataset.state,label:e.getAttribute('aria-label'),title:e.title,text:e.textContent,
        animation:getComputedStyle(e).animationName,color:getComputedStyle(e).color }; })()`);
      assert.equal(status.state, 'recovering');
      assert.equal(status.label, '画面恢复中');
      assert.equal(status.title, status.label);
      assert.equal(status.text, '');
      assert.notEqual(status.color, activeColor);
      assert.equal(status.animation, 'diag-recovering');
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      assert.equal(await evaluate('getComputedStyle(document.querySelector("[data-testid=diag-picture-state]")).animationName'), 'none');
      await cdp('Emulation.setEmulatedMedia', { features: [] });
      const beforeSignal = await evaluate('({pointer:window.diagnosticsFixture.pointerCount(),keys:window.diagnosticsFixture.keyCount()})');
      await click('diag-picture-state');
      await evaluate('document.querySelector("[data-testid=diag-picture-state]").focus()');
      await enter();
      assert.deepEqual(await evaluate('({pointer:window.diagnosticsFixture.pointerCount(),keys:window.diagnosticsFixture.keyCount()})'), beforeSignal,
        'Inspecting the accessible signal icon must not send pointer or keyboard input to the remote desktop');

      const pointersBeforeText = await evaluate('window.diagnosticsFixture.pointerCount()');
      await click('diag-value-fps');
      assert.equal(await evaluate('window.diagnosticsFixture.pointerCount()'), pointersBeforeText + 2);
      await evaluate('document.querySelector("[data-testid=fixture-desktop]").focus()');
      const keysBeforeCanvas = await evaluate('window.diagnosticsFixture.keyCount()');
      await enter();
      assert.equal(await evaluate('window.diagnosticsFixture.keyCount()'), keysBeforeCanvas + 2,
        'The real remote keyboard hook still forwards keys focused on the desktop');

      const beforeClose = await evaluate('({pointer:window.diagnosticsFixture.pointerCount(),keys:window.diagnosticsFixture.keyCount()})');
      await click('diag-close');
      assert.equal(await evaluate('Boolean(document.querySelector("[data-testid=diagnostic-overlay]"))'), false);
      await evaluate('window.diagnosticsFixture.resetView()');
      assert.equal(await evaluate('document.querySelector("[data-testid=diag-value-rtt]").textContent'), '—');
      await evaluate('document.querySelector("[data-testid=diag-close]").focus()');
      await enter();
      assert.equal(await evaluate('Boolean(document.querySelector("[data-testid=diagnostic-overlay]"))'), false);
      assert.deepEqual(await evaluate('({pointer:window.diagnosticsFixture.pointerCount(),keys:window.diagnosticsFixture.keyCount()})'), beforeClose,
        'Mouse and keyboard close actions must not reach the remote desktop');
      assert.equal(await evaluate('window.diagnosticsFixture.timerCount()'), 0, 'No extra sampling interval may remain after closing');
      assert.deepEqual(await evaluate('window.diagnosticsResult.violations'), []);
    },
  });
  assert.deepEqual(result.violations, []);
  t.diagnostic(result.checks.join('; '));
});
