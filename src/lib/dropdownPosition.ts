interface Rect { left: number; top: number; right: number; bottom: number }

export function dropdownPosition(anchor: Rect, bounds: Rect, width: number, height: number, align: 'start' | 'end' = 'end') {
  const gap = 6;
  const below = Math.max(0, bounds.bottom - anchor.bottom - gap);
  const above = Math.max(0, anchor.top - bounds.top - gap);
  const side = height <= below || below >= above ? 'bottom' : 'top';
  const maxHeight = Math.min(height, side === 'bottom' ? below : above, Math.max(0, bounds.bottom - bounds.top));
  const fittedWidth = Math.min(width, Math.max(0, bounds.right - bounds.left));
  const preferredLeft = align === 'start' ? anchor.left : anchor.right - fittedWidth;
  return {
    side,
    left: Math.max(bounds.left, Math.min(preferredLeft, bounds.right - fittedWidth)),
    top: Math.max(bounds.top, Math.min(side === 'bottom' ? anchor.bottom + gap : anchor.top - gap - maxHeight, bounds.bottom - maxHeight)),
    width: fittedWidth,
    maxHeight,
  };
}
