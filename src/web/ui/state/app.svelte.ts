import { isNetworkError, networkHelpMessage, registerServiceWorker } from '../lib/api.ts';
import type { NetworkTaggedError } from '../lib/api.ts';
import { formatSiteList, isCroppablePhotoName, isVideoFile } from '../lib/format.ts';
import type {
  ActivityEntry,
  AppScreen,
  CameraAspect,
  HomeTab,
  LocalMediaFile,
  Platform,
  PublishMode,
  Route,
  SseState,
  WebAlert,
  WebConfig,
  WebListing,
  WebPhoto,
  WebPlatformInfo,
  WebPlatformState,
  WebStateSnapshot,
  WebVideo,
} from '../lib/types.ts';
import { createState } from './create.svelte.ts';
import { overlays } from './overlays.svelte.ts';

const CAMERA_ASPECT_STORAGE_KEY = 'crosslister.cameraAspect';
const DETAIL_SECTIONS_STORAGE_KEY = 'crosslister.detailSections';

function loadCameraAspect(): CameraAspect {
  try {
    return localStorage.getItem(CAMERA_ASPECT_STORAGE_KEY) === 'square' ? 'square' : 'portrait';
  } catch {
    return 'portrait';
  }
}

function saveCameraAspect(aspect: CameraAspect): void {
  try {
    localStorage.setItem(CAMERA_ASPECT_STORAGE_KEY, aspect === 'square' ? 'square' : 'portrait');
  } catch {
    // ignore storage errors
  }
}

function loadDetailSections(): Record<string, boolean> {
  try {
    const parsed = JSON.parse(localStorage.getItem(DETAIL_SECTIONS_STORAGE_KEY) || '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, boolean>;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function saveDetailSections(sections: Record<string, boolean>): void {
  try {
    localStorage.setItem(DETAIL_SECTIONS_STORAGE_KEY, JSON.stringify(sections));
  } catch {
    // ignore storage errors
  }
}

function loadClientUiVersion(): string | null {
  const meta = document.querySelector('meta[name="ui-version"]');
  const content = meta?.getAttribute('content')?.trim();
  return content || null;
}

export function parseRoute(hash: string): Route {
  const raw = hash || '#/';
  const newMatch = /^#\/new(?:\?(.*))?$/.exec(raw);
  if (newMatch) {
    const params = new URLSearchParams(newMatch[1] || '');
    const templateId = params.get('template') || null;
    return { name: 'new', templateId };
  }
  const detail = /^#\/listing\/([^/]+)$/.exec(raw);
  if (detail && detail[1]) {
    try {
      return { name: 'detail', id: decodeURIComponent(detail[1]) };
    } catch {
      return { name: 'detail', id: detail[1] };
    }
  }
  return { name: 'home' };
}

function shallowJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function stringArraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function reconcilePhotos(target: WebPhoto[], next: WebPhoto[]): void {
  const sameOrder =
    target.length === next.length &&
    target.every(
      (p, i) =>
        p.filename === next[i]?.filename &&
        p.index === next[i]?.index &&
        p.url === next[i]?.url &&
        p.thumbUrl === next[i]?.thumbUrl,
    );
  if (sameOrder) return;

  const existingByName = new Map(target.map((p) => [p.filename, p]));
  const merged: WebPhoto[] = next.map((np) => {
    const ep = existingByName.get(np.filename);
    if (ep) {
      if (ep.index !== np.index) ep.index = np.index;
      if (ep.url !== np.url) ep.url = np.url;
      if (ep.thumbUrl !== np.thumbUrl) ep.thumbUrl = np.thumbUrl;
      return ep;
    }
    return { ...np };
  });
  target.splice(0, target.length, ...merged);
}

function reconcileVideos(target: WebVideo[], next: WebVideo[]): void {
  const sameOrder =
    target.length === next.length &&
    target.every(
      (v, i) =>
        v.filename === next[i]?.filename &&
        v.index === next[i]?.index &&
        v.url === next[i]?.url &&
        v.contentType === next[i]?.contentType,
    );
  if (sameOrder) return;

  const existingByName = new Map(target.map((v) => [v.filename, v]));
  const merged: WebVideo[] = next.map((nv) => {
    const ev = existingByName.get(nv.filename);
    if (ev) {
      if (ev.index !== nv.index) ev.index = nv.index;
      if (ev.url !== nv.url) ev.url = nv.url;
      if (ev.contentType !== nv.contentType) ev.contentType = nv.contentType;
      return ev;
    }
    return { ...nv };
  });
  target.splice(0, target.length, ...merged);
}

function reconcilePlatformMap(
  target: Partial<Record<Platform, WebPlatformState>>,
  next: Partial<Record<Platform, WebPlatformState>>,
): void {
  const targetKeys = Object.keys(target) as Platform[];
  const nextKeys = Object.keys(next) as Platform[];
  for (const key of targetKeys) {
    if (!Object.hasOwn(next, key)) {
      delete target[key];
    }
  }
  for (const key of nextKeys) {
    const np = next[key];
    if (!np) continue;
    const ep = target[key];
    if (!ep || !shallowJsonEqual(ep, np)) {
      target[key] = { ...np };
    }
  }
}

function reconcileListingFields(target: WebListing, next: WebListing): void {
  if (target.note !== next.note) target.note = next.note;
  if (target.status !== next.status) target.status = next.status;
  if (target.stage !== next.stage) target.stage = next.stage;
  if (target.open !== next.open) target.open = next.open;
  if (target.mode !== next.mode) target.mode = next.mode;
  if (target.cancelRequested !== next.cancelRequested) target.cancelRequested = next.cancelRequested;
  if (target.templateFrom !== next.templateFrom) target.templateFrom = next.templateFrom;
  if (target.soldOn !== next.soldOn) target.soldOn = next.soldOn;
  if (target.soldAt !== next.soldAt) target.soldAt = next.soldAt;
  if (target.createdAt !== next.createdAt) target.createdAt = next.createdAt;
  if (target.updatedAt !== next.updatedAt) target.updatedAt = next.updatedAt;

  if (!shallowJsonEqual(target.draft, next.draft)) target.draft = next.draft;
  if (!shallowJsonEqual(target.comp, next.comp)) target.comp = next.comp;
  if (!shallowJsonEqual(target.storage, next.storage)) target.storage = next.storage;
  if (!shallowJsonEqual(target.importFrom, next.importFrom)) target.importFrom = next.importFrom;
  if (!shallowJsonEqual(target.initialWeight, next.initialWeight)) target.initialWeight = next.initialWeight;
  if (!shallowJsonEqual(target.initialDimensions, next.initialDimensions)) {
    target.initialDimensions = next.initialDimensions;
  }
  if (target.initialQuantity !== next.initialQuantity) target.initialQuantity = next.initialQuantity;

  if (!stringArraysEqual(target.trackedPlatforms, next.trackedPlatforms)) {
    target.trackedPlatforms = [...next.trackedPlatforms];
  }
  if (!stringArraysEqual(target.managedPlatforms, next.managedPlatforms)) {
    target.managedPlatforms = [...next.managedPlatforms];
  }
  if (!stringArraysEqual(target.delistedFrom, next.delistedFrom)) {
    target.delistedFrom = [...next.delistedFrom];
  }

  reconcilePhotos(target.photos, next.photos);
  reconcileVideos(target.videos, next.videos);
  reconcilePlatformMap(target.platforms, next.platforms);
}

class AppState {
  clientUiVersion = $state<string | null>(loadClientUiVersion());
  updateAvailable = $state(false);
  screen = $state<AppScreen>('booting');
  offlineMessage = $state(networkHelpMessage());
  networkUnreachable = $state(false);
  networkBannerText = $state(networkHelpMessage({ short: true }));
  retryingConnection = $state(false);

  config = $state.raw<WebConfig | null>(null);
  listings = $state<WebListing[]>([]);
  alerts = $state.raw<WebAlert[]>([]);
  queueSize = $state(0);
  activity = $state<ActivityEntry[]>([]);
  sseState = $state<SseState>('connecting');

  homeTab = $state<HomeTab>('open');
  showDelistedCancelled = $state(false);
  searchQuery = $state('');
  route = $state.raw<Route>(parseRoute(typeof location !== 'undefined' ? location.hash : '#/'));

  selectedSitesByListing = $state<Record<string, Platform[]>>({});
  detailSectionOpen = $state<Record<string, boolean>>(loadDetailSections());
  cameraAspect = $state<CameraAspect>(loadCameraAspect());

  draftDirty = $state(false);
  photoDragging = $state(false);
  reorderingListingIds = $state<string[]>([]);
  pendingListingsAfterDrag: WebListing[] | null = null;

  #eventSource: EventSource | null = null;
  #bootPromise: Promise<void> | null = null;
  #sessionEpoch = 0;

  getDetailSectionOpen(key: string, defaultOpen = true): boolean {
    return Object.prototype.hasOwnProperty.call(this.detailSectionOpen, key)
      ? Boolean(this.detailSectionOpen[key])
      : defaultOpen;
  }

  setDetailSectionOpen(key: string, isOpen: boolean): void {
    this.detailSectionOpen[key] = Boolean(isOpen);
    saveDetailSections(this.detailSectionOpen);
  }

  setCameraAspect(aspect: CameraAspect): void {
    const normalized: CameraAspect = aspect === 'square' ? 'square' : 'portrait';
    this.cameraAspect = normalized;
    saveCameraAspect(normalized);
  }

  platformSpec(id: string): WebPlatformInfo | null {
    return this.config?.allPlatforms?.find((p) => p.id === id) ?? null;
  }

  platformName(id: string): string {
    return this.platformSpec(id)?.name ?? id;
  }

  platformDraftLabel(id: string): string {
    return this.platformSpec(id)?.draftLabel || `Open ${this.platformName(id)} drafts`;
  }

  orderedAllPlatforms(preferred: readonly Platform[] = []): Platform[] {
    const out: Platform[] = [];
    const push = (id: Platform | undefined) => {
      if (id && !out.includes(id)) out.push(id);
    };
    for (const id of preferred) push(id);
    for (const id of this.config?.platforms ?? []) push(id);
    for (const p of this.config?.allPlatforms ?? []) push(p.id);
    return out;
  }

  maxPhotosLimit(): number {
    const limits = this.config?.allPlatforms?.map((p) => p.maxPhotos) ?? [];
    return limits.length > 0 ? Math.max(...limits) : 24;
  }

  maxVideosLimit(): number {
    return this.config?.maxVideosPerListing ?? 5;
  }

  collectStorageSuggestions(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const sorted = [...this.listings].sort((a, b) =>
      (b.storage?.updatedAt || b.updatedAt || '').localeCompare(a.storage?.updatedAt || a.updatedAt || ''),
    );
    for (const item of sorted) {
      const desc = item.storage?.description?.trim();
      if (!desc) continue;
      const key = desc.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(desc);
      if (out.length >= 25) break;
    }
    return out;
  }

  marketplaceChecksScheduleText(): string {
    const cfg = this.config;
    if (!cfg) return '';
    const times = Array.isArray(cfg.saleCheckTimes) ? cfg.saleCheckTimes : [];
    const syncMin = Number(cfg.statusSyncIntervalMinutes || 0);
    const saleMin = Number(cfg.saleCheckIntervalMinutes || 0);
    if (times.length > 0) {
      return `Automatic checks run daily at ${times.join(', ')}${syncMin === 0 ? ' (status refresh off)' : ''}.`;
    }
    const parts: string[] = [];
    if (syncMin > 0) parts.push(`status refresh every ${syncMin} min`);
    if (saleMin > 0) parts.push(`sale checks every ${saleMin} min`);
    if (parts.length > 0) return `Automatic schedule: ${parts.join(', ')}.`;
    return 'Automatic checks are off; run manually here.';
  }

  navigate(hash: string): void {
    if (location.hash !== hash) {
      location.hash = hash;
    }
    this.syncRouteFromHash();
  }

  syncRouteFromHash(): void {
    const next = parseRoute(location.hash);
    this.route = next;
    if (next.name !== 'detail') {
      this.draftDirty = false;
    }
    if (next.name === 'new' && next.templateId) {
      createState.createTab = 'template';
      this.ensureDeepLinkedTemplate();
    }
  }

  ensureDeepLinkedTemplate(): void {
    if (this.route.name !== 'new' || !this.route.templateId) return;
    const hashRoute = parseRoute(location.hash);
    if (hashRoute.name !== 'new' || hashRoute.templateId !== this.route.templateId) return;
    createState.createTab = 'template';
    const templateId = this.route.templateId;
    if (createState.templateSourceId === templateId) return;
    const source = this.listings.find((l) => l.id === templateId && l.draft);
    if (source) {
      createState.selectTemplateListing(source, this.config?.platforms ?? this.orderedAllPlatforms());
    }
  }

  setPhotoDragging(dragging: boolean): void {
    this.photoDragging = dragging;
    if (!dragging) {
      this.flushPendingListings();
    }
  }

  private flushPendingListings(updatedListing?: WebListing | null): void {
    if (this.photoDragging || this.reorderingListingIds.length > 0 || !this.pendingListingsAfterDrag) return;
    const pending = this.pendingListingsAfterDrag;
    this.pendingListingsAfterDrag = null;
    const merged = updatedListing
      ? pending.map((item) => {
          if (item.id !== updatedListing.id) return item;
          if (!item.updatedAt || !updatedListing.updatedAt) return updatedListing;
          return item.updatedAt >= updatedListing.updatedAt ? item : updatedListing;
        })
      : pending;
    this.reconcileListings(merged);
  }

  reconcileAlerts(nextAlerts: WebAlert[]): void {
    const list = Array.isArray(nextAlerts) ? nextAlerts : [];
    if (shallowJsonEqual(this.alerts, list)) return;
    this.alerts = list;
  }

  reconcileListings(nextListings: WebListing[]): void {
    if (this.photoDragging || this.reorderingListingIds.length > 0) {
      this.pendingListingsAfterDrag = nextListings;
      return;
    }

    const existingById = new Map(this.listings.map((l) => [l.id, l]));
    const nextIds = nextListings.map((l) => l.id);
    const currentIds = this.listings.map((l) => l.id);
    const orderUnchanged = stringArraysEqual(currentIds, nextIds);

    const reconciled: WebListing[] = [];
    for (const incoming of nextListings) {
      const existing = existingById.get(incoming.id);
      if (existing) {
        reconcileListingFields(existing, incoming);
        reconciled.push(existing);
      } else {
        reconciled.push(incoming);
      }
    }

    if (!orderUnchanged) {
      this.listings.splice(0, this.listings.length, ...reconciled);
    }

    if (this.route.name === 'new' && this.route.templateId) {
      this.ensureDeepLinkedTemplate();
    }
  }

  upsertSingleListing(updated: WebListing): void {
    const existing = this.listings.find((l) => l.id === updated.id);
    if (existing) {
      reconcileListingFields(existing, updated);
    } else {
      this.listings.unshift(updated);
    }
  }

  checkUiVersion(serverVersion: unknown): void {
    if (typeof serverVersion !== 'string' || !serverVersion) return;
    if (!this.clientUiVersion) {
      this.clientUiVersion = serverVersion;
      return;
    }
    const mismatch = serverVersion !== this.clientUiVersion;
    if (mismatch !== this.updateAvailable) {
      this.updateAvailable = mismatch;
    }
  }

  applySnapshot(snapshot: WebStateSnapshot): void {
    this.checkUiVersion(snapshot.uiVersion);
    this.config = snapshot.config;
    this.queueSize = snapshot.queueSize || 0;
    this.activity = Array.isArray(snapshot.activity) ? snapshot.activity : [];
    this.reconcileAlerts(snapshot.alerts || []);
    this.reconcileListings(snapshot.listings || []);
  }

  setNetworkBanner(visible: boolean): void {
    this.networkUnreachable = Boolean(visible);
    if (visible) {
      this.offlineMessage = networkHelpMessage();
      this.networkBannerText = networkHelpMessage({ short: true });
    }
  }

  showOfflineView(customMessage?: string): void {
    if (this.screen === 'app') {
      overlays.closeAllOverlays();
    }
    this.closeSse();
    this.setNetworkBanner(false);
    this.screen = 'offline';
    this.offlineMessage = customMessage || networkHelpMessage();
  }

  handleUnauthorized(): void {
    this.#sessionEpoch += 1;
    overlays.closeAllOverlays();
    this.closeSse();
    this.setNetworkBanner(false);
    this.listings = [];
    this.alerts = [];
    this.activity = [];
    this.queueSize = 0;
    this.selectedSitesByListing = {};
    this.draftDirty = false;
    this.photoDragging = false;
    this.pendingListingsAfterDrag = null;
    this.reorderingListingIds = [];
    createState.resetAll();
    this.screen = 'login';
  }

  async api<T = Record<string, unknown>>(path: string, options: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(path, {
        credentials: 'same-origin',
        ...options,
      });
    } catch (cause) {
      if (this.screen === 'app') this.setNetworkBanner(true);
      const err: NetworkTaggedError = new Error(networkHelpMessage());
      err.isNetworkError = true;
      err.cause = cause;
      throw err;
    }
    this.setNetworkBanner(false);
    let data: Record<string, unknown> | null = null;
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      // non-json response
    }
    if (res.status === 401 && path !== '/api/auth/login') {
      this.handleUnauthorized();
      throw new Error(typeof data?.error === 'string' ? data.error : 'Session expired. Please sign in.');
    }
    if (!res.ok) {
      throw new Error(typeof data?.error === 'string' ? data.error : `Request failed (HTTP ${res.status})`);
    }
    return data as T;
  }

  connectSse({ afterRev }: { afterRev?: number } = {}): void {
    this.closeSse();
    this.sseState = 'connecting';
    const query = typeof afterRev === 'number' && Number.isFinite(afterRev) ? `?afterRev=${afterRev}` : '';
    const es = new EventSource(`/api/events${query}`);
    this.#eventSource = es;

    es.addEventListener('open', () => {
      if (this.#eventSource !== es) return;
      this.sseState = 'connected';
      this.setNetworkBanner(false);
    });

    es.addEventListener('ready', () => {
      if (this.#eventSource !== es) return;
      this.sseState = 'connected';
      this.setNetworkBanner(false);
    });

    es.addEventListener('state', (event) => {
      if (this.#eventSource !== es) return;
      this.sseState = 'connected';
      this.setNetworkBanner(false);
      this.applySnapshot(JSON.parse(event.data) as WebStateSnapshot);
    });

    es.addEventListener('ui_version', (event) => {
      if (this.#eventSource !== es) return;
      const payload = JSON.parse(event.data) as { uiVersion?: string };
      this.checkUiVersion(payload?.uiVersion);
    });

    es.addEventListener('listings', (event) => {
      if (this.#eventSource !== es) return;
      const payload = JSON.parse(event.data) as { listings?: WebListing[]; alerts?: WebAlert[] };
      if (Array.isArray(payload.alerts)) this.reconcileAlerts(payload.alerts);
      this.reconcileListings(payload.listings || []);
    });

    es.addEventListener('activity', (event) => {
      if (this.#eventSource !== es) return;
      const entry = JSON.parse(event.data) as ActivityEntry;
      if (!this.activity.some((existing) => existing.id === entry.id)) {
        this.activity.push(entry);
        if (this.activity.length > 300) {
          this.activity.splice(0, this.activity.length - 300);
        }
      }
      if (entry.role === 'bot' && !entry.listingId && /sold|delist|needs you|stopped/i.test(entry.text)) {
        overlays.showToast(entry.text.split('\n')[0] || entry.text, 'ok', 5000);
      }
    });

    es.addEventListener('activity_sync', (event) => {
      if (this.#eventSource !== es) return;
      const payload = JSON.parse(event.data) as { activity?: ActivityEntry[] };
      this.activity = Array.isArray(payload.activity) ? payload.activity : [];
    });

    es.addEventListener('queue', (event) => {
      if (this.#eventSource !== es) return;
      const payload = JSON.parse(event.data) as { queueSize?: number };
      this.queueSize = Number(payload.queueSize) || 0;
    });

    es.addEventListener('error', () => {
      if (this.#eventSource !== es) return;
      this.sseState = 'offline';
      void fetch('/api/auth/status', { credentials: 'same-origin' })
        .then((res) => res.json() as Promise<{ authRequired: boolean; authenticated: boolean }>)
        .then((status) => {
          if (this.#eventSource !== es) return;
          this.setNetworkBanner(false);
          if (status.authRequired && !status.authenticated) this.handleUnauthorized();
        })
        .catch(() => {
          if (this.#eventSource !== es) return;
          if (this.screen === 'app') this.setNetworkBanner(true);
        });
    });
  }

  closeSse(): void {
    if (this.#eventSource) {
      this.#eventSource.close();
      this.#eventSource = null;
    }
  }

  ensureSseConnectedIfVisible(): void {
    if (this.screen === 'offline') {
      void this.boot();
    } else if (this.screen === 'app' && (!this.#eventSource || this.#eventSource.readyState === EventSource.CLOSED)) {
      this.connectSse();
    }
  }

  async startAuthenticatedSession(epoch = this.#sessionEpoch): Promise<void> {
    const snapshot = await this.api<WebStateSnapshot>('/api/state');
    if (epoch !== this.#sessionEpoch) return;
    this.setNetworkBanner(false);
    this.applySnapshot(snapshot);
    this.screen = 'app';
    this.connectSse({ afterRev: snapshot.stateRev });
  }

  async boot(): Promise<void> {
    if (this.#bootPromise) return this.#bootPromise;
    const epoch = ++this.#sessionEpoch;
    const run = (async () => {
      registerServiceWorker();
      try {
        const auth = await this.api<{ authRequired: boolean; authenticated: boolean }>('/api/auth/status');
        if (epoch !== this.#sessionEpoch) return;
        this.setNetworkBanner(false);
        if (auth.authRequired && !auth.authenticated) {
          this.handleUnauthorized();
          return;
        }
        await this.startAuthenticatedSession(epoch);
      } catch (error) {
        if (epoch !== this.#sessionEpoch) return;
        if (isNetworkError(error)) {
          this.showOfflineView();
          return;
        }
        if (this.screen === 'booting' || this.screen === 'offline') {
          this.showOfflineView(error instanceof Error ? error.message : undefined);
          return;
        }
        overlays.showToast(error instanceof Error ? error.message : 'Could not reach server.', 'error', 6000);
      }
    })().finally(() => {
      if (this.#bootPromise === run) {
        this.#bootPromise = null;
      }
    });
    this.#bootPromise = run;
    return run;
  }

  async retryConnection(): Promise<void> {
    if (this.retryingConnection) return;
    this.retryingConnection = true;
    const epoch = this.#sessionEpoch;
    try {
      const auth = await this.api<{ authRequired: boolean; authenticated: boolean }>('/api/auth/status');
      if (epoch !== this.#sessionEpoch) return;
      if (auth.authRequired && !auth.authenticated) {
        this.handleUnauthorized();
        return;
      }
      this.setNetworkBanner(false);
      if (this.screen !== 'app') {
        await this.startAuthenticatedSession(epoch);
      } else {
        const snapshot = await this.api<WebStateSnapshot>('/api/state');
        if (epoch !== this.#sessionEpoch) return;
        this.applySnapshot(snapshot);
        this.connectSse({ afterRev: snapshot.stateRev });
      }
    } catch (error) {
      if (epoch !== this.#sessionEpoch) return;
      if (isNetworkError(error)) {
        if (this.screen === 'app') this.setNetworkBanner(true);
        else this.showOfflineView();
      } else {
        overlays.showToast(error instanceof Error ? error.message : 'Could not reach server.', 'error', 5000);
      }
    } finally {
      this.retryingConnection = false;
    }
  }

  async login(password: string): Promise<void> {
    const epoch = ++this.#sessionEpoch;
    await this.api('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    if (epoch !== this.#sessionEpoch) return;
    await this.startAuthenticatedSession(epoch);
  }

  async logout(): Promise<void> {
    this.#sessionEpoch += 1;
    try {
      await this.api('/api/auth/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    this.handleUnauthorized();
  }

  async triggerStatusRefresh(): Promise<void> {
    try {
      await this.api('/api/sync', { method: 'POST' });
      overlays.showToast('Checking marketplaces for newly live drafts & price changes (read-only)…', 'ok', 3500);
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Refresh failed.', 'error');
    }
  }

  async triggerCheckSales(): Promise<void> {
    try {
      await this.api('/api/sales/check', { method: 'POST' });
      overlays.showToast('Checking marketplaces for recent sales…', 'ok');
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Check sales failed.', 'error');
    }
  }

  async publishToSites(listingId: string, platforms: Platform[], mode: PublishMode): Promise<void> {
    if (platforms.length === 0) {
      overlays.showToast('Select at least one site first.', 'error');
      return;
    }
    try {
      await this.api(`/api/listings/${encodeURIComponent(listingId)}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ platforms, mode }),
      });
      const verb = mode === 'live' ? 'Publishing live on' : 'Saving drafts on';
      overlays.showToast(`${verb} ${formatSiteList(platforms, (id) => this.platformName(id))}…`, 'ok', 2800);
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Publish failed.', 'error');
    }
  }

  async sendCommand(listingId: string, text: string): Promise<void> {
    try {
      await this.api(`/api/listings/${encodeURIComponent(listingId)}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      overlays.showToast(`Sent: ${text}`, 'ok', 2200);
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Command failed.', 'error');
    }
  }

  async deleteListing(listingId: string): Promise<void> {
    try {
      await this.api(`/api/listings/${encodeURIComponent(listingId)}`, { method: 'DELETE' });
      delete this.selectedSitesByListing[listingId];
      this.listings = this.listings.filter((l) => l.id !== listingId);
      this.activity = this.activity.filter((entry) => entry.listingId !== listingId);
      overlays.showToast('Listing deleted.', 'ok');
      if (this.route.name === 'detail' && this.route.id === listingId) {
        this.draftDirty = false;
        this.navigate('#/');
      }
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Delete failed.', 'error');
    }
  }

  async uploadListingPhotos(listingId: string, files: File[] | FileList): Promise<void> {
    const list = Array.from(files ?? []);
    if (list.length === 0) return;
    const fd = new FormData();
    for (const file of list) fd.append('photos', file, file.name);
    try {
      overlays.showToast(`Uploading ${list.length} photo${list.length === 1 ? '' : 's'}…`);
      await this.api(`/api/listings/${encodeURIComponent(listingId)}/photos`, { method: 'POST', body: fd });
      overlays.showToast(`${list.length} photo${list.length === 1 ? '' : 's'} added.`, 'ok');
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Upload failed.', 'error');
    }
  }

  async uploadListingVideos(listingId: string, files: File[] | FileList): Promise<void> {
    const list = Array.from(files ?? []);
    if (list.length === 0) return;
    const fd = new FormData();
    for (const file of list) fd.append('videos', file, file.name);
    try {
      overlays.showToast(`Uploading ${list.length} video${list.length === 1 ? '' : 's'}…`);
      await this.api(`/api/listings/${encodeURIComponent(listingId)}/videos`, { method: 'POST', body: fd });
      overlays.showToast(`${list.length} video${list.length === 1 ? '' : 's'} added.`, 'ok');
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Upload failed.', 'error');
    }
  }

  async uploadListingCapturedMedia(listingId: string, files: File[]): Promise<void> {
    const photos: File[] = [];
    const videos: File[] = [];
    for (const file of files) {
      if (isVideoFile(file)) videos.push(file);
      else photos.push(file);
    }
    if (photos.length > 0) await this.uploadListingPhotos(listingId, photos);
    if (videos.length > 0) await this.uploadListingVideos(listingId, videos);
  }

  async deleteListingVideo(listingId: string, filename: string): Promise<void> {
    try {
      await this.api(`/api/listings/${encodeURIComponent(listingId)}/videos/${encodeURIComponent(filename)}`, {
        method: 'DELETE',
      });
      overlays.showToast('Video removed.', 'ok');
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Remove failed.', 'error');
    }
  }

  async reorderListingPhotos(listingId: string, nextOrder: string[]): Promise<void> {
    if (this.reorderingListingIds.includes(listingId)) return;
    const listing = this.listings.find((l) => l.id === listingId);
    if (!listing) return;
    const prevPhotos = listing.photos.map((p) => ({ ...p }));
    const byName = new Map(prevPhotos.map((p) => [p.filename, p]));
    const optimistic: WebPhoto[] = [];
    for (let i = 0; i < nextOrder.length; i += 1) {
      const name = nextOrder[i];
      const found = name ? byName.get(name) : undefined;
      if (!found) return;
      optimistic.push({ ...found, index: i + 1 });
    }
    if (optimistic.length !== prevPhotos.length) return;

    reconcilePhotos(listing.photos, optimistic);
    this.reorderingListingIds = [...this.reorderingListingIds, listingId];

    let updatedListing: WebListing | null = null;
    try {
      const res = await this.api<{ listing: WebListing }>(
        `/api/listings/${encodeURIComponent(listingId)}/photos/order`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ order: nextOrder }),
        },
      );
      updatedListing = res.listing;
      this.upsertSingleListing(updatedListing);
      const hasOnSite = updatedListing.trackedPlatforms.some((p) => {
        const status = updatedListing?.platforms[p]?.status;
        return status === 'published' || status === 'draft';
      });
      overlays.showToast(
        hasOnSite ? 'Photo order saved. Click "Push Edits" to send changes to sites.' : 'Photo order saved.',
        'ok',
        hasOnSite ? 4000 : 2400,
      );
    } catch (error) {
      const current = this.listings.find((l) => l.id === listingId);
      if (current) reconcilePhotos(current.photos, prevPhotos);
      overlays.showToast(error instanceof Error ? error.message : 'Reorder failed.', 'error');
    } finally {
      this.reorderingListingIds = this.reorderingListingIds.filter((id) => id !== listingId);
      this.flushPendingListings(updatedListing);
    }
  }

  cropListingPhoto(listingId: string, photo: WebPhoto, lightboxIndex: number | null = null): void {
    if (!isCroppablePhotoName(photo.filename)) {
      overlays.showToast('GIF images cannot be cropped.', 'error');
      return;
    }
    overlays.openPhotoCropper({
      src: photo.url,
      filename: photo.filename,
      title: `Crop photo ${photo.index}`,
      onSave: async (file) => {
        const fd = new FormData();
        fd.append('photo', file, file.name);
        const res = await this.api<{ listing?: WebListing }>(
          `/api/listings/${encodeURIComponent(listingId)}/photos/${encodeURIComponent(photo.filename)}`,
          { method: 'PUT', body: fd },
        );
        const updated = res.listing;
        if (updated) {
          this.upsertSingleListing(updated);
          if (lightboxIndex !== null) {
            const nextPhoto = updated.photos[photo.index - 1];
            if (nextPhoto) {
              overlays.updateLightboxSlideImage(
                lightboxIndex,
                nextPhoto.url,
                `${nextPhoto.index}. ${nextPhoto.filename}`,
                (idx) => this.cropListingPhoto(listingId, nextPhoto, idx),
              );
            }
          }
        }
        overlays.showToast('Photo cropped.', 'ok');
        return true;
      },
    });
  }

  cropLocalPhoto(item: LocalMediaFile, label: string, lightboxIndex: number | null = null): void {
    if (!isCroppablePhotoName(item.file?.name)) {
      overlays.showToast('GIF images cannot be cropped.', 'error');
      return;
    }
    overlays.openPhotoCropper({
      src: item.previewUrl,
      filename: item.file.name,
      mimeType: item.file.type,
      title: label ? `Crop ${label}` : 'Crop Photo',
      onSave: async (file) => {
        const prevUrl = item.previewUrl;
        const nextUrl = URL.createObjectURL(file);
        item.file = file;
        item.previewUrl = nextUrl;
        if (lightboxIndex !== null) {
          overlays.updateLightboxSlideImage(lightboxIndex, nextUrl, label || file.name);
        }
        if (prevUrl) URL.revokeObjectURL(prevUrl);
        overlays.showToast('Photo cropped.', 'ok');
        return true;
      },
    });
  }

  startFromTemplate(listing: WebListing): void {
    if (!listing.draft) return;
    createState.selectTemplateListing(listing, this.config?.platforms ?? this.orderedAllPlatforms());
    createState.createTab = 'template';
    this.navigate(`#/new?template=${encodeURIComponent(listing.id)}`);
  }

  getSelectedSites(listing: WebListing, selectable: Platform[]): Platform[] {
    const selected = this.selectedSitesByListing[listing.id];
    if (!selected) {
      return selectable.filter(
        (p) => listing.trackedPlatforms.includes(p) && listing.importFrom?.platform !== p,
      );
    }
    const selectableSet = new Set(selectable);
    return selected.filter((p) => selectableSet.has(p));
  }

  setSelectedSites(listingId: string, next: Platform[]): void {
    this.selectedSitesByListing[listingId] = [...next];
  }
}

export const appState = new AppState();
