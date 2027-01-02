import type {
  Draft,
  ImportState,
  ListingStatus,
  PackageDimensions,
  PackageWeight,
  Platform,
  PlatformState,
  PublishMode,
  SoldComp,
} from '../types.ts';

export interface ActivityEntry {
  id: string;
  at: string;
  role: 'user' | 'bot';
  listingId?: string;
  text: string;
}

export interface WebPhoto {
  index: number;
  filename: string;
  url: string;
  thumbUrl: string;
}

export interface WebVideo {
  index: number;
  filename: string;
  url: string;
  contentType: string;
}

export interface WebStoragePhoto {
  filename: string;
  url: string;
  thumbUrl: string;
}

export interface WebStorageLocation {
  description?: string;
  photo?: WebStoragePhoto;
  updatedAt: string;
}

export interface WebPlatformState extends PlatformState {
  appUrl?: string;
}

export interface WebListing {
  id: string;
  note: string;
  photos: WebPhoto[];
  videos: WebVideo[];
  draft: Draft | null;
  comp?: SoldComp;
  storage?: WebStorageLocation;
  status: ListingStatus;
  stage: string;
  open: boolean;
  mode: PublishMode;
  initialWeight?: PackageWeight;
  initialDimensions?: PackageDimensions;
  initialQuantity?: number;
  cancelRequested?: boolean;
  importFrom?: ImportState;
  templateFrom?: string;
  trackedPlatforms: Platform[];
  managedPlatforms: Platform[];
  platforms: Partial<Record<Platform, WebPlatformState>>;
  soldOn?: Platform;
  soldAt?: string;
  delistedFrom: Platform[];
  createdAt: string;
  updatedAt: string;
}

export interface WebAlert {
  id: string;
  kind: 'platform' | 'gmail';
  platform?: Platform;
  scopes?: string[];
  title: string;
  detail?: string;
  at: string;
}

export interface WebStateSnapshot {
  uiVersion: string;
  stateRev: number;
  config: {
    platforms: Platform[];
    allPlatforms: {
      id: Platform;
      name: string;
      maxPhotos: number;
      maxVideos: number;
      appName: string;
      draftLabel: string;
      androidPackage: string;
    }[];
    publishMode: PublishMode;
    dryRun: boolean;
    saleCheckIntervalMinutes: number;
    saleCheckTimes?: readonly string[];
    statusSyncIntervalMinutes: number;
    pruneLiveVideosDays: number;
    maxVideosPerListing: number;
    gmailEnabled: boolean;
    authEnabled: boolean;
    webPushPublicKey?: string;
    conditions: readonly string[];
    shippingTiers: readonly string[];
  };
  listings: WebListing[];
  alerts: WebAlert[];
  queueSize: number;
  activity: ActivityEntry[];
}
