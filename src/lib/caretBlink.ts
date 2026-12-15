export type CaretLocation = 'near' | 'same-row';
export type OnCaretBlink = (location: CaretLocation) => void;

const LOCAL_RADIUS = 28;

interface CaretChange {
  x: number;
  y: number;
  width: number;
  height: number;
  contrast: number;
  time: number;
}

function bounds(width: number, height: number) {
  return { left: width, right: -1, top: height, bottom: -1, changed: 0, contrast: 0 };
}

function includeColumn(area: ReturnType<typeof bounds>, x: number, top: number, bottom: number, count: number, delta: number) {
  area.left = Math.min(area.left, x);
  area.right = x;
  area.top = Math.min(area.top, top);
  area.bottom = Math.max(area.bottom, bottom);
  area.changed += count;
  area.contrast += delta;
}

// In an empty field the caret sits at the start of the line, even when tapped in the middle.
// Check the padding just above and below the text for a border between the caret and the tap.
function crossesBorder(light: Uint8Array, width: number, x: number, top: number, bottom: number) {
  const center = Math.floor(width / 2);
  const middle = Math.floor(light.length / width / 2);
  // A tap just outside the top or bottom of the field can still be close to the caret.
  const nearestY = Math.max(top, Math.min(bottom, middle));
  for (let y = Math.min(nearestY, middle); y < Math.max(nearestY, middle); y++) {
    const left = y * width + center - 4, right = y * width + center + 4;
    if (Math.abs(light[left] - light[left + width]) >= 40 &&
        Math.abs(light[right] - light[right + width]) >= 40) return true;
  }
  if (Math.abs(x - center) < 4 || top < 2 || bottom + 2 >= light.length / width) return false;
  const above = (top - 2) * width, below = (bottom + 2) * width;
  const step = x < center ? 1 : -1;
  for (let col = Math.round(x); col !== center; col += step) {
    if (Math.abs(light[above + col] - light[above + center]) >= 40 &&
        Math.abs(light[below + col] - light[below + center]) >= 40) return true;
  }
  return false;
}

/** Observe one click's video crop. A caret changes twice in place, unlike a static text cursor. */
export class CaretBlink {
  private width = 0;
  private previous = new Uint8Array(0);
  private change?: CaretChange;

  sample({ width, height, data }: ImageData, now: number): CaretLocation | false {
    const first = width !== this.width || width * height !== this.previous.length;
    if (first) {
      this.width = width;
      this.previous = new Uint8Array(width * height);
      this.change = undefined;
    }

    // Keep the original small region independent of animations elsewhere on the line.
    const near = bounds(width, height), row = bounds(width, height);
    for (let x = 0; x < width; x++) {
      let top = height, bottom = -1, count = 0, contrast = 0;
      for (let y = 0; y < height; y++) {
        const i = y * width + x, p = i * 4;
        const light = (data[p] + 2 * data[p + 1] + data[p + 2]) >> 2;
        const delta = light - this.previous[i];
        this.previous[i] = light;
        if (first || Math.abs(delta) < 48) continue;
        top = Math.min(top, y);
        bottom = y;
        count++;
        contrast += delta;
      }
      // Isolated codec noise should not erase a blink. Keep both caps of an I-beam.
      if (count < 2) continue;
      includeColumn(row, x, top, bottom, count, contrast);
      if (Math.abs(x - width / 2) <= LOCAL_RADIUS) includeColumn(near, x, top, bottom, count, contrast);
    }
    const contained = near.left > width / 2 - LOCAL_RADIUS && near.right < width / 2 + LOCAL_RADIUS;
    const area = near.changed >= 4 && contained ? near : row;
    const { left, right, top, bottom, changed } = area;
    // A static desktop may send only the two edges, or many nearly identical frames.
    if (changed < 4) return false;
    const prior = this.change;
    this.change = undefined;
    const w = right - left + 1, h = bottom - top + 1;
    const x = (left + right) / 2, y = (top + bottom) / 2;
    // Reject broad changes, sparse shapes (including I-beam caps) and mixed motion.
    const contrast = area.contrast / changed;
    if (w > 3 || h < 8 || h > 44 || changed < w * h * 0.75 || Math.abs(contrast) < 48 ||
        left === 0 || right === width - 1 || Math.abs(y - height / 2) > 20) return false;

    const location = Math.abs(x - width / 2) <= 14 ? 'near' : 'same-row';
    if (location === 'same-row' && Math.abs(y - height / 2) > h / 2 + 4) return false;
    if (crossesBorder(this.previous, width, x, top, bottom)) return false;

    this.change = { x, y, width: w, height: h, contrast, time: now };
    return !!prior && now - prior.time >= 200 && now - prior.time <= 1200 &&
      prior.x === x && prior.width === w && Math.abs(prior.y - y) <= 1 && Math.abs(prior.height - h) <= 2 &&
      Math.abs(prior.contrast + contrast) <= 32 && location;
  }
}
