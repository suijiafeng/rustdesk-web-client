import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { useWakeLock } from '../../src/hooks/useWakeLock';

function Fixture() {
  useWakeLock(true);
  return null;
}

async function run() {
  let now = 0;
  Object.defineProperty(performance, 'now', { value: () => now });
  let visible = true;
  const show = (value: boolean) => {
    visible = value;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  Object.defineProperty(document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' });
  const requests: { resolve: (lock: ReturnType<typeof grant>) => void; reject: (error: Error) => void }[] = [];
  function grant() {
    return { releases: 0, released: false, async release() { this.released = true; this.releases++; } };
  }
  Object.defineProperty(navigator, 'wakeLock', { value: {
    request() {
      return new Promise<ReturnType<typeof grant>>((resolve, reject) => {
        requests.push({ resolve, reject });
      });
    },
  } });
  const check = (condition: boolean, message: string) => {
    if (!condition) throw new Error(message);
  };
  const root = createRoot(document.createElement('div'));
  flushSync(() => root.render(<Fixture />));
  requests[0].reject(new DOMException('Denied', 'NotAllowedError'));
  await Promise.resolve();
  const move = () => window.dispatchEvent(new Event('pointermove'));
  move();
  check(requests.length === 1, 'Pointer activity immediately retried a denied request');
  now = 5000;
  move();
  check(requests.length === 2, 'New activity should retry after the cooldown');
  requests[1].reject(new DOMException('Denied', 'NotAllowedError'));
  await Promise.resolve();
  show(false);
  show(true);
  check(requests.length === 3, 'Returning to the foreground should retry');
  move();
  check(requests.length === 3, 'Pending requests must be shared');
  show(false);
  show(true);
  check(requests.length === 4, 'An old pending request blocked a new foreground request');
  const current = grant();
  const stale = grant();
  requests[3].resolve(current);
  requests[2].resolve(stale);
  await Promise.resolve();
  check(stale.releases === 1 && !current.released, 'Only the stale grant should be released');
  show(false);
  check(current.releases === 1, 'Hiding the page must release the active lock');
  show(true);
  root.unmount();
  const late = grant();
  requests[4].resolve(late);
  await Promise.resolve();
  move();
  check(late.releases === 1 && requests.length === 5, 'Unmount must release late grants and remove listeners');
}

void run().then(
  () => Object.assign(window, { wakeLockResult: { status: 'passed' } }),
  error => Object.assign(window, { wakeLockResult: { status: 'failed', error: String(error) } }),
);
