import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as HttpsServer } from 'node:https';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import type { App, DraftPatch, StoragePatch } from '../app.ts';
import { PROJECT_ROOT } from '../config.ts';
import { parseQuantity } from '../draft.ts';
import { isOpen, listingStage } from '../messages.ts';
import { ensurePhotoThumbnail } from '../photos.ts';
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
  Listing,
  Logger,
  PackageDimensions,
  PackageWeight,
  Platform,
  PublishMode,
} from '../types.ts';
import { draftAppUrl } from '../urls.ts';
import { MAX_VIDEOS_PER_LISTING } from '../videos.ts';
import type { ActivityLog } from './activity.ts';
import { AuthManager, isOriginAllowed } from './auth.ts';
import type { WebPushManager } from './push.ts';
import { filterListingsByQuery } from './search.ts';
import type {
  WebAlert,
  WebListing,
  WebPlatformState,
  WebStateSnapshot,
  WebStorageLocation,
  WebStoragePhoto,
} from './types.ts';
import { HttpError, parseMultipartUpload, readJsonBody } from './uploads.ts';
import type { MultipartLimits } from './uploads.ts';

export type {
  WebAlert,
  WebListing,
  WebPhoto,
  WebPlatformState,
  WebStateSnapshot,
  WebStorageLocation,
  WebStoragePhoto,
  WebVideo,
} from './types.ts';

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

const SAFE_VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.3gp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
};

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
  webPush?: WebPushManager;
  app: App;
  store: ListingStore;
  queue: JobQueue;
  activity: ActivityLog;
  log?: Logger;
  auth?: AuthManager;
  uploadLimits?: MultipartLimits;
  heartbeatMs?: number;
}

interface PreparedAsset {
  raw: Buffer;
  gzip: Buffer | null;
  br: Buffer | null;
  etagBase: string;
}

interface UiBundle {
  version: string;
  assets: {
    html: PreparedAsset;
    css: PreparedAsset;
    js: PreparedAsset;
    manifest: PreparedAsset;
    icon: PreparedAsset;
    offlineHtml: PreparedAsset | null;
    sw: PreparedAsset | null;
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
  let storage: WebStorageLocation | undefined;
  if (listing.storage) {
    let storagePhoto: WebStoragePhoto | undefined;
    if (listing.storage.photo) {
      const filename = path.basename(listing.storage.photo);
      const url = `/api/listings/${encodeURIComponent(listing.id)}/storage/photo/${encodeURIComponent(filename)}`;
      storagePhoto = {
        filename,
        url,
        thumbUrl: `${url}?size=thumb`,
      };
    }
    storage = {
      ...(listing.storage.description ? { description: listing.storage.description } : {}),
      ...(storagePhoto ? { photo: storagePhoto } : {}),
      updatedAt: listing.storage.updatedAt,
    };
  }
  return {
    id: listing.id,
    note: listing.note,
    photos: listing.photos.map((filePath, idx) => {
      const filename = path.basename(filePath);
      const url = `/api/listings/${encodeURIComponent(listing.id)}/photos/${encodeURIComponent(filename)}`;
      return {
        index: idx + 1,
        filename,
        url,
        thumbUrl: `${url}?size=thumb`,
      };
    }),
    videos: (listing.videos ?? []).map((filePath, idx) => {
      const filename = path.basename(filePath);
      const ext = path.extname(filename).toLowerCase();
      return {
        index: idx + 1,
        filename,
        url: `/api/listings/${encodeURIComponent(listing.id)}/videos/${encodeURIComponent(filename)}`,
        contentType: SAFE_VIDEO_MIME[ext] ?? 'video/mp4',
      };
    }),
    draft: listing.draft,
    ...(listing.comp ? { comp: listing.comp } : {}),
    ...(storage ? { storage } : {}),
    status: listing.status,
    stage: listingStage(listing),
    open: isOpen(listing),
    mode: listing.mode,
    ...(listing.initialWeight ? { initialWeight: listing.initialWeight } : {}),
    ...(listing.initialDimensions ? { initialDimensions: listing.initialDimensions } : {}),
    ...(listing.initialQuantity ? { initialQuantity: listing.initialQuantity } : {}),
    ...(listing.cancelRequested ? { cancelRequested: true } : {}),
    ...(listing.importFrom ? { importFrom: listing.importFrom } : {}),
    ...(listing.templateFrom ? { templateFrom: listing.templateFrom } : {}),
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
  #stateRev = 0;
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
          if (!res.headersSent) this.#sendJson(req, res, error.status, { error: error.message });
        } else {
          this.#log(`web error: ${error instanceof Error ? error.message : String(error)}`);
          if (!res.headersSent) this.#sendJson(req, res, 500, { error: 'Internal server error.' });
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
        this.#stateRev += 1;
        this.#broadcast('listings', { listings: this.#serializedListings(), alerts: this.#serializedAlerts() });
      }),
      options.activity.subscribe((entry) => {
        this.#stateRev += 1;
        this.#broadcast('activity', entry);
      }),
      options.queue.subscribe((queueSize) => {
        this.#stateRev += 1;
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
    const offlinePath = path.join(this.#publicDir, 'offline.html');
    const swPath = path.join(this.#publicDir, 'sw.js');
    const rawAssets = {
      html: readFileSync(path.join(this.#publicDir, 'index.html'), 'utf8'),
      css: readFileSync(path.join(this.#publicDir, 'styles.css'), 'utf8'),
      js: readFileSync(path.join(this.#publicDir, 'app.js'), 'utf8'),
      manifest: readFileSync(path.join(this.#publicDir, 'manifest.webmanifest'), 'utf8'),
      icon: readFileSync(this.#iconFile, 'utf8'),
      offlineHtml: existsSync(offlinePath) ? readFileSync(offlinePath, 'utf8') : undefined,
      sw: existsSync(swPath) ? readFileSync(swPath, 'utf8') : undefined,
    };
    const version = computeUiVersion(rawAssets);
    return {
      version,
      assets: {
        html: prepareStaticAsset(injectUiVersionIntoHtml(rawAssets.html, version)),
        css: prepareStaticAsset(rawAssets.css),
        js: prepareStaticAsset(rawAssets.js),
        manifest: prepareStaticAsset(rawAssets.manifest),
        icon: prepareStaticAsset(rawAssets.icon),
        offlineHtml: rawAssets.offlineHtml !== undefined ? prepareStaticAsset(rawAssets.offlineHtml) : null,
        sw: rawAssets.sw !== undefined ? prepareStaticAsset(rawAssets.sw) : null,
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
      this.#stateRev += 1;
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

  #serializedAlerts(): WebAlert[] {
    const grouped = new Map<Platform, { scopes: string[]; at: string; detail?: string }>();
    let gmailAlert: WebAlert | undefined;
    const scopeLabels: Record<string, string> = {
      check: 'sale check',
      'active-check': 'active listings',
      'sync-check': 'status sync',
    };
    const scopeOrder = ['sale check', 'active listings', 'status sync'];

    for (const alert of this.#options.store.activeAlerts()) {
      if (alert.key === 'gmail:fatal') {
        gmailAlert = {
          id: 'gmail:fatal',
          kind: 'gmail',
          title: 'Gmail sale-email watch stopped',
          ...(alert.detail ? { detail: alert.detail } : {}),
          at: alert.at,
        };
        continue;
      }
      const sep = alert.key.indexOf(':');
      if (sep <= 0) continue;
      const prefix = alert.key.slice(0, sep);
      const target = alert.key.slice(sep + 1);
      const scope = scopeLabels[prefix];
      if (!scope || !isPlatform(target)) continue;
      const existing = grouped.get(target);
      if (existing) {
        if (!existing.scopes.includes(scope)) existing.scopes.push(scope);
        if (alert.at < existing.at) existing.at = alert.at;
        if (!existing.detail && alert.detail) existing.detail = alert.detail;
      } else {
        grouped.set(target, { scopes: [scope], at: alert.at, ...(alert.detail ? { detail: alert.detail } : {}) });
      }
    }

    const out: WebAlert[] = [];
    for (const [platform, info] of grouped) {
      info.scopes.sort((a, b) => scopeOrder.indexOf(a) - scopeOrder.indexOf(b));
      out.push({
        id: `platform:${platform}`,
        kind: 'platform',
        platform,
        scopes: info.scopes,
        title: `${PLATFORM_NAMES[platform]} needs attention (${info.scopes.join(', ')})`,
        ...(info.detail ? { detail: info.detail } : {}),
        at: info.at,
      });
    }
    if (gmailAlert) out.push(gmailAlert);
    return out;
  }

  #snapshot(): WebStateSnapshot {
    const app = this.#options.app;
    return {
      uiVersion: this.#uiVersion,
      stateRev: this.#stateRev,
      config: {
        platforms: [...app.platforms],
        allPlatforms: ALL_PLATFORMS.map((id) => {
          const spec = getPlatform(id);
          return {
            id,
            name: PLATFORM_NAMES[id],
            maxPhotos: spec.maxPhotos,
            maxVideos: spec.maxVideos,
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
        pruneLiveVideosDays: app.pruneLiveVideosDays,
        maxVideosPerListing: MAX_VIDEOS_PER_LISTING,
        gmailEnabled: this.#options.gmailEnabled,
        authEnabled: this.#auth.enabled,
        ...(this.#options.webPush ? { webPushPublicKey: this.#options.webPush.publicKey } : {}),
        conditions: CONDITIONS,
        shippingTiers: SHIPPING_TIERS,
      },
      listings: this.#serializedListings(),
      alerts: this.#serializedAlerts(),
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
        return this.#sendStatic(req, res, method, 'text/html; charset=utf-8', this.#assets.html, 'no-cache');
      }
      if (pathname === '/styles.css') {
        const cache = url.searchParams.get('v') === this.#uiVersion ? 'public, max-age=31536000, immutable' : 'no-cache';
        return this.#sendStatic(req, res, method, 'text/css; charset=utf-8', this.#assets.css, cache);
      }
      if (pathname === '/app.js') {
        const cache = url.searchParams.get('v') === this.#uiVersion ? 'public, max-age=31536000, immutable' : 'no-cache';
        return this.#sendStatic(req, res, method, 'text/javascript; charset=utf-8', this.#assets.js, cache);
      }
      if (pathname === '/manifest.webmanifest') {
        return this.#sendStatic(req, res, method, 'application/manifest+json; charset=utf-8', this.#assets.manifest, 'public, max-age=3600');
      }
      if (pathname === '/icon.svg' || pathname === '/apple-touch-icon.svg') {
        return this.#sendStatic(req, res, method, 'image/svg+xml', this.#assets.icon, 'public, max-age=86400');
      }
      if (pathname === '/offline.html' && this.#assets.offlineHtml) {
        return this.#sendStatic(req, res, method, 'text/html; charset=utf-8', this.#assets.offlineHtml, 'no-cache');
      }
      if (pathname === '/sw.js' && this.#assets.sw) {
        res.setHeader('Service-Worker-Allowed', '/');
        return this.#sendStatic(req, res, method, 'text/javascript; charset=utf-8', this.#assets.sw, 'no-cache');
      }
    }

    // Mutating requests must satisfy Origin check when Origin header is present
    if (method !== 'GET' && method !== 'HEAD' && !isOriginAllowed(req)) {
      return this.#sendJson(req, res, 403, { error: 'Cross-origin request rejected.' });
    }

    // Auth endpoints
    if (pathname === '/api/auth/status' && method === 'GET') {
      return this.#sendJson(req, res, 200, {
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
        return this.#sendJson(req, res, result.status, { error: result.error });
      }
      if (result.cookie) res.setHeader('Set-Cookie', result.cookie);
      return this.#sendJson(req, res, 200, { authenticated: true });
    }
    if (pathname === '/api/auth/logout' && method === 'POST') {
      res.setHeader('Set-Cookie', this.#auth.logoutCookie(req));
      return this.#sendJson(req, res, 200, { authenticated: !this.#auth.enabled });
    }

    // All remaining /api/* routes require authentication when WEB_PASSWORD is set
    if (pathname.startsWith('/api/')) {
      if (!this.#auth.isAuthenticated(req)) {
        return this.#sendJson(req, res, 401, { error: 'Authentication required.' });
      }
      return this.#handleApi(req, res, method, pathname, url);
    }

    this.#sendJson(req, res, 404, { error: 'Not found.' });
  }

  async #handleApi(req: IncomingMessage, res: ServerResponse, method: string, pathname: string, url: URL): Promise<void> {
    if (pathname === '/api/state' && method === 'GET') {
      return this.#sendJson(req, res, 200, this.#snapshot());
    }

    if (pathname === '/api/events' && method === 'GET') {
      return this.#handleSse(req, res, url);
    }

    if (pathname === '/api/sales/check' && method === 'POST') {
      this.#options.app.checkSalesNow();
      return this.#sendJson(req, res, 202, { ok: true });
    }

    if (pathname === '/api/sync' && method === 'POST') {
      this.#options.app.syncStatusNow();
      return this.#sendJson(req, res, 202, { ok: true });
    }

    if (pathname === '/api/push/subscribe' && method === 'POST') {
      if (!this.#options.webPush) throw new HttpError(503, 'Web push is not enabled on this server.');
      const body = await readJsonBody(req);
      const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined;
      try {
        const count = await this.#options.webPush.subscribe(body, userAgent);
        return this.#sendJson(req, res, 200, { ok: true, count });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : 'Invalid push subscription.');
      }
    }

    if (pathname === '/api/push/unsubscribe' && method === 'POST') {
      if (!this.#options.webPush) throw new HttpError(503, 'Web push is not enabled on this server.');
      const body = await readJsonBody(req);
      const endpoint = typeof body['endpoint'] === 'string' ? body['endpoint'].trim() : '';
      if (!endpoint) throw new HttpError(400, 'endpoint is required.');
      const count = await this.#options.webPush.unsubscribe(endpoint);
      return this.#sendJson(req, res, 200, { ok: true, count });
    }

    if (pathname === '/api/push/test' && method === 'POST') {
      if (!this.#options.webPush) throw new HttpError(503, 'Web push is not enabled on this server.');
      const body = await readJsonBody(req);
      const endpoint = typeof body['endpoint'] === 'string' && body['endpoint'].trim() ? body['endpoint'].trim() : undefined;
      const result = await this.#options.webPush.sendTest(endpoint);
      if (result.sent === 0 && result.failed === 0 && result.removed === 0) {
        throw new HttpError(404, 'No active push subscription found for this device.');
      }
      return this.#sendJson(req, res, 200, { ok: result.sent > 0, ...result });
    }

    if (pathname === '/api/listings' && method === 'GET') {
      const query = url.searchParams.get('q') ?? '';
      const listings = filterListingsByQuery(this.#serializedListings(), query);
      return this.#sendJson(req, res, 200, { listings });
    }

    if (pathname === '/api/listings' && method === 'POST') {
      const { fields, photos, videos } = await parseMultipartUpload(req, this.#options.uploadLimits);
      if (photos.length === 0) throw new HttpError(400, 'Select at least one photo.');
      const note = fields['note'] ?? '';
      const platforms = parseRequestedPlatforms(fields['platforms']);
      const shipping = parseRequestShipping(fields);
      const quantity = parseRequestQuantity(fields);
      const createOptions =
        shipping || quantity !== undefined || videos.length > 0
          ? {
              ...(shipping ?? {}),
              ...(quantity !== undefined ? { quantity } : {}),
              ...(videos.length > 0 ? { videos } : {}),
            }
          : undefined;
      const listing = await this.#options.app.createListingFromPhotos(photos, note, platforms, createOptions);
      return this.#sendJson(req, res, 201, { listing: serializeListing(listing, this.#options.app.platforms) });
    }

    if (pathname === '/api/listings/import' && method === 'POST') {
      const contentType = (req.headers['content-type'] ?? '').toLowerCase();
      let text = '';
      let photos: Awaited<ReturnType<typeof parseMultipartUpload>>['photos'] = [];
      let targets: Platform[] | undefined;
      let mode: PublishMode | undefined;
      let review: boolean | undefined;
      let shipping: { weight?: PackageWeight; dimensions?: PackageDimensions } | undefined;
      let quantity: number | undefined;
      if (contentType.startsWith('multipart/form-data')) {
        const parsed = await parseMultipartUpload(req, this.#options.uploadLimits);
        text = parsed.fields['text'] ?? parsed.fields['url'] ?? '';
        photos = parsed.photos;
        targets = parseRequestedPlatforms(parsed.fields['targets'] ?? parsed.fields['platforms']);
        mode = parseRequestedMode(parsed.fields['mode']);
        review = parseRequestedBool(parsed.fields['review']);
        shipping = parseRequestShipping(parsed.fields);
        quantity = parseRequestQuantity(parsed.fields);
      } else {
        const body = await readJsonBody(req);
        text = typeof body['text'] === 'string' ? body['text'] : typeof body['url'] === 'string' ? body['url'] : '';
        targets = parseRequestedPlatforms(body['targets'] ?? body['platforms']);
        mode = parseRequestedMode(body['mode']);
        review = parseRequestedBool(body['review']);
        shipping = parseRequestShipping(body);
        quantity = parseRequestQuantity(body);
      }
      const importOptions =
        targets !== undefined ||
        mode !== undefined ||
        review !== undefined ||
        shipping?.weight !== undefined ||
        shipping?.dimensions !== undefined ||
        quantity !== undefined
          ? {
              ...(targets ? { targets } : {}),
              ...(mode ? { mode } : {}),
              ...(review !== undefined ? { review } : {}),
              ...(shipping?.weight ? { weight: shipping.weight } : {}),
              ...(shipping?.dimensions ? { dimensions: shipping.dimensions } : {}),
              ...(quantity !== undefined ? { quantity } : {}),
            }
          : undefined;
      const outcome = await this.#options.app.createListingFromLink(text, photos, importOptions);
      if (outcome.error) throw new HttpError(400, outcome.error);
      if (!outcome.listing) throw new HttpError(500, 'Could not create listing.');
      return this.#sendJson(req, res, outcome.duplicate ? 200 : 201, {
        listing: serializeListing(outcome.listing, this.#options.app.platforms),
        ...(outcome.duplicate ? { duplicate: true } : {}),
      });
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
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/photos/:filename (GET/HEAD to serve, PUT to replace e.g. with a cropped version)
    const photoMatch = /^\/api\/listings\/([^/]+)\/photos\/([^/]+)$/.exec(pathname);
    if (photoMatch && (method === 'GET' || method === 'HEAD')) {
      const listingId = safeDecode(photoMatch[1]!);
      const filename = safeDecode(photoMatch[2]!);
      return this.#servePhoto(req, res, method, listingId, filename, url.searchParams.get('size') ?? undefined);
    }
    if (photoMatch && method === 'PUT') {
      const listingId = safeDecode(photoMatch[1]!);
      const filename = safeDecode(photoMatch[2]!);
      const { photos } = await parseMultipartUpload(req, { ...this.#options.uploadLimits, maxPhotos: 1, maxVideos: 0 });
      if (photos.length === 0) throw new HttpError(400, 'Upload a cropped photo.');
      const outcome = await this.#options.app.replaceListingPhoto(listingId, filename, photos[0]!);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/photos
    const addPhotosMatch = /^\/api\/listings\/([^/]+)\/photos$/.exec(pathname);
    if (addPhotosMatch && method === 'POST') {
      const listingId = safeDecode(addPhotosMatch[1]!);
      const { fields, photos } = await parseMultipartUpload(req, { ...this.#options.uploadLimits, maxVideos: 0 });
      if (photos.length === 0) throw new HttpError(400, 'Select at least one photo.');
      const outcome = await this.#options.app.addListingPhotos(listingId, photos, fields['text'] ?? fields['note'] ?? '');
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/videos/:filename
    const videoMatch = /^\/api\/listings\/([^/]+)\/videos\/([^/]+)$/.exec(pathname);
    if (videoMatch && (method === 'GET' || method === 'HEAD')) {
      const listingId = safeDecode(videoMatch[1]!);
      const filename = safeDecode(videoMatch[2]!);
      return this.#serveVideo(req, res, method, listingId, filename);
    }
    if (videoMatch && method === 'DELETE') {
      const listingId = safeDecode(videoMatch[1]!);
      const filename = safeDecode(videoMatch[2]!);
      const outcome = await this.#options.app.removeListingVideo(listingId, filename);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/videos
    const addVideosMatch = /^\/api\/listings\/([^/]+)\/videos$/.exec(pathname);
    if (addVideosMatch && method === 'POST') {
      const listingId = safeDecode(addVideosMatch[1]!);
      const { videos } = await parseMultipartUpload(req, { ...this.#options.uploadLimits, maxPhotos: 0 });
      if (videos.length === 0) throw new HttpError(400, 'Select at least one video.');
      const outcome = await this.#options.app.addListingVideos(listingId, videos);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/storage/photo/:filename
    const storagePhotoMatch = /^\/api\/listings\/([^/]+)\/storage\/photo\/([^/]+)$/.exec(pathname);
    if (storagePhotoMatch && (method === 'GET' || method === 'HEAD')) {
      const listingId = safeDecode(storagePhotoMatch[1]!);
      const filename = safeDecode(storagePhotoMatch[2]!);
      return this.#serveStoragePhoto(req, res, method, listingId, filename, url.searchParams.get('size') ?? undefined);
    }

    // /api/listings/:id/storage
    const storageMatch = /^\/api\/listings\/([^/]+)\/storage$/.exec(pathname);
    if (storageMatch && (method === 'PUT' || method === 'PATCH')) {
      const listingId = safeDecode(storageMatch[1]!);
      const contentType = (req.headers['content-type'] ?? '').toLowerCase();
      const patch: StoragePatch = {};
      if (contentType.startsWith('multipart/form-data')) {
        const parsed = await parseMultipartUpload(req, { ...this.#options.uploadLimits, maxPhotos: 1, maxVideos: 0 });
        if (Object.hasOwn(parsed.fields, 'description')) {
          patch.description = parsed.fields['description'];
        }
        const removePhoto = parseRequestedBool(parsed.fields['removePhoto']);
        if (parsed.photos.length > 0) {
          patch.photo = parsed.photos[0]!;
        } else if (removePhoto === true) {
          patch.photo = null;
        }
      } else {
        const body = await readJsonBody(req);
        if (body['description'] !== undefined) {
          if (body['description'] !== null && typeof body['description'] !== 'string') {
            throw new HttpError(400, 'description must be a string.');
          }
          patch.description = body['description'] ?? '';
        }
        const removePhoto = parseRequestedBool(body['removePhoto']);
        if (removePhoto === true) {
          patch.photo = null;
        }
      }
      const outcome = await this.#options.app.updateStorageLocation(listingId, patch);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }
    if (storageMatch && method === 'DELETE') {
      const listingId = safeDecode(storageMatch[1]!);
      const outcome = await this.#options.app.updateStorageLocation(listingId, { description: '', photo: null });
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
    }

    // /api/listings/:id/template
    const templateMatch = /^\/api\/listings\/([^/]+)\/template$/.exec(pathname);
    if (templateMatch && method === 'POST') {
      const listingId = safeDecode(templateMatch[1]!);
      const contentType = (req.headers['content-type'] ?? '').toLowerCase();
      let keepPhotos: string[] | undefined;
      let photos: Awaited<ReturnType<typeof parseMultipartUpload>>['photos'] = [];
      let videos: Awaited<ReturnType<typeof parseMultipartUpload>>['videos'] = [];
      let note: string | undefined;
      let platforms: Platform[] | undefined;
      let draft: DraftPatch | undefined;

      if (contentType.startsWith('multipart/form-data')) {
        const parsed = await parseMultipartUpload(req, this.#options.uploadLimits);
        photos = parsed.photos;
        videos = parsed.videos;
        if (Object.hasOwn(parsed.fields, 'note')) note = parsed.fields['note'];
        platforms = parseRequestedPlatforms(parsed.fields['platforms']);
        keepPhotos = parseKeepPhotos(parsed.fields['keepPhotos']);
        draft = parseTemplateDraft(parsed.fields['draft']);
      } else {
        const body = await readJsonBody(req);
        if (typeof body['note'] === 'string') note = body['note'];
        platforms = parseRequestedPlatforms(body['platforms']);
        keepPhotos = parseKeepPhotos(body['keepPhotos']);
        draft = parseTemplateDraft(body['draft']);
      }

      const outcome = await this.#options.app.createListingFromTemplate(listingId, {
        ...(keepPhotos !== undefined ? { keepPhotos } : {}),
        ...(photos.length > 0 ? { photos } : {}),
        ...(videos.length > 0 ? { videos } : {}),
        ...(note !== undefined ? { note } : {}),
        ...(platforms !== undefined ? { platforms } : {}),
        ...(draft !== undefined ? { draft } : {}),
      });
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 201, {
        listing: serializeListing(outcome.listing!, this.#options.app.platforms),
      });
    }

    // /api/listings/:id/draft
    const draftMatch = /^\/api\/listings\/([^/]+)\/draft$/.exec(pathname);
    if (draftMatch && method === 'PATCH') {
      const listingId = safeDecode(draftMatch[1]!);
      const body = await readJsonBody(req);
      const outcome = await this.#options.app.updateDraft(listingId, body as DraftPatch);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      return this.#sendJson(req, res, 200, { listing: serializeListing(outcome.listing!, this.#options.app.platforms) });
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
      return this.#sendJson(req, res, 200, {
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
      return this.#sendJson(req, res, 200, {
        listing: outcome.listing ? serializeListing(outcome.listing, this.#options.app.platforms) : null,
      });
    }

    // /api/listings/:id
    const detailMatch = /^\/api\/listings\/([^/]+)$/.exec(pathname);
    if (detailMatch && method === 'GET') {
      const listingId = safeDecode(detailMatch[1]!);
      const listing = this.#options.store.get(listingId);
      if (!listing) throw new HttpError(404, 'Listing not found.');
      return this.#sendJson(req, res, 200, {
        listing: serializeListing(listing, this.#options.app.platforms),
        activity: this.#options.activity.forListing(listing.id),
      });
    }
    if (detailMatch && method === 'DELETE') {
      const listingId = safeDecode(detailMatch[1]!);
      const outcome = await this.#options.app.deleteListing(listingId);
      if (outcome.error) throw new HttpError(outcome.statusCode ?? 400, outcome.error);
      if (this.#options.activity.removeListing(listingId)) {
        this.#stateRev += 1;
        this.#broadcast('activity_sync', { activity: this.#options.activity.all() });
      }
      return this.#sendJson(req, res, 200, { deleted: true, id: listingId });
    }

    this.#sendJson(req, res, 404, { error: 'Not found.' });
  }

  #handleSse(req: IncomingMessage, res: ServerResponse, url: URL): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    this.#sseClients.add(res);
    const afterRevParam = url.searchParams.get('afterRev');
    const hasLastEventId = Boolean(req.headers['last-event-id']);
    if (!hasLastEventId && afterRevParam !== null && /^\d+$/.test(afterRevParam) && Number(afterRevParam) === this.#stateRev) {
      res.write(`id: ${this.#stateRev}\nevent: ready\ndata: ${JSON.stringify({ stateRev: this.#stateRev })}\n\n`);
    } else {
      res.write(`event: state\ndata: ${JSON.stringify(this.#snapshot())}\n\n`);
    }
    const cleanup = () => {
      this.#sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  async #servePhoto(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    listingId: string,
    filename: string,
    sizeParam?: string,
  ): Promise<void> {
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
      throw new HttpError(400, 'Invalid photo filename.');
    }
    if (sizeParam !== undefined && sizeParam !== '' && sizeParam !== 'full' && sizeParam !== 'thumb') {
      throw new HttpError(400, 'Invalid photo size.');
    }
    const listing = this.#options.store.peek(listingId);
    if (!listing) throw new HttpError(404, 'Listing not found.');
    const matched = listing.photos.find((candidate) => path.basename(candidate) === filename);
    if (!matched) throw new HttpError(404, 'Photo not found.');

    const listingDir = path.resolve(this.#options.dataDir, 'photos', listing.id);
    return this.#serveImageFile(req, res, method, matched, listingDir, sizeParam);
  }

  async #serveStoragePhoto(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    listingId: string,
    filename: string,
    sizeParam?: string,
  ): Promise<void> {
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
      throw new HttpError(400, 'Invalid photo filename.');
    }
    if (sizeParam !== undefined && sizeParam !== '' && sizeParam !== 'full' && sizeParam !== 'thumb') {
      throw new HttpError(400, 'Invalid photo size.');
    }
    const listing = this.#options.store.peek(listingId);
    if (!listing) throw new HttpError(404, 'Listing not found.');
    const matched = listing.storage?.photo;
    if (!matched || path.basename(matched) !== filename) throw new HttpError(404, 'Storage photo not found.');

    const storageDir = path.resolve(this.#options.dataDir, 'photos', listing.id, 'storage');
    return this.#serveImageFile(req, res, method, matched, storageDir, sizeParam);
  }

  async #serveVideo(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    listingId: string,
    filename: string,
  ): Promise<void> {
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
      throw new HttpError(400, 'Invalid video filename.');
    }
    const listing = this.#options.store.peek(listingId);
    if (!listing) throw new HttpError(404, 'Listing not found.');
    const matched = (listing.videos ?? []).find((candidate) => path.basename(candidate) === filename);
    if (!matched) throw new HttpError(404, 'Video not found.');

    const videosDir = path.resolve(this.#options.dataDir, 'photos', listing.id, 'videos');
    const resolved = path.resolve(matched);
    if (!resolved.startsWith(`${videosDir}${path.sep}`)) {
      throw new HttpError(403, 'Video path is outside listing storage.');
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = SAFE_VIDEO_MIME[ext];
    if (!mime) throw new HttpError(415, 'Unsupported video file type.');

    let targetStat: Awaited<ReturnType<typeof stat>>;
    try {
      targetStat = await stat(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Video file missing on disk.');
      throw error;
    }

    const totalSize = targetStat.size;
    const etag = formatStatEtag(targetStat);
    const lastModified = targetStat.mtime.toUTCString();
    const cacheControl = 'private, max-age=31536000, immutable';
    const rangeHeader = req.headers.range;

    if (!rangeHeader && ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Last-Modified': lastModified,
        'Cache-Control': cacheControl,
        'Accept-Ranges': 'bytes',
      });
      res.end();
      return;
    }

    let start = 0;
    let end = totalSize > 0 ? totalSize - 1 : 0;
    let statusCode = 200;

    if (rangeHeader && totalSize > 0) {
      const range = parseByteRange(rangeHeader, totalSize);
      if (!range) {
        res.writeHead(416, {
          'Content-Range': `bytes */${totalSize}`,
          'Accept-Ranges': 'bytes',
        });
        res.end();
        return;
      }
      start = range.start;
      end = range.end;
      statusCode = 206;
    }

    const chunkSize = totalSize === 0 ? 0 : end - start + 1;
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'Content-Length': String(chunkSize),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Last-Modified': lastModified,
      'Cache-Control': cacheControl,
    };
    if (statusCode === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
    }

    if (method === 'HEAD') {
      res.writeHead(statusCode, headers);
      res.end();
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(resolved, totalSize > 0 ? { start, end } : undefined);
      let opened = false;
      const onResClose = () => {
        stream.destroy();
        resolve();
      };
      stream.once('open', () => {
        opened = true;
        res.writeHead(statusCode, headers);
        stream.pipe(res);
      });
      stream.once('end', () => {
        res.off('close', onResClose);
        resolve();
      });
      stream.once('error', (error) => {
        res.off('close', onResClose);
        if (!opened) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new HttpError(404, 'Video file missing on disk.'));
          } else {
            reject(error);
          }
          return;
        }
        if (!res.destroyed) res.destroy(error);
        resolve();
      });
      res.once('close', onResClose);
    });
  }

  async #serveImageFile(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    matched: string,
    allowedDir: string,
    sizeParam?: string,
  ): Promise<void> {
    const resolved = path.resolve(matched);
    if (!resolved.startsWith(`${allowedDir}${path.sep}`)) {
      throw new HttpError(403, 'Photo path is outside listing storage.');
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = SAFE_PHOTO_MIME[ext];
    if (!mime) throw new HttpError(415, 'Unsupported photo file type.');

    let targetPath = resolved;
    let targetMime = mime;
    let targetStat: Awaited<ReturnType<typeof stat>>;
    try {
      targetStat = await stat(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'Photo file missing on disk.');
      throw error;
    }

    if (sizeParam === 'thumb') {
      const thumbPath = await ensurePhotoThumbnail(resolved, undefined, this.#log);
      if (thumbPath) {
        const resolvedThumb = path.resolve(thumbPath);
        const thumbMime = SAFE_PHOTO_MIME[path.extname(resolvedThumb).toLowerCase()];
        if (thumbMime && resolvedThumb.startsWith(`${allowedDir}${path.sep}`)) {
          try {
            const thumbStat = await stat(resolvedThumb);
            targetPath = resolvedThumb;
            targetStat = thumbStat;
            targetMime = thumbMime;
          } catch {
            // Fall back to original photo if thumbnail disappeared
          }
        }
      }
    }

    const etag = formatStatEtag(targetStat);
    const lastModified = targetStat.mtime.toUTCString();
    const cacheControl = 'private, max-age=31536000, immutable';
    if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        'Last-Modified': lastModified,
        'Cache-Control': cacheControl,
      });
      res.end();
      return;
    }

    if (method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': targetMime,
        'Content-Length': String(targetStat.size),
        ETag: etag,
        'Last-Modified': lastModified,
        'Cache-Control': cacheControl,
      });
      res.end();
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(targetPath);
      let opened = false;
      const onResClose = () => {
        stream.destroy();
        resolve();
      };
      stream.once('open', () => {
        opened = true;
        res.writeHead(200, {
          'Content-Type': targetMime,
          'Content-Length': String(targetStat.size),
          ETag: etag,
          'Last-Modified': lastModified,
          'Cache-Control': cacheControl,
        });
        stream.pipe(res);
      });
      stream.once('end', () => {
        res.off('close', onResClose);
        resolve();
      });
      stream.once('error', (error) => {
        res.off('close', onResClose);
        if (!opened) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(new HttpError(404, 'Photo file missing on disk.'));
          } else {
            reject(error);
          }
          return;
        }
        if (!res.destroyed) res.destroy(error);
        resolve();
      });
      res.once('close', onResClose);
    });
  }

  #setSecurityHeaders(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
  }

  #sendStatic(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    contentType: string,
    asset: PreparedAsset,
    cacheControl: string,
  ): void {
    const preferred = negotiateEncoding(req);
    const encoding: 'br' | 'gzip' | null =
      preferred === 'br' && asset.br
        ? 'br'
        : preferred === 'gzip' && asset.gzip
          ? 'gzip'
          : null;
    const body = encoding === 'br' ? asset.br! : encoding === 'gzip' ? asset.gzip! : asset.raw;
    const etag = encoding ? `"${asset.etagBase}-${encoding}"` : `"${asset.etagBase}"`;

    if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
      res.writeHead(304, {
        ETag: etag,
        Vary: 'Accept-Encoding',
        'Cache-Control': cacheControl,
      });
      res.end();
      return;
    }

    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      ETag: etag,
      Vary: 'Accept-Encoding',
      'Cache-Control': cacheControl,
    };
    if (encoding) headers['Content-Encoding'] = encoding;
    res.writeHead(200, headers);
    if (method === 'HEAD') res.end();
    else res.end(body);
  }

  #sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void {
    const raw = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
    let body = raw;
    let encoding: 'br' | 'gzip' | null = null;
    if (raw.length >= 1024) {
      const preferred = negotiateEncoding(req);
      if (preferred === 'br') {
        const compressed = brotliCompressSync(raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          },
        });
        if (compressed.length < raw.length) {
          body = compressed;
          encoding = 'br';
        }
      } else if (preferred === 'gzip') {
        const compressed = gzipSync(raw, { level: 6 });
        if (compressed.length < raw.length) {
          body = compressed;
          encoding = 'gzip';
        }
      }
    }
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
    };
    if (encoding) {
      headers['Content-Encoding'] = encoding;
      headers['Vary'] = 'Accept-Encoding';
    }
    res.writeHead(status, headers);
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

function parseRequestQuantity(raw: Record<string, unknown>): number | undefined {
  if (isBlankValue(raw['quantity'])) return undefined;
  const parsed = parseQuantity(raw['quantity']);
  if (parsed === null) throw new HttpError(400, 'Quantity must be a whole number of at least 1.');
  return parsed > 1 ? parsed : undefined;
}

function prepareStaticAsset(content: string): PreparedAsset {
  const raw = Buffer.from(content, 'utf8');
  const etagBase = createHash('sha256').update(raw).digest('hex').slice(0, 16);
  const gzipCandidate = gzipSync(raw);
  const brCandidate = brotliCompressSync(raw, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  });
  return {
    raw,
    gzip: gzipCandidate.length < raw.length ? gzipCandidate : null,
    br: brCandidate.length < raw.length ? brCandidate : null,
    etagBase,
  };
}

function negotiateEncoding(req: IncomingMessage): 'br' | 'gzip' | null {
  const rawHeader = req.headers['accept-encoding'];
  const header = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
  if (!header) return null;
  let brQ = 0;
  let gzipQ = 0;
  let wildcardQ: number | null = null;
  let brExplicit = false;
  let gzipExplicit = false;
  for (const part of header.split(',')) {
    const [tokenRaw, ...params] = part.trim().toLowerCase().split(';');
    const token = tokenRaw?.trim();
    if (!token) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(param);
      if (match) {
        const parsed = Number(match[1]);
        q = Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
      }
    }
    if (token === 'br') {
      brExplicit = true;
      brQ = q;
    } else if (token === 'gzip' || token === 'x-gzip') {
      gzipExplicit = true;
      gzipQ = Math.max(gzipQ, q);
    } else if (token === '*') {
      wildcardQ = q;
    }
  }
  const effectiveBr = brExplicit ? brQ : (wildcardQ ?? 0);
  const effectiveGzip = gzipExplicit ? gzipQ : (wildcardQ ?? 0);
  if (effectiveBr > 0 && effectiveBr >= effectiveGzip) return 'br';
  if (effectiveGzip > 0) return 'gzip';
  if (effectiveBr > 0) return 'br';
  return null;
}

function formatStatEtag(fileStat: { size: number; mtimeMs: number }): string {
  return `"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`;
}

function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const target = etag.replace(/^W\//i, '').trim();
  for (const part of raw.split(',')) {
    const candidate = part.trim();
    if (candidate === '*') return true;
    if (candidate.replace(/^W\//i, '').trim() === target) return true;
  }
  return false;
}

function computeUiVersion(assets: {
  html: string;
  css: string;
  js: string;
  manifest: string;
  icon: string;
  offlineHtml?: string;
  sw?: string;
}): string {
  const hash = createHash('sha256');
  hash.update('html\0').update(assets.html).update('\0');
  hash.update('css\0').update(assets.css).update('\0');
  hash.update('js\0').update(assets.js).update('\0');
  hash.update('manifest\0').update(assets.manifest).update('\0');
  hash.update('icon\0').update(assets.icon);
  if (assets.offlineHtml !== undefined) hash.update('\0offlineHtml\0').update(assets.offlineHtml);
  if (assets.sw !== undefined) hash.update('\0sw\0').update(assets.sw);
  return hash.digest('hex').slice(0, 12);
}

function injectUiVersionIntoHtml(html: string, version: string): string {
  const metaTag = `<meta name="ui-version" content="${version}">`;
  let out = html.includes('</head>') ? html.replace('</head>', `  ${metaTag}\n</head>`) : `${metaTag}\n${html}`;
  out = out.replace('href="/styles.css"', `href="/styles.css?v=${version}"`);
  out = out.replace('src="/app.js"', `src="/app.js?v=${version}"`);
  return out;
}

function parseByteRange(header: string, totalSize: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
  }
  if (start < 0 || start >= totalSize || end < start) return null;
  return { start, end: Math.min(end, totalSize - 1) };
}

function parseKeepPhotos(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'keepPhotos must be a JSON array of photo filenames.');
    }
  }
  if (!Array.isArray(list) || !list.every((item): item is string => typeof item === 'string')) {
    throw new HttpError(400, 'keepPhotos must be an array of photo filenames.');
  }
  return list;
}

function parseTemplateDraft(raw: unknown): DraftPatch | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'draft must be a valid JSON object.');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'draft must be a JSON object.');
  }
  return parsed as DraftPatch;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Malformed URL encoding.');
  }
}
