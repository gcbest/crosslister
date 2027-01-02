import type {
  CameraSessionConfig,
  CropperSession,
  LightboxItem,
  ModalPayload,
  ToastItem,
} from '../lib/types.ts';

let nextToastId = 0;

class OverlaysState {
  toasts = $state<ToastItem[]>([]);
  modal = $state.raw<ModalPayload | null>(null);

  lightboxOpen = $state(false);
  lightboxItems = $state<LightboxItem[]>([]);
  lightboxIndex = $state(0);

  cropper = $state.raw<CropperSession | null>(null);
  camera = $state.raw<CameraSessionConfig | null>(null);

  showToast(message: string, kind: ToastItem['kind'] = 'info', durationMs = 3600): void {
    const id = ++nextToastId;
    const normalizedKind = kind === 'success' ? 'ok' : kind;
    this.toasts.push({ id, message, kind: normalizedKind });
    setTimeout(() => {
      this.toasts = this.toasts.filter((t) => t.id !== id);
    }, durationMs);
  }

  openModal(payload: ModalPayload): void {
    this.modal = payload;
  }

  closeModal(): void {
    this.modal = null;
  }

  openLightbox(items: LightboxItem[], startIndex = 0): void {
    const valid = items.filter((item) => item && item.url);
    if (valid.length === 0) return;
    const clamped = Math.min(valid.length - 1, Math.max(0, Math.trunc(startIndex)));
    this.lightboxItems = valid.map((item) => ({
      url: String(item.url),
      caption: item.caption ? String(item.caption) : '',
      alt: item.alt ? String(item.alt) : '',
      ...(typeof item.onCrop === 'function' ? { onCrop: item.onCrop } : {}),
    }));
    this.lightboxIndex = clamped;
    this.lightboxOpen = true;
  }

  closeLightbox(): void {
    this.lightboxOpen = false;
    this.lightboxItems = [];
    this.lightboxIndex = 0;
  }

  updateLightboxSlideImage(
    index: number,
    nextUrl: string,
    nextCaption?: string,
    nextOnCrop?: (idx: number) => void,
  ): void {
    if (!this.lightboxOpen || index < 0 || index >= this.lightboxItems.length) return;
    const item = this.lightboxItems[index];
    if (!item) return;
    item.url = nextUrl;
    if (typeof nextCaption === 'string') item.caption = nextCaption;
    if (nextOnCrop) item.onCrop = nextOnCrop;
  }

  openPhotoCropper(session: CropperSession): void {
    this.cropper = session;
  }

  closePhotoCropper(): void {
    this.cropper = null;
  }

  openMultiShotCamera(config: CameraSessionConfig): void {
    this.camera = config;
  }

  closeMultiShotCamera(): void {
    this.camera = null;
  }

  closeAllOverlays(): void {
    this.camera = null;
    this.cropper = null;
    this.closeLightbox();
    this.modal = null;
  }
}

export const overlays = new OverlaysState();
