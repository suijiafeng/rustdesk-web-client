// A desktop login is not interactive until a real picture paints. Chrome's
// opaque WebP encoder produces an independent VP8 picture in the RIFF chunk.
export function desktopFrame(width = 1280, height = 720, display = 0, paint) {
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#334155';
  ctx.fillRect(0, 0, width, height);
  paint?.(ctx, width, height);
  const webp = atob(canvas.toDataURL('image/webp', 0.6).split(',')[1]);
  // Extended WebP can include VP8X and a colour profile before the pixels.
  const offset = webp.indexOf('VP8 ', 12);
  if (offset < 0) throw new Error('Missing VP8 desktop picture');
  const bytes = Uint8Array.from(webp, ch => ch.charCodeAt(0));
  const size = new DataView(bytes.buffer).getUint32(offset + 4, true);
  const packet = new Uint8Array(32 + size);
  const view = new DataView(packet.buffer);
  packet.set([0x52, 0x44, 0x56, 0x31, 1, 1]);
  view.setUint16(6, display, true);
  view.setUint32(8, width, true);
  view.setUint32(12, height, true);
  view.setBigUint64(24, BigInt(Date.now()), true);
  packet.set(bytes.subarray(offset + 8, offset + 8 + size), 32);
  return packet.buffer;
}
