export interface CameraCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  width: number;
  height: number;
}

export function computeCameraCrop(videoWidth: number, videoHeight: number, aspect: string): CameraCropRect {
  if (aspect === 'square') {
    const side = Math.min(videoWidth, videoHeight);
    return {
      sx: Math.floor((videoWidth - side) / 2),
      sy: Math.floor((videoHeight - side) / 2),
      sw: side,
      sh: side,
      width: side,
      height: side,
    };
  }
  return {
    sx: 0,
    sy: 0,
    sw: videoWidth,
    sh: videoHeight,
    width: videoWidth,
    height: videoHeight,
  };
}

interface BrowserNavigator {
  mediaDevices?: {
    getUserMedia?: (...args: unknown[]) => unknown;
  };
}

interface MediaRecorderCtor {
  new (...args: never[]): unknown;
  isTypeSupported?: (mimeType: string) => boolean;
}

function getMediaRecorderCtor(): MediaRecorderCtor | undefined {
  return (globalThis as { MediaRecorder?: MediaRecorderCtor }).MediaRecorder;
}

export function canUseLiveCamera(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as BrowserNavigator;
  return Boolean(nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function');
}

export function canRecordLiveVideo(): boolean {
  return canUseLiveCamera() && typeof getMediaRecorderCtor() === 'function';
}

export function pickVideoRecorderMimeType(): string {
  const ctor = getMediaRecorderCtor();
  if (typeof ctor !== 'function' || typeof ctor.isTypeSupported !== 'function') return '';
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const candidate of candidates) {
    try {
      if (ctor.isTypeSupported(candidate)) return candidate;
    } catch {
      // ignore unsupported query
    }
  }
  return '';
}
