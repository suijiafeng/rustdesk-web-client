import { CaretBlink } from './caretBlink';
import type { Point } from './mapping';

export const CARET_WATCH_MS = 2_000;
const WIDTH = 56, HEIGHT = 72;

function createSampler({ x, y }: Point) {
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(WIDTH, HEIGHT)
    : Object.assign(document.createElement('canvas'), { width: WIDTH, height: HEIGHT });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Caret sampling unavailable');
  const detector = new CaretBlink();
  const left = Math.round(x) - WIDTH / 2, top = Math.round(y) - HEIGHT / 2;
  return (frame: VideoFrame, now: number) => {
    // Source clipping at a display edge keeps the click in the center of the crop.
    ctx.drawImage(frame, left, top, WIDTH, HEIGHT, 0, 0, WIDTH, HEIGHT);
    return detector.sample(ctx.getImageData(0, 0, WIDTH, HEIGHT), now);
  };
}

/** One short-lived click. The page and worker both reject stale or delayed detections. */
export class CaretWatch {
  private sequence = 0;
  private active?: {
    id: number;
    point: Point;
    onBlink: () => void;
    deadline: number;
    timeout: ReturnType<typeof setTimeout>;
    nextSample: number;
    sample?: ReturnType<typeof createSampler>;
  };

  start(point: Point, onBlink: () => void, deadline = performance.now() + CARET_WATCH_MS) {
    this.cancel();
    const id = ++this.sequence;
    const now = performance.now();
    if (now < deadline) {
      this.active = {
        id, point, onBlink, deadline, nextSample: now,
        timeout: setTimeout(() => this.cancel(id), deadline - now),
      };
    }
    return id;
  }

  cancel(id = this.sequence) {
    if (this.active?.id !== id) return false;
    clearTimeout(this.active.timeout);
    this.active = undefined;
    return true;
  }

  blink(id: number) {
    const watch = this.active;
    if (watch && this.cancel(id) && performance.now() < watch.deadline) watch.onBlink();
  }

  sample(frame: VideoFrame, now: number) {
    const watch = this.active;
    if (!watch || now < watch.nextSample) return;
    if (now >= watch.deadline) return this.cancel();
    watch.nextSample = now + 100;
    try {
      watch.sample ??= createSampler(watch.point);
      if (watch.sample(frame, now)) this.blink(watch.id);
    } catch {
      // An unsupported canvas/readback must not interrupt video playback.
      this.cancel(watch.id);
    }
  }
}
