import { CaretBlink, type CaretLocation, type OnCaretBlink } from './caretBlink';
import type { Point } from './mapping';

export const CARET_WATCH_MS = 2_000;
const WIDTH = 512, HEIGHT = 72;

function createSampler({ x, y }: Point) {
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(WIDTH, HEIGHT)
    : Object.assign(document.createElement('canvas'), { width: WIDTH, height: HEIGHT });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Caret sampling unavailable');
  const detector = new CaretBlink();
  const left = Math.round(x) - WIDTH / 2, top = Math.round(y) - HEIGHT / 2;
  return (frame: CanvasImageSource, now: number) => {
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
    onBlink: OnCaretBlink;
    deadline: number;
    timeout: ReturnType<typeof setTimeout>;
    nextSample: number;
    sample?: ReturnType<typeof createSampler>;
  };

  start(point: Point, onBlink: OnCaretBlink, deadline = performance.now() + CARET_WATCH_MS) {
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

  blink(id: number, location: CaretLocation) {
    const watch = this.active;
    if (watch && this.cancel(id) && performance.now() < watch.deadline) watch.onBlink(location);
  }

  // The first remote update may already contain a visible caret. Use the
  // displayed pixels as its baseline without throttling that first update.
  prime(canvas: HTMLCanvasElement | OffscreenCanvas, redraw?: () => boolean) {
    const watch = this.active;
    if (!watch || !canvas.width || !canvas.height) return;
    try {
      // WebGL's drawing buffer isn't preserved after presentation.
      if (redraw && !redraw()) return;
      const sample = createSampler(watch.point);
      sample(canvas, performance.now());
      watch.sample = sample;
    } catch {
      // A canvas may not support readback. Still try the decoded frames.
    }
  }

  sample(frame: VideoFrame, now: number) {
    const watch = this.active;
    if (!watch || now < watch.nextSample) return;
    if (now >= watch.deadline) return this.cancel();
    watch.nextSample = now + 100;
    try {
      watch.sample ??= createSampler(watch.point);
      const location = watch.sample(frame, now);
      if (location) this.blink(watch.id, location);
    } catch {
      // An unsupported canvas/readback must not interrupt video playback.
      this.cancel(watch.id);
    }
  }
}
