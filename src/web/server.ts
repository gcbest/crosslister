import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App, DraftPatch } from '../app.ts';
import { PROJECT_ROOT } from '../config.ts';
import { isOpen, listingStage } from '../messages.ts';
import {
  ALL_PLATFORMS,
  getPlatform,
  isPlatform,
  listingPlatforms,
  managedPlatforms,
  parsePlatformList,
  PLATFORM_NAMES,
} from '../platforms.ts';
import type { JobQueue } from '../queue.ts';
import { parseDimensions, parseWeight } from '../shipping.ts';
import type { ListingStore } from '../store.ts';
import { CONDITIONS, SHIPPING_TIERS } from '../types.ts';
import type {
  Draft,
  ImportState,
  Listing,
  ListingStatus,
  Logger,
  PackageDimensions,
  PackageWeight,
  Platform,
  PlatformState,
  PublishMode,
  SoldComp,
} from '../types.ts';
import { draftAppUrl } from '../urls.ts';
import type { ActivityEntry, ActivityLog } from './activity.ts';
import { AuthManager, isOriginAllowed } from './auth.ts';
import { filterListingsByQuery } from './search.ts';
import { HttpError, parseMultipartUpload, readJsonBody } from './uploads.ts';
import type { MultipartLimits } from './uploads.ts';

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));
const SSE_HEARTBEAT_MS = 25_000;

const SAFE_PHOTO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
};

export interface WebPhoto {
  index: number;
  filename: string;
  url: string;
}

export interface WebPlatformState extends PlatformState {
  appUrl?: string;
}

export interface WebListing {
  id: string;
  note: string;
  photos: WebPhoto[];
  draft: Draft | null;
  comp?: SoldComp;
  status: ListingStatus;
  stage: string;
  open: boolean;
  mode: PublishMode;
  initialWeight?: PackageWeight;
  initialDimensions?: PackageDimensions;
  cancelRequested?: boolean;
  importFrom?: ImportState;
  trackedPlatforms: Platform[];
  managedPlatforms: Platform[];
  platforms: Partial<Record<Platform, WebPlatformState>>;
  soldOn?: Platform;
  soldAt?: string;
  delistedFrom: Platform[];
  createdAt: string;
  updatedAt: string;
}

export interface WebStateSnapshot {
  uiVersion: string;
  config: {
    platforms: Platform[];
    allPlatforms: { id: Platform; name: string; maxPhotos: number; appName: string; draftLabel: string; androidPackage: string }[];
    publishMode: PublishMode;
    dryRun: boolean;
    saleCheckIntervalMinutes: number;
    saleCheckTimes?: readonly string[];
    statusSyncIntervalMinutes: number;
    gmailEnabled: boolean;
    authEnabled: boolean;
    conditions: readonly string[];
    shippingTiers: readonly string[];
  };
  listings: WebListing[];
  queueSize: number;
  activity: ActivityEntry[];
}

export interface WebServerTlsOptions {
  certFile: string;
  keyFile: string;
  host?: string;
}

export interface WebServerOptions {
  host: string;
  port: number;
  password?: string;
  tls?: WebServerTlsOptions;
  dataDir: string;
  publicDir?: string;
  iconFile?: string;
  gmailEnabled: boolean;
  app: App;
  store: ListingStore;
  queue: JobQueue;
  activity: ActivityLog;
  log?: Logger;
  auth?: AuthManager;
  uploadLimits?: MultipartLimits;
  heartbeatMs?: number;
}

interface UiBundle {
  version: string;
  assets: {
    html: string;
    css: string;
    js: string;
    manifest: string;
    icon: string;
  };
}

export function discoverUrls(
  host: string,
  port: number,
  options?: { scheme?: 'http' | 'https'; tlsHost?: string },
): { local: string; lan: string[]; tls?: string } {
  const scheme = options?.scheme ?? 'http';
  const portSuffix = (scheme === 'https' && port === 443) || (scheme === 'http' && port === 80) ? '' : `:${port}`;
  const tlsUrl = options?.tlsHost ? `https://${options.tlsHost}${port === 443 ? '' : `:${port}`}` : undefined;
  const wildcard = host === '0.0.0.0' || host === '::' || host === '';
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const local = wildcard || loopback ? `${scheme}://localhost${portSuffix}` : `${scheme}://${host}${portSuffix}`;
  if (!wildcard) return { local, lan: [], ...(tlsUrl ? { tls: tlsUrl } : {}) };
  const lan: string[] = [];
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        const url = `${scheme}://${entry.address}${portSuffix}`;
        if (!lan.includes(url)) lan.push(url);
      }
    }
  }
  return { local, lan, ...(tlsUrl ? { tls: tlsUrl } : {}) };
}

export function serializeListing(listing: Listing, preferredPlatforms: readonly Platform[]): WebListing {
  const tracked = listingPlatforms(listing, preferredPlatforms);
  const managed = managedPlatforms(listing, preferredPlatforms);
  const platforms: Partial<Record<Platform, WebPlatformState>> = {};
  for (const platform of tracked) {
    const pState = listing.platforms[platform];
    if (!pState) continue;
    platforms[platform] =
      pState.status === 'draft'
        ? { ...pState, appUrl: draftAppUrl(platform, pState.url, pState.platformItemId) }
        : { ...pState };
  }
  return {
    id: listing.id,
    note: listing.note,
    photos: listing.photos.map((filePath, idx) => {
      const filename = path.basename(filePath);
      return {
        index: idx + 1,
        filename,
        url: `/api/listings/${encodeURIComponent(listing.id)}/photos/${encodeURIComponent(filename)}`,
      };
    }),
    draft: listing.draft,
    ...(listing.comp ? { comp: listing.comp } : {}),
    status: listing.status,
    stage: listingStage(listing),
    open: isOpen(listing),
    mode: listing.mode,
    ...(listing.initialWeight ? { initialWeight: listing.initialWeight } : {}),
    ...(listing.initialDimensions ? { initialDimensions: listing.initialDimensions } : {}),
    ...(listing.cancelRequested ? { cancelRequested: true } : {}),
    ...(listing.importFrom ? { importFrom: listing.importFrom } : {}),
    trackedPlatforms: tracked,
    managedPlatforms: managed,
    platforms,
    ...(listing.soldOn ? { soldOn: listing.soldOn } : {}),
    ...(listing.soldAt ? { soldAt: listing.soldAt } : {}),
    delistedFrom: listing.delistedFrom,
    createdAt: listing.createdAt,
    updatedAt: listing.updatedAt,
  };
}

export class WebServer {
  readonly #options: WebServerOptions;
  readonly #auth: AuthManager;
  readonly #log: Logger;
  readonly #server: Server | HttpsServer;
  readonly #httpsServer: HttpsServer | null;
  readonly #sseClients = new Set<ServerResponse>();
  readonly #unsubscribers: (() => void)[] = [];
  readonly #publicDir: string;
  readonly #iconFile: string;
  #uiVersion: string;
  #assets: UiBundle['assets'];
  #heartbeat: NodeJS.Timeout | undefined;
  #listeningPort: number;

  constructor(options: WebServerOptions) {
    this.#options = options;
    this.#listeningPort = options.port;
    this.#log = options.log ?? (() => {});
    this.#auth =
      options.auth ??
      new AuthManager({
        password: options.password,
        secretFile: path.join(options.dataDir, '.web-session-secret'),
      });
    this.#publicDir = options.publicDir ?? PUBLIC_DIR;
    this.#iconFile = options.iconFile ?? path.join(PROJECT_ROOT, 'assets', 'icon.svg');
    const initialUi = this.#loadUiBundle();
    this.#uiVersion = initialUi.version;
    this.#assets = initialUi.assets;
    const onRequest = (req: IncomingMessage, res: ServerResponse) => {
      void this.#handleRequest(req, res).catch((error: unknown) => {
        if (error instanceof HttpError) {
          this.#sendJson(res, error.status, { error: error.message });
        } else {
          this.#log(`web error: ${error instanceof Error ? error.message : String(error)}`);
          if (!res.headersSent) this.#sendJson(res, 500, { error: 'Internal server error.' });
        }
      });
    };
    if (options.tls) {
      const cert = readFileSync(options.tls.certFile);
      const key = readFileSync(options.tls.keyFile);
      const httpsServer = createHttpsServer({ cert, key }, onRequest);
      this.#server = httpsServer;
      this.#httpsServer = httpsServer;
    } else {
      this.#server = createServer(onRequest);
      this.#httpsServer = null;
    }

    this.#unsubscribers.push(
      options.store.subscribe(() => {
        this.#broadcast('listings', { listings: this.#serializedListings() });
      }),
      options.activity.subscribe((entry) => {
        this.#broadcast('activity', entry);
      }),
      options.queue.subscribe((queueSize) => {
        this.#broadcast('queue', { queueSize });
      }),
    );
  }

  get port(): number {
    return this.#listeningPort;
  }

  get tlsEnabled(): boolean {
    return this.#httpsServer !== null;
  }

  get urls(): { local: string; lan: string[]; tls?: string } {
    return discoverUrls(
      this.#options.host,
      this.#listeningPort,
      this.#options.tls ? { scheme: 'https', tlsHost: this.#options.tls.host } : undefined,
    );
  }

  get uiVersion(): string {
    return this.#uiVersion;
  }

  #loadUiBundle(): UiBundle {
    const rawAssets = {
      html: readFileSync(path.join(this.#publicDir, 'index.html'), 'utf8'),
      css: readFileSync(path.join(this.#publicDir, 'styles.css'), 'utf8'),
      js: readFileSync(path.join(this.#publicDir, 'app.js'), 'utf8'),
      manifest: readFileSync(path.join(this.#publicDir, 'manifest.webmanifest'), 'utf8'),
      icon: readFileSync(this.#iconFile, 'utf8'),
    };
    const version = computeUiVersion(rawAssets);
    return {
      version,
      assets: {
        ...rawAssets,
        html: injectUiVersionIntoHtml(rawAssets.html, version),
      },
    };
  }

  reloadUi(): { ok: boolean; changed: boolean; uiVersion: string } {
    let next: UiBundle;
    try {
      next = this.#loadUiBundle();
    } catch (error) {
      this.#log(`Web UI reload failed (keeping existing assets): ${error instanceof Error ? error.message : String(error)}`);
      return { ok: false, changed: false, uiVersion: this.#uiVersion };
    }
    const previous = this.#uiVersion;
    const changed = next.version !== previous;
    this.#assets = next.assets;
    this.#uiVersion = next.version;
    if (changed) {
      this.#log(`Web UI assets reloaded (${previous} -> ${next.version}).`);
      this.#broadcast('ui_version', { uiVersion: next.version });
    } else {
      this.#log(`Web UI assets unchanged (${next.version}).`);
    }
    return { ok: true, changed, uiVersion: next.version };
  }

  reloadTls(): boolean {
    if (!this.#options.tls || !this.#httpsServer) return false;
    try {
      const cert = readFileSync(this.#options.tls.certFile);
      const key = readFileSync(this.#options.tls.keyFile);
      this.#httpsServer.setSecureContext({ cert, key });
      this.#log('TLS certificate reloaded.');
      return true;
    } catch (error) {
      this.#log(`TLS reload failed (keeping existing certificate): ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  get authEnabled(): boolean {
    return this.#auth.enabled;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.#server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.#server.off('error', onError);
        const addr = this.#server.address() as AddressInfo | null;
        if (addr) this.#listeningPort = addr.port;
        resolve();
      };
      this.#server.once('error', onError);
      this.#server.once('listening', onListening);
      this.#server.listen(this.#options.port, this.#options.host);
    });
    const interval = this.#options.heartbeatMs ?? SSE_HEARTBEAT_MS;
    if (interval > 0) {
      this.#heartbeat = setInterval(() => {
        for (const client of [...this.#sseClients]) {
          try {
            client.write(': ping\n\n');
          } catch {
            this.#sseClients.delete(client);
          }
        }
      }, interval);
      this.#heartbeat.unref();
    }
  }

  async stop(): Promise<void> {
    clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
    for (const client of [...this.#sseClients]) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.#sseClients.clear();
    if (!this.#server.listening) return;
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
    });
  }

  #serializedListings(): WebListing[] {
    const platforms = this.#options.app.platforms;
    return this.#options.store
      .all()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((listing) => serializeListing(listing, platforms));
  }

  #snapshot(): WebStateSnapshot {
    const app = this.#options.app;
    return {
      uiVersion: this.#uiVersion,
      config: {
        platforms: [...app.platforms],
        allPlatforms: ALL_PLATFORMS.map((id) => {
          const spec = getPlatform(id);
          return {
            id,
            name: PLATFORM_NAMES[id],
            maxPhotos: spec.maxPhotos,
            appName: spec.app.name,
            draftLabel: spec.app.draftLabel,
            androidPackage: spec.app.androidPackage,
          };
        }),
        publishMode: app.publishMode,
        dryRun: app.dryRun,
        saleCheckIntervalMinutes: app.saleCheckIntervalMinutes,
        saleCheckTimes: app.saleCheckTimes ?? [],
        statusSyncIntervalMinutes: app.statusSyncIntervalMinutes,
        gmailEnabled: this.#options.gmailEnabled,
        authEnabled: this.#auth.enabled,
        conditions: CONDITIONS,
        shippingTiers: SHIPPING_TIERS,
      },
      listings: this.#serializedListings(),
      queueSize: this.#options.queue.size,
      activity: this.#options.activity.all(),
    };
  }

  #broadcast(event: string, data: unknown): void {
    if (this.#sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of [...this.#sseClients]) {
      try {
        client.write(payload);
      } catch {
        this.#sseClients.delete(client);
      }
    }
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.#setSecurityHeaders(res);
    const method = (req.method ?? 'GET').toUpperCase();
    const scheme = this.#httpsServer ? 'https' : 'http';
    const url = new URL(req.url ?? '/', `${scheme}://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    // Static PWA shell (contains zero listing/config secrets)
    if (method === 'GET' || method === 'HEAD') {
      if (pathname === '/' || pathname === '/index.html') {
        return this.#sendStatic(res, method, 'text/html; charset=utf-8', this.#assets.html, 'no-cache');
      }
      if (pathname === '/styles.css') {
        return this.#sendStatic(res, method, 'text/css; charset=utf-8', this.#assets.css, 'no-cache');
      }
      if (pathname === '/app.js') {
        return this.#sendStatic(res, method, 'text/javascript; charset=utf-8', this.#assets.js, 'no-cache');
      }
      if (pathname === '/manifest.webmanifest') {
        return this.#sendStatic(res, method, 'application/manifest+json; charset=utf-8', this.#assets.manifest, 'public, max-age=3600');
      }
      if (pathname === '/icon.svg' || pathname === '/apple-touch-icon.svg') {
        return this.#sendStatic(res, method, 'image/svg+xml', this.#assets.icon, 'public, max-age=86400');
      }
    }

    // Mutating requests must satisfy Origin check when Origin header is present
    if (method !== 'GET' && method !== 'HEAD' && !isOriginAllowed(req)) {
      return this.#sendJson(res, 403, { error: 'Cross-origin request rejected.' });
    }

    // Auth endpoints
    if (pathname === '/api/auth/status' && method === 'GET') {
      return this.#sendJson(res, 200, {
        authRequired: this.#auth.enabled,
        authenticated: this.#auth.isAuthenticated(req),
      });
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await readJsonBody(req);
      const password = typeof body['password'] === 'string' ? body['password'] : '';
      const result = this.#auth.login(req, password);
      if (!result.ok) {
        if (result.status === 429) res.setHeader('Retry-After', String(result.retryAfterSeconds));
        return this.#sendJson(res, result.status, { error: result.error });
      }
      if (result.cookie) res.setHeader('Set-Cookie', result.cookie);
      return this.#sendJson(res, 200, { authenticated: true });
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', this.#auth.logoutCookie(req));
      return this.#sendJson(res, 200, { authenticated: !this.#auth.enabled });
    }

    // All remaining /api/* routes require authentication when WEB_PASSWORD is set
    if (pathname.startsWith('/api/')) {
      if (!this.#auth.isAuthenticated(req)) {
        return this.#sendJson(res, 401, { error: 'Authentication required.' });
      }
      return this.#handleApi(req, res, method, pathname, url);
    }

    this.#sendJson(res, 404, { error: 'Not found.' });
  }

  async #handleApi(req: IncomingMessage, res: ServerResponse, method: string, pathname: string, url: URL): Promise<void> {
    if (pathname === '/api/state' && method === 'GET') {
      return this.#sendJson(res, 200, this.#snapshot());
    }

    if (pathname === '/api/events' && method === 'GET') {
      return this.#handleSse(req, res);
    }

    if (pathname === '/api/sales/check' && method === 'POST') {
      this.#options.app.checkSalesNow();
      return this.#sendJson(res, 202, { ok: true });
    }

    if (pathname === '/api/sync' && method === 'POST') {
      this.#options.app.syncStatusNow();
      return this.#sendJson(res, 202, { ok: true });
    }

    if (pathname === '/api/listings' && method === 'GET') {
      const query = url.searchParams.get('q') ?? '';
      const listings = filterListingsByQuery(this.#serializedListings(), query);
      return this.#sendJson(res, 200, { listings });
    }

    if (pathname === '/api/listings' && method === 'POST') {
      const { fields, photos } = await parseMultipartUpload(req, this.#options.uploadLimits);
      if (photos.length === 0) throw new HttpError(400, 'Select at least one photo.');
      const note = fields['note'] ?? '';
      const platforms = parseRequestedPlatforms(fields['platforms']);
      const shipping = parseRequestShipping(fields);
      const listing = await this.#options.app.createListingFromPhotos(photos, note, platforms, shipping);
      return this.#sendJson(res, 201, { listing: serializeListing(listing, this.#options.app.platforms) });
    }

    if (pathname === '/api/listings/import' && method === 'POST') {
      const contentType = (req.headers['content-type'] ?? '').toLowerCase();
      let text = '';
      let photos: Awaited<ReturnType<typeof parseMultipartUpload>>['photos'] = [];
      let targets: Platform[] | undefined;
      let mode: PublishMode | undefined;
      let review: boolean | undefined;
      let shipping: { weight?: PackageWeight; dimensions?: PackageDimensions } | undefined;
      if (contentType.startsWith('multipart/form-data')) {
        const parsed = await parseMultipartUpload(req, this.#options.uploadLimits);
        text = parsed.fields['text'] ?? parsed.fields['url'] ?? '';
        photos = parsed.photos;
        targets = parseRequestedPlatforms(parsed.fields['targets'] ?? parsed.fields['platforms']);
        mode = parseRequestedMode(parsed.fields['mode']);
        review = parseRequestedBool(parsed.fields['review']);
        shipping = parseRequestShipping(parsed.fields);
      } else {
        const body = await readJsonBody(req);
        text = typeof body['text'] === 'string' ? body['text'] : typeof body['url'] === 'string' ? body['url'] : '';
        targets = parseRequestedPlatforms(body['targets'] ?? body['platforms']);
        mode = parseRequestedMode(body['mode']);
        review = parseRequestedBool(body['review']);
        shipping = parseRequestShipping(body);
      }
      const importOptions =
        targets !== undefined ||
        mode !== undefined ||
        review !== undefined ||
        shipping?.weight !== undefined ||
        shipping?.dimensions !== undefined
          ? {
              ...(targets ? { targets } : {}),
              ...(mode ? { mode } : {}),
              ...(review !== undefined ? { review } : {}),
              ...(shipping?.weight ? { weight: shipping.weight } : {}),
              ...(shipping?.dimensions ? { dimensions: shipping.dimensions } : {}),
            }
          : undefined;
      const outcome = await this.#options.app.createListingFromLink(text, photos, importOptions);
      if (outcome.error) throw new HttpError(400, outcome.error);
      if (!outcome.listing) throw new HttpError(500, 'Could not create listing.');
      return this.#sendJson(res, outcome.duplicate ? 200 : 201, {
        listing: serializeListing(outcome.listing, this.#options.app.platforms),
        ...(outcome.duplicate ? { duplicate: true } : {}),
      });
    }

    // /api/listings/:id/photos/:filename
    const photoMatch = /^\/api\/listings\/([^/]+)\/photos\/([^/]+)$/.exec(pathname);
    if (photoMatch && (method === 'GET' || method === 'HEAD')) {
      const listingId = safeDecode(photoMatch[1]!);
      const filename = safeDecode(photoMatch[2]!);
      return this.#servePhoto(res, method, listingId, filename);
    }

    // /api/listings/:id/photos/order
    const photoOrderMatch = /^\/api\/listings\/([^/]+)\/photos\/order$/.exec(pathname);
    if (photoOrderMatch && method === 'PUT') {
      const listingId = safeDecode(photoOrderMatch[1]!);
      const body = await readJsonBody(req);
      const order = body['order'];
      if (!Array.isArray(order) || !order.every((item): item is string => typeof item === 'string')) {
        throw new HttpError(400, 'order must be an array of photo filenames.');
      }
      const outcome = await this.#options.app.reorderListingPhotos(listingId, order);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/photos
    const addPhotosMatch = /^\/api\/listings\/([^/]+)\/photos$/.exec(pathname);
    if (addPhotosMatch && method === 'POST') {
      const listingId = safeDecode(addPhotosMatch[1]!);
      const { fields, photos } = await parseMultipartUpload(req, this.#options.uploadLimits);
      if (photos.length === 0) throw new HttpError(400, 'Select at least one photo.');
      const outcome = await this.#options.app.addListingPhotos(listingId, photos, fields['text'] ?? fields['note'] ?? '');
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/draft
    const draftMatch = /^\/api\/listings\/([^/]+)\/draft$/.exec(pathname);
    if (draftMatch && method === 'PATCH') {
      const listingId = safeDecode(draftMatch[1]!);
      const body = await readJsonBody(req);
      const outcome = await this.#options.app.updateDraft(listingId, body as DraftPatch);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/publish
    const publishMatch = /^\/api\/listings\/([^/]+)\/publish$/.exec(pathname);
    if (publishMatch && method === 'POST') {
      const listingId = safeDecode(publishMatch[1]!);
      const body = await readJsonBody(req);
      const platforms =
        body['platforms'] === undefined
          ? undefined
          : parseRequestedPlatforms(body['platforms'], true);
      const mode = parseRequestedMode(body['mode']);
      const outcome = await this.#options.app.publishListing(listingId, {
        ...(platforms !== undefined ? { platforms } : {}),
        ...(mode !== undefined ? { mode } : {}),
      });
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(res, 200, {
        listing: outcome.listing ? serializeListing(outcome.listing, this.#options.app.platforms) : null,
      });
    }

    // /api/listings/:id/command
    const commandMatch = /^\/api\/listings\/([^/]+)\/command$/.exec(pathname);
    if (commandMatch && method === 'POST') {
      const listingId = safeDecode(commandMatch[1]!);
      const body = await readJsonBody(req);
      const text = typeof body['text'] === 'string' ? body['text'] : '';
      const outcome = await this.#options.app.runListingCommand(listingId, text);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(res, 200, {
        listing: outcome.listing ? serializeListing(outcome.listing, this.#options.app.platforms) : null,
      });
    }

    // /api/listings/:id
    const detailMatch = /^\/api\/listings\/([^/]+)$/.exec(pathname);
    if (detailMatch && method === 'GET') {
      const listingId = safeDecode(detailMatch[1]!);
      const listing = this.#options.store.get(listingId);
      if (!listing) throw new HttpError(404, 'Listing not found.');
      return this.#sendJson(res, 200, {
        listing: serializeListing(listing, this.#options.app.platforms),
        activity: this.#options.activity.forListing(listing.id),
      });
    }
    if (detailMatch && method === 'DELETE') {
      const listingId = safeDecode(detailMatch[1]!);
      const outcome = await this.#options.app.deleteListing(listingId);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      if (this.#options.activity.removeListing(listingId)) {
        this.#broadcast('activity_sync', { activity: this.#options.activity.all() });
      }
      return this.#sendJson(res, 200, { deleted: true, id: listingId });
    }

    this.#sendJson(res, 404, { error: 'Not found.' });
  }

  #handleSse(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    this.#sseClients.add(res);
    res.write(`event: state\ndata: ${JSON.stringify(this.#snapshot())}\n\n`);
    const cleanup = () => {
      this.#sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  async #servePhoto(res: ServerResponse, method: string, listingId: string, filename: string): Promise<void> {
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
      throw new HttpError(400, 'Invalid photo filename.');
    }
    const listing = this.#options.store.get(listingId);
    if (!listing) throw new HttpError(404, 'Listing not found.');
    const matched = listing.photos.find((candidate) => path.basename(candidate) === filename);
    if (!matched) throw new HttpError(404, 'Photo not found.');

    const listingDir = path.resolve(this.#options.dataDir, 'photos', listing.id);
    const resolved = path.resolve(matched);
    if (!resolved.startsWith(`${listingDir}${path.sep}`)) {
      throw new HttpError(403, 'Photo path is outside listing storage.');
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = SAFE_PHOTO_MIME[ext];
    if (!mime) throw new HttpError(415, 'Unsupported photo file type.');

    let data: Buffer;
    try {
      data = await readFile(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Photo file missing on disk.');
      throw error;
    }
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': String(data.length),
      'Cache-Control': 'private, max-age=3600',
    });
    if (method === 'HEAD') res.end();
    else res.end(data);
  }

  #setSecurityHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
  }

  #sendStatic(res: ServerResponse, method: string, contentType: string, content: string, cacheControl: string): void {
    const body = Buffer.from(content, 'utf8');
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      'Cache-Control': cacheControl,
    });
    if (method === 'HEAD') res.end();
    else res.end(body);
  }

  #sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
    });
    res.end(body);
  }
}

function parseRequestedPlatforms(raw: unknown, allowEmpty = false): Platform[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (Array.isArray(raw)) {
    const out: Platform[] = [];
    const invalid: string[] = [];
    for (const item of raw) {
      const value = typeof item === 'string' ? item.trim().toLowerCase() : String(item);
      if (isPlatform(value)) {
        if (!out.includes(value)) out.push(value);
      } else {
        invalid.push(value);
      }
    }
    if (invalid.length > 0) throw new HttpError(400, `Unknown site(s): ${invalid.join(', ')}.`);
    if (out.length === 0) return allowEmpty ? [] : undefined;
    return out;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return allowEmpty ? [] : undefined;
    const parsed = parsePlatformList(trimmed);
    if (parsed.invalid.length > 0) throw new HttpError(400, `Unknown site(s): ${parsed.invalid.join(', ')}.`);
    if (parsed.platforms.length === 0) return allowEmpty ? [] : undefined;
    return parsed.platforms;
  }
  throw new HttpError(400, 'platforms must be a list of site names.');
}

function parseRequestedMode(raw: unknown): PublishMode | undefined {
  if (raw === undefined || raw === null || raw === '' || raw === 'default') return undefined;
  if (raw === 'draft' || raw === 'live') return raw;
  throw new HttpError(400, 'mode must be "draft" or "live".');
}

function parseRequestedBool(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'boolean') return raw;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new HttpError(400, 'Invalid boolean value.');
}

function isBlankValue(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

function parseRequestShipping(raw: Record<string, unknown>): { weight?: PackageWeight; dimensions?: PackageDimensions } | undefined {
  let weight: PackageWeight | undefined;
  let dimensions: PackageDimensions | undefined;

  if (raw['weight'] !== undefined && raw['weight'] !== null && raw['weight'] !== '') {
    const parsed = parseWeight(raw['weight']);
    if (!parsed) throw new HttpError(400, 'Weight must be greater than 0 (up to 150 lb).');
    weight = parsed;
  } else if (!isBlankValue(raw['weightLbs']) || !isBlankValue(raw['weightOz'])) {
    const parsed = parseWeight({ lbs: raw['weightLbs'], oz: raw['weightOz'] });
    if (!parsed) throw new HttpError(400, 'Weight must be greater than 0 (up to 150 lb).');
    weight = parsed;
  }

  if (raw['dimensions'] !== undefined && raw['dimensions'] !== null && raw['dimensions'] !== '') {
    const parsed = parseDimensions(raw['dimensions']);
    if (!parsed) throw new HttpError(400, 'Enter length, width, and height above 0 (in inches).');
    dimensions = parsed;
  } else if (!isBlankValue(raw['dimLength']) || !isBlankValue(raw['dimWidth']) || !isBlankValue(raw['dimHeight'])) {
    const parsed = parseDimensions({
      length: raw['dimLength'],
      width: raw['dimWidth'],
      height: raw['dimHeight'],
    });
    if (!parsed) throw new HttpError(400, 'Enter length, width, and height above 0 (in inches).');
    dimensions = parsed;
  }

  if (!weight && !dimensions) return undefined;
  return { ...(weight ? { weight } : {}), ...(dimensions ? { dimensions } : {}) };
}

function computeUiVersion(assets: { html: string; css: string; js: string; manifest: string; icon: string }): string {
  const hash = createHash('sha256');
  hash.update('html\0').update(assets.html).update('\0');
  hash.update('css\0').update(assets.css).update('\0');
  hash.update('js\0').update(assets.js).update('\0');
  hash.update('manifest\0').update(assets.manifest).update('\0');
  hash.update('icon\0').update(assets.icon);
  return hash.digest('hex').slice(0, 12);
}

function injectUiVersionIntoHtml(html: string, version: string): string {
  const metaTag = `<meta name="ui-version" content="${version}">`;
  let out = html.includes('</head>') ? html.replace('</head>', `  ${metaTag}\n</head>`) : `${metaTag}\n${html}`;
  out = out.replace('href="/styles.css"', `href="/styles.css?v=${version}"`);
  out = out.replace('src="/app.js"', `src="/app.js?v=${version}"`);
  return out;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URL encoding.');
  }
}
