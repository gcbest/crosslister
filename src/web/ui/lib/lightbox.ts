export const LIGHTBOX_DRAG_SLOP_PX = 8;
export const LIGHTBOX_EDGE_DAMPING = 0.25;
export const LIGHTBOX_ZOOM_MIN = 1;
export const LIGHTBOX_ZOOM_MAX = 4;
export const LIGHTBOX_ZOOM_STEP = 0.5;
export const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
export const LIGHTBOX_DOUBLE_TAP_MS = 300;
export const LIGHTBOX_DOUBLE_TAP_DIST_PX = 28;

export interface LightboxZoomState {
  scale: number;
  x: number;
  y: number;
}

/**
 * Decide which slide a horizontal swipe/drag should land on.
 * dx < 0 (finger/cursor moved left) advances, dx > 0 retreats; clamped to [0, total - 1].
 */
export function resolveLightboxSwipe(
  dx: number,
  elapsedMs: number,
  stageWidth: number,
  currentIndex: number,
  total: number,
): number {
  if (total <= 1 || !Number.isFinite(dx) || dx === 0) return currentIndex;
  const effectiveWidth = stageWidth > 0 ? stageWidth : 320;
  const distanceThreshold = Math.min(60, Math.max(36, effectiveWidth * 0.2));
  const velocity = elapsedMs > 0 ? Math.abs(dx) / elapsedMs : 0;
  const triggered = Math.abs(dx) >= distanceThreshold || (Math.abs(dx) >= 24 && velocity >= 0.35);
  if (!triggered) return currentIndex;
  if (dx < 0) return Math.min(total - 1, currentIndex + 1);
  return Math.max(0, currentIndex - 1);
}

/**
 * Clamp zoom scale and pan offsets so the scaled image stays bounded within the stage.
 */
export function clampLightboxZoomPan(
  scale: number,
  tx: number,
  ty: number,
  imgWidth: number,
  imgHeight: number,
  stageWidth: number,
  stageHeight: number,
): LightboxZoomState {
  const safeScale = Number.isFinite(scale)
    ? Math.min(LIGHTBOX_ZOOM_MAX, Math.max(LIGHTBOX_ZOOM_MIN, scale))
    : 1;
  if (safeScale <= 1.001) {
    return { scale: 1, x: 0, y: 0 };
  }
  const scaledW = (Number.isFinite(imgWidth) ? imgWidth : 0) * safeScale;
  const scaledH = (Number.isFinite(imgHeight) ? imgHeight : 0) * safeScale;
  const viewW = Number.isFinite(stageWidth) ? stageWidth : 0;
  const viewH = Number.isFinite(stageHeight) ? stageHeight : 0;
  const maxX = Math.max(0, (scaledW - viewW) / 2);
  const maxY = Math.max(0, (scaledH - viewH) / 2);
  const x = Number.isFinite(tx) ? Math.min(maxX, Math.max(-maxX, tx)) || 0 : 0;
  const y = Number.isFinite(ty) ? Math.min(maxY, Math.max(-maxY, ty)) || 0 : 0;
  return { scale: safeScale, x, y };
}

export function shouldLoadLightboxSlide(slideIndex: number, currentIndex: number, radius = 1): boolean {
  return Math.abs(slideIndex - currentIndex) <= radius;
}
