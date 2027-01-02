import {
  createCipheriv,
  createECDH,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { formatAlertSubject } from '../notifications.ts';
import type { AlertNotification } from '../notifications.ts';
import type { Logger } from '../types.ts';

export interface PushSubscriptionKeys {
  p256dh: string;
  auth: string;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: PushSubscriptionKeys;
}

export interface StoredPushSubscription extends PushSubscriptionInput {
  createdAt: string;
  userAgent?: string;
}

export interface VapidKeyPair {
  publicKey: string;
  privateKeyPem: string;
}

interface PushStoreData {
  version: 1;
  vapid: VapidKeyPair;
  subscriptions: StoredPushSubscription[];
}

export interface WebPushManagerOptions {
  subject?: string;
  log?: Logger;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface WebPushSendSummary {
  sent: number;
  failed: number;
  removed: number;
}

const DEFAULT_SUBJECT = 'mailto:crosslister@localhost';
const DEFAULT_PUSH_TIMEOUT_MS = 10_000;
const DEFAULT_TTL_SECONDS = 86_400;
const MAX_SUBSCRIPTIONS = 50;
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_BODY_LENGTH = 240;

export function base64urlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64urlDecode(value: string): Buffer {
  const normalized = value.trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new Error('Invalid base64url encoding');
  }
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

export function generateVapidKeys(): VapidKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string; y?: string };
  if (!jwk.x || !jwk.y) throw new Error('Failed to export VAPID public key');
  const x = base64urlDecode(jwk.x);
  const y = base64urlDecode(jwk.y);
  if (x.length !== 32 || y.length !== 32) throw new Error('Unexpected VAPID coordinate length');
  const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return {
    publicKey: base64urlEncode(uncompressed),
    privateKeyPem,
  };
}

export function validatePushSubscription(raw: unknown): PushSubscriptionInput {
  if (!raw || typeof raw !== 'object') throw new Error('Push subscription must be an object.');
  const record = raw as Record<string, unknown>;
  const endpoint = typeof record['endpoint'] === 'string' ? record['endpoint'].trim() : '';
  if (!endpoint || endpoint.length > MAX_ENDPOINT_LENGTH || /[\r\n\s]/.test(endpoint)) {
    throw new Error('Push subscription endpoint is invalid.');
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    throw new Error('Push subscription endpoint must be a valid URL.');
  }
  if (parsedUrl.protocol !== 'https:') {
    throw new Error('Push subscription endpoint must use https://.');
  }

  const rawKeys = record['keys'];
  if (!rawKeys || typeof rawKeys !== 'object') throw new Error('Push subscription keys are required.');
  const keys = rawKeys as Record<string, unknown>;
  const p256dh = typeof keys['p256dh'] === 'string' ? keys['p256dh'].trim() : '';
  const auth = typeof keys['auth'] === 'string' ? keys['auth'].trim() : '';
  if (!p256dh || !auth) throw new Error('Push subscription keys (p256dh, auth) are required.');

  let p256dhBuf: Buffer;
  let authBuf: Buffer;
  try {
    p256dhBuf = base64urlDecode(p256dh);
    authBuf = base64urlDecode(auth);
  } catch {
    throw new Error('Push subscription keys are not valid base64url.');
  }
  if (p256dhBuf.length !== 65 || p256dhBuf[0] !== 0x04) {
    throw new Error('Push subscription p256dh key must be a 65-byte uncompressed P-256 public key.');
  }
  if (authBuf.length !== 16) {
    throw new Error('Push subscription auth secret must be 16 bytes.');
  }

  return {
    endpoint,
    keys: {
      p256dh: base64urlEncode(p256dhBuf),
      auth: base64urlEncode(authBuf),
    },
  };
}

export function signVapidJwt(
  audience: string,
  subject: string,
  privateKeyPem: string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  const header = base64urlEncode(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8'));
  const payload = base64urlEncode(
    Buffer.from(JSON.stringify({ aud: audience, exp: nowSec + 12 * 3600, sub: subject }), 'utf8'),
  );
  const signingInput = `${header}.${payload}`;
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKeyPem,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${base64urlEncode(signature)}`;
}

/** Encrypts a Web Push payload using RFC 8291 / RFC 8188 `aes128gcm` content encoding. */
export function encryptWebPushPayload(
  plaintext: Buffer,
  p256dhB64: string,
  authB64: string,
): Buffer {
  const uaPublic = base64urlDecode(p256dhB64);
  const authSecret = base64urlDecode(authB64);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error('Invalid p256dh public key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid auth secret');
  }

  const ecdh = createECDH('prime256v1');
  const asPublic = ecdh.generateKeys();
  const ecdhSecret = ecdh.computeSecret(uaPublic);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));

  const salt = randomBytes(16);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const padded = Buffer.concat([plaintext, Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  return Buffer.concat([header, encrypted]);
}

function formatPushPayload(alert: AlertNotification): {
  title: string;
  body: string;
  url: string;
  tag: string;
  severity: AlertNotification['severity'];
} {
  const title = formatAlertSubject(alert);
  const compact = alert.body.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  const body = compact.length > MAX_BODY_LENGTH ? `${compact.slice(0, MAX_BODY_LENGTH - 1).trimEnd()}…` : compact || title;
  const url = alert.listingId ? `/#/item/${encodeURIComponent(alert.listingId)}` : '/#/';
  const tag = alert.key ? `crosslister:${alert.key}` : 'crosslister:alert';
  return { title, body, url, tag, severity: alert.severity };
}

export class WebPushManager {
  readonly #filePath: string;
  readonly #subject: string;
  readonly #log: Logger;
  readonly #fetch: typeof fetch;
  readonly #now: () => Date;
  #data: PushStoreData;
  #writeChain: Promise<void> = Promise.resolve();

  private constructor(filePath: string, data: PushStoreData, options: WebPushManagerOptions = {}) {
    this.#filePath = filePath;
    this.#data = data;
    this.#subject = options.subject || DEFAULT_SUBJECT;
    this.#log = options.log ?? (() => {});
    this.#fetch = options.fetchImpl ?? fetch;
    this.#now = options.now ?? (() => new Date());
  }

  static async load(filePath: string, options: WebPushManagerOptions = {}): Promise<WebPushManager> {
    let data: PushStoreData | null = null;
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PushStoreData>;
      if (
        parsed?.vapid &&
        typeof parsed.vapid.publicKey === 'string' &&
        typeof parsed.vapid.privateKeyPem === 'string' &&
        Array.isArray(parsed.subscriptions)
      ) {
        const validSubs: StoredPushSubscription[] = [];
        for (const sub of parsed.subscriptions) {
          try {
            const clean = validatePushSubscription(sub);
            validSubs.push({
              ...clean,
              createdAt: typeof sub.createdAt === 'string' ? sub.createdAt : new Date().toISOString(),
              ...(typeof sub.userAgent === 'string' ? { userAgent: sub.userAgent } : {}),
            });
          } catch {
            // Drop malformed legacy entries
          }
        }
        data = {
          version: 1,
          vapid: parsed.vapid,
          subscriptions: validSubs.slice(-MAX_SUBSCRIPTIONS),
        };
      }
    } catch {
      // Missing or unreadable — generate fresh VAPID keys below.
    }

    const needsSave = !data;
    if (!data) {
      data = {
        version: 1,
        vapid: generateVapidKeys(),
        subscriptions: [],
      };
    }

    const manager = new WebPushManager(filePath, data, options);
    if (needsSave) await manager.#save();
    return manager;
  }

  get publicKey(): string {
    return this.#data.vapid.publicKey;
  }

  get subscriptionCount(): number {
    return this.#data.subscriptions.length;
  }

  listSubscriptions(): readonly StoredPushSubscription[] {
    return this.#data.subscriptions;
  }

  async subscribe(raw: unknown, userAgent?: string): Promise<number> {
    const clean = validatePushSubscription(raw);
    const nowIso = this.#now().toISOString();
    const existingIdx = this.#data.subscriptions.findIndex((s) => s.endpoint === clean.endpoint);
    const entry: StoredPushSubscription = {
      ...clean,
      createdAt: existingIdx >= 0 ? this.#data.subscriptions[existingIdx]!.createdAt : nowIso,
      ...(userAgent ? { userAgent: userAgent.slice(0, 200) } : {}),
    };
    if (existingIdx >= 0) {
      this.#data.subscriptions[existingIdx] = entry;
    } else {
      this.#data.subscriptions.push(entry);
      if (this.#data.subscriptions.length > MAX_SUBSCRIPTIONS) {
        this.#data.subscriptions = this.#data.subscriptions.slice(-MAX_SUBSCRIPTIONS);
      }
    }
    await this.#save();
    return this.#data.subscriptions.length;
  }

  async unsubscribe(endpoint: string): Promise<number> {
    const clean = endpoint.trim();
    const before = this.#data.subscriptions.length;
    this.#data.subscriptions = this.#data.subscriptions.filter((s) => s.endpoint !== clean);
    if (this.#data.subscriptions.length !== before) {
      await this.#save();
    }
    return this.#data.subscriptions.length;
  }

  async sendAlert(alert: AlertNotification): Promise<void> {
    if (this.#data.subscriptions.length === 0) return;
    await this.#deliver(alert, [...this.#data.subscriptions]);
  }

  async sendTest(endpoint?: string): Promise<WebPushSendSummary> {
    const targets = endpoint
      ? this.#data.subscriptions.filter((s) => s.endpoint === endpoint.trim())
      : [...this.#data.subscriptions];
    if (targets.length === 0) return { sent: 0, failed: 0, removed: 0 };
    return this.#deliver(
      {
        key: 'test',
        severity: 'urgent',
        title: 'Push notifications are active',
        body: 'You will get alerts here whenever eBay, Mercari, or Etsy needs sign-in on your computer.',
      },
      targets,
    );
  }

  async #deliver(alert: AlertNotification, targets: StoredPushSubscription[]): Promise<WebPushSendSummary> {
    const payloadBuf = Buffer.from(JSON.stringify(formatPushPayload(alert)), 'utf8');
    const nowSec = Math.floor(this.#now().getTime() / 1000);
    const urgency = alert.severity === 'urgent' ? 'high' : 'normal';
    const staleEndpoints: string[] = [];
    let sent = 0;
    let failed = 0;

    const results = await Promise.allSettled(
      targets.map(async (sub) => {
        const origin = new URL(sub.endpoint).origin;
        const jwt = signVapidJwt(origin, this.#subject, this.#data.vapid.privateKeyPem, nowSec);
        const encrypted = encryptWebPushPayload(payloadBuf, sub.keys.p256dh, sub.keys.auth);
        const res = await this.#fetch(sub.endpoint, {
          method: 'POST',
          headers: {
            Authorization: `vapid t=${jwt}, k=${this.#data.vapid.publicKey}`,
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: String(DEFAULT_TTL_SECONDS),
            Urgency: urgency,
          },
          body: new Uint8Array(encrypted),
          signal: AbortSignal.timeout(DEFAULT_PUSH_TIMEOUT_MS),
        });
        if (res.status === 404 || res.status === 410) {
          staleEndpoints.push(sub.endpoint);
          return 'removed' as const;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return 'sent' as const;
      }),
    );

    for (const result of results) {
      if (result.status === 'fulfilled') {
        if (result.value === 'sent') sent += 1;
      } else {
        failed += 1;
        const msg = result.reason instanceof Error ? result.reason.message : String(result.reason);
        this.#log(`web push delivery failed: ${msg}`);
      }
    }

    if (staleEndpoints.length > 0) {
      const staleSet = new Set(staleEndpoints);
      this.#data.subscriptions = this.#data.subscriptions.filter((s) => !staleSet.has(s.endpoint));
      await this.#save();
    }

    return { sent, failed, removed: staleEndpoints.length };
  }

  #save(): Promise<void> {
    const payload = JSON.stringify(this.#data, null, 2) + '\n';
    const task = this.#writeChain.then(async () => {
      await mkdir(path.dirname(this.#filePath), { recursive: true });
      const tmp = `${this.#filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      await writeFile(tmp, payload, { mode: 0o600 });
      await rename(tmp, this.#filePath);
    });
    this.#writeChain = task.catch(() => {});
    return task;
  }
}
