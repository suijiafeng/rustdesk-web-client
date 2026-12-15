interface CaretChange {
  x: number;
  y: number;
  width: number;
  height: number;
  contrast: number;
  time: number;
}

/** Observe one click's video crop. A caret changes twice in place, unlike a static text cursor. */
export class CaretBlink {
  private width = 0;
  private previous = new Uint8Array(0);
  private change?: CaretChange;

  sample({ width, height, data }: ImageData, now: number): boolean {
    const first = width !== this.width || width * height !== this.previous.length;
    if (first) {
      this.width = width;
      this.previous = new Uint8Array(width * height);
      this.change = undefined;
    }

    let left = width, right = -1, top = height, bottom = -1;
    let changed = 0, contrast = 0;
    for (let i = 0; i < this.previous.length; i++) {
      const p = i * 4;
      const light = (data[p] + 2 * data[p + 1] + data[p + 2]) >> 2;
      const delta = light - this.previous[i];
      this.previous[i] = light;
      if (first || Math.abs(delta) < 48) continue;
      const x = i % width, y = Math.floor(i / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = y;
      changed++;
      contrast += delta;
    }
    // A static desktop may send only the two edges, or many nearly identical frames.
    if (changed < 4) return false;
    const prior = this.change;
    this.change = undefined;
    const w = right - left + 1, h = bottom - top + 1;
    const x = (left + right) / 2, y = (top + bottom) / 2;
    // Reject broad changes, sparse shapes (including I-beam caps) and mixed motion.
    contrast /= changed;
    if (w > 3 || h < 8 || h > 44 || changed < w * h * 0.75 || Math.abs(contrast) < 48 ||
        Math.abs(x - width / 2) > 14 || Math.abs(y - height / 2) > 20) return false;

    this.change = { x, y, width: w, height: h, contrast, time: now };
    return !!prior && now - prior.time >= 200 && now - prior.time <= 1200 &&
      prior.x === x && prior.width === w && Math.abs(prior.y - y) <= 1 && Math.abs(prior.height - h) <= 2 &&
      Math.abs(prior.contrast + contrast) <= 32;
  }
}
