/**
 * Device-pixel-ratio used by the WebGL renderer for its backing store and all
 * screen↔world math. Capped at 2 to avoid rendering at 3x on very high-DPI
 * (mobile) displays, which costs ~9x the fragment work of 1x for a marginal
 * visual gain over 2x.
 *
 * Every renderer call site that previously read `window.devicePixelRatio`
 * must go through this so the canvas size, camera math, and text scaling stay
 * on the same coordinate system.
 */
export function renderDpr(): number {
  return Math.min(window.devicePixelRatio || 2, maxDpr);
}

// Performance mode renders at one pixel per CSS pixel: on a 2x laptop screen
// that is a quarter of the pixels to shade. Set when a game starts.
let maxDpr = 2;

export function setLowEndRendering(lowEnd: boolean): void {
  maxDpr = lowEnd ? 1 : 2;
}
