export type {
  Condition,
  Draft,
  ImportState,
  ListingStatus,
  PackageDimensions,
  PackageWeight,
  Platform,
  PlatformState,
  PlatformStatus,
  PublishMode,
  ShippingTier,
  SoldComp,
} from '../../../types.ts';

export type {
  ActivityEntry,
  WebAlert,
  WebListing,
  WebPhoto,
  WebPlatformState,
  WebStateSnapshot,
  WebStorageLocation,
  WebStoragePhoto,
  WebVideo,
} from '../../types.ts';

import type { Platform, PublishMode } from '../../../types.ts';
import type { WebStateSnapshot } from '../../types.ts';

export type WebConfig = WebStateSnapshot['config'];
export type WebPlatformInfo = WebConfig['allPlatforms'][number];

export type Route =
  | { name: 'home' }
  | { name: 'new'; templateId: string | null }
  | { name: 'detail'; id: string };

export interface LocalMediaFile {
  id: string;
  file: File;
  previewUrl: string;
}

export type AppScreen = 'booting' | 'offline' | 'login' | 'app';
export type SseState = 'connecting' | 'connected' | 'offline';
export type CameraAspect = 'portrait' | 'square';
export type CameraMode = 'photo' | 'video';

export interface ToastItem {
  id: number;
  message: string;
  kind: 'info' | 'ok' | 'error' | 'success';
}

export interface LightboxItem {
  url: string;
  caption: string;
  alt: string;
  onCrop?: (index: number) => void;
}

export interface CropperSession {
  src: string;
  filename: string;
  mimeType?: string;
  title: string;
  onSave: (file: File) => Promise<boolean | void> | boolean | void;
}

export interface CameraSessionConfig {
  existingCount?: number;
  existingVideoCount?: number;
  maxPhotos?: number;
  maxVideos?: number;
  allowVideo?: boolean;
  initialMode?: CameraMode;
  onDone: (files: File[]) => void;
}

export type ModalPayload =
  | { kind: 'marketplace-checks' }
  | { kind: 'drop-price'; listingId: string }
  | { kind: 'site-action'; listingId: string; action: 'sold' | 'delist' }
  | { kind: 'discard-confirm'; listingId: string }
  | { kind: 'delete-listing'; listingId: string }
  | { kind: 'mark-live'; listingId: string; platform: Platform };

export interface ShippingInputValues {
  weightLbs: string;
  weightOz: string;
  dimL: string;
  dimW: string;
  dimH: string;
}

export interface TemplateFormFields {
  title: string;
  price: string;
  platformPrices: Record<string, string>;
  quantity: string;
  condition: string;
  shippingTier: string;
  shipping: ShippingInputValues;
  brand: string;
  categoryHint: string;
  description: string;
}

export type CreateTab = 'photos' | 'link' | 'template';
export type HomeTab = 'open' | 'sold';
export type TemplateFilter = 'all' | 'open' | 'sold';
export type CreateLinkMode = 'default' | PublishMode;
