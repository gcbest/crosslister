import { emptyShippingValues, isVideoFile, mergeDraftDescription } from '../lib/format.ts';
import type {
  CreateLinkMode,
  CreateTab,
  LocalMediaFile,
  Platform,
  ShippingInputValues,
  TemplateFilter,
  TemplateFormFields,
  WebListing,
} from '../lib/types.ts';
import { overlays } from './overlays.svelte.ts';

let nextLocalFileId = 0;

class CreateState {
  createTab = $state<CreateTab>('photos');

  // From Photos tab
  createFiles = $state<LocalMediaFile[]>([]);
  createVideos = $state<LocalMediaFile[]>([]);
  createPhotoNote = $state('');
  createPhotoQuantity = $state('');
  createPhotoShipping = $state<ShippingInputValues>(emptyShippingValues());
  createPhotoPlatforms = $state<Platform[] | null>(null);

  // From Link tab
  createLinkFiles = $state<LocalMediaFile[]>([]);
  createLinkText = $state('');
  createLinkQuantity = $state('');
  createLinkShipping = $state<ShippingInputValues>(emptyShippingValues());
  createLinkMode = $state<CreateLinkMode>('default');
  createLinkReview = $state(false);
  createLinkTargets = $state<Platform[] | null>(null);
  createLinkTargetsTouched = $state(false);

  // From Template tab
  templateSourceId = $state<string | null>(null);
  templateSearchQuery = $state('');
  templateFilter = $state<TemplateFilter>('all');
  templateKeepPhotos = $state<string[]>([]);
  templateNewFiles = $state<LocalMediaFile[]>([]);
  templateNewVideos = $state<LocalMediaFile[]>([]);
  templatePlatforms = $state<Platform[] | null>(null);
  templateForm = $state<TemplateFormFields | null>(null);

  clearMediaList(list: LocalMediaFile[]): void {
    for (const item of list) {
      URL.revokeObjectURL(item.previewUrl);
    }
    list.length = 0;
  }

  addFilesToSelection(
    fileList: FileList | File[] | null,
    targetArray: LocalMediaFile[],
    maxPhotos: number,
    existingCount = 0,
  ): void {
    for (const file of Array.from(fileList ?? [])) {
      if (existingCount + targetArray.length >= maxPhotos) {
        overlays.showToast(`Maximum ${maxPhotos} photos per upload.`, 'error');
        break;
      }
      targetArray.push({
        id: `local-${++nextLocalFileId}`,
        file,
        previewUrl: URL.createObjectURL(file),
      });
    }
  }

  addVideosToSelection(fileList: FileList | File[] | null, targetArray: LocalMediaFile[], maxVideos: number): void {
    for (const file of Array.from(fileList ?? [])) {
      if (targetArray.length >= maxVideos) {
        overlays.showToast(`Maximum ${maxVideos} videos per listing.`, 'error');
        break;
      }
      targetArray.push({
        id: `local-vid-${++nextLocalFileId}`,
        file,
        previewUrl: URL.createObjectURL(file),
      });
    }
  }

  addCapturedMediaToCreate(files: File[], maxPhotos: number, maxVideos: number): void {
    const photos: File[] = [];
    const videos: File[] = [];
    for (const file of files) {
      if (isVideoFile(file)) videos.push(file);
      else photos.push(file);
    }
    if (photos.length > 0) this.addFilesToSelection(photos, this.createFiles, maxPhotos);
    if (videos.length > 0) this.addVideosToSelection(videos, this.createVideos, maxVideos);
  }

  addCapturedMediaToTemplate(
    files: File[],
    maxPhotos: number,
    maxVideos: number,
    existingPhotoCount = 0,
  ): void {
    const photos: File[] = [];
    const videos: File[] = [];
    for (const file of files) {
      if (isVideoFile(file)) videos.push(file);
      else photos.push(file);
    }
    if (photos.length > 0) this.addFilesToSelection(photos, this.templateNewFiles, maxPhotos, existingPhotoCount);
    if (videos.length > 0) this.addVideosToSelection(videos, this.templateNewVideos, maxVideos);
  }

  reorderLocalFiles(targetArray: LocalMediaFile[], nextOrder: string[]): void {
    if (!Array.isArray(nextOrder) || nextOrder.length !== targetArray.length) return;
    const byId = new Map(targetArray.map((item) => [item.id, item]));
    const reordered: LocalMediaFile[] = [];
    for (const id of nextOrder) {
      const item = byId.get(id);
      if (!item) return;
      reordered.push(item);
    }
    targetArray.splice(0, targetArray.length, ...reordered);
  }

  selectTemplateListing(listing: WebListing, fallbackPlatforms: Platform[]): void {
    if (!listing.draft) return;
    this.clearMediaList(this.templateNewFiles);
    this.clearMediaList(this.templateNewVideos);
    const draft = listing.draft;
    const platformPrices: Record<string, string> = {};
    if (draft.platformPrices) {
      for (const [site, val] of Object.entries(draft.platformPrices)) {
        if (val !== undefined && val !== null) platformPrices[site] = String(val);
      }
    }
    const preferredPlatforms =
      listing.trackedPlatforms && listing.trackedPlatforms.length > 0
        ? [...listing.trackedPlatforms]
        : [...fallbackPlatforms];

    this.templateSourceId = listing.id;
    this.templateKeepPhotos = (listing.photos || []).map((p) => p.filename);
    this.templatePlatforms = preferredPlatforms;
    this.templateForm = {
      title: draft.title || '',
      price: draft.price !== undefined && draft.price !== null ? String(draft.price) : '',
      platformPrices,
      quantity: draft.quantity ? String(draft.quantity) : '1',
      condition: draft.condition || 'Good',
      shippingTier: draft.shippingTier || 'medium',
      shipping: {
        weightLbs: draft.weight ? String(draft.weight.lbs) : '',
        weightOz: draft.weight ? String(draft.weight.oz) : '',
        dimL: draft.dimensions ? String(draft.dimensions.length) : '',
        dimW: draft.dimensions ? String(draft.dimensions.width) : '',
        dimH: draft.dimensions ? String(draft.dimensions.height) : '',
      },
      brand: draft.brand || '',
      categoryHint: draft.categoryHint || '',
      description: mergeDraftDescription(draft),
    };
  }

  clearTemplateState(): void {
    this.clearMediaList(this.templateNewFiles);
    this.clearMediaList(this.templateNewVideos);
    this.templateSourceId = null;
    this.templateKeepPhotos = [];
    this.templatePlatforms = null;
    this.templateForm = null;
  }

  resetPhotosForm(): void {
    this.clearMediaList(this.createFiles);
    this.clearMediaList(this.createVideos);
    this.createPhotoNote = '';
    this.createPhotoQuantity = '';
    this.createPhotoShipping = emptyShippingValues();
    this.createPhotoPlatforms = null;
  }

  resetLinkForm(): void {
    this.clearMediaList(this.createLinkFiles);
    this.createLinkText = '';
    this.createLinkQuantity = '';
    this.createLinkShipping = emptyShippingValues();
    this.createLinkTargets = null;
    this.createLinkTargetsTouched = false;
    this.createLinkMode = 'default';
    this.createLinkReview = false;
  }

  resetAll(): void {
    this.createTab = 'photos';
    this.resetPhotosForm();
    this.resetLinkForm();
    this.clearTemplateState();
    this.templateSearchQuery = '';
    this.templateFilter = 'all';
  }
}

export const createState = new CreateState();
