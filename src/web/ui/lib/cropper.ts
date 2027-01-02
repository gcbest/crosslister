export interface CropAspectPreset {
  label: string;
  ratio: number | null;
}

export const CROP_ASPECT_PRESETS: readonly CropAspectPreset[] = [
  { label: 'Free', ratio: null },
  { label: '1:1', ratio: 1 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '3:4', ratio: 3 / 4 },
  { label: '4:5', ratio: 4 / 5 },
  { label: '16:9', ratio: 16 / 9 },
];

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

export function fitAspectBox(
  normW: number,
  normH: number,
  aspectRatio: number,
  naturalWidth: number,
  naturalHeight: number,
): { w: number; h: number } {
  const natRatio = naturalWidth / naturalHeight;
  const targetNormRatio = aspectRatio / natRatio;
  let w = normW;
  let h = w / targetNormRatio;
  if (h > normH) {
    h = normH;
    w = h * targetNormRatio;
  }
  if (w > 1) {
    w = 1;
    h = w / targetNormRatio;
  }
  if (h > 1) {
    h = 1;
    w = h * targetNormRatio;
  }
  return { w: clamp01(w), h: clamp01(h) };
}
