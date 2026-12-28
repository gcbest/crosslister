import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import type { TLSSocket } from 'node:tls';

export const SESSION_COOKIE = 'cl_session';
const DEFAULT_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 365 days
const DEFAULT_MAX_FAILED_ATTEMPTS = 5;
const DEFAULT_LOCK_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_TRACKED_IPS = 1000;

export interface AuthOptions {
  password?: string;
  /** Optional path to persist the random HMAC secret so cookies survive restarts. */
  secretFile?: string;
  sessionTtlMs?: number;
  maxFailedAttempts?: number;
  lockWindowMs?: number;
  now?: () => number;
}

interface ThrottleBucket {
  failures: number[];
}

export type LoginResult =
  | { ok: true; cookie: string }
  | { ok: false; status: 401; error: string }
  | { ok: false; status: 429; error: string; retryAfterSeconds: number };

export class AuthManager {
  readonly #password: string | undefined;
  readonly #passwordHash: Buffer | undefined;
  readonly #signingKey: Buffer | undefined;
  readonly #sessionTtlMs: number;
  readonly #maxFailedAttempts: number;
  readonly #lockWindowMs: number;
  readonly #now: () => number;
  readonly #attempts = new Map<string, ThrottleBucket>();

  constructor(options: AuthOptions = {}) {
    this.#password = options.password || undefined;
    this.#sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.#maxFailedAttempts = options.maxFailedAttempts ?? DEFAULT_MAX_FAILED_ATTEMPTS;
    this.#lockWindowMs = options.lockWindowMs ?? DEFAULT_LOCK_WINDOW_MS;
    this.#now = options.now ?? (() => Date.now());
    if (this.#password) {
      this.#passwordHash = sha256(this.#password);
      const serverSecret = loadOrCreateSecret(options.secretFile);
      // Mix in password so changing WEB_PASSWORD invalidates existing sessions immediately.
      this.#signingKey = createHmac('sha256', serverSecret).update(this.#password).digest();
    }
  }

  get enabled(): boolean {
    return this.#password !== undefined;
  }

  isAuthenticated(req: IncomingMessage): boolean {
    if (!this.#signingKey) return true;
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    if (!token) return false;
    return this.verifyToken(token);
  }

  verifyToken(token: string): boolean {
    if (!this.#signingKey) return true;
    const dot = token.indexOf('.');
    if (dot <= 0 || dot !== token.lastIndexOf('.')) return false;
    const payloadB64 = token.slice(0, dot);
    const sigB64 = token.slice(dot + 1);
    if (!payloadB64 || !sigB64) return false;
    const expected = createHmac('sha256', this.#signingKey).update(payloadB64).digest('base64url');
    const actualBuf = Buffer.from(sigB64);
    const expectedBuf = Buffer.from(expected);
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) return false;
    try {
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as { exp?: unknown };
      return typeof payload.exp === 'number' && payload.exp > this.#now();
    } catch {
      return false;
    }
  }

  login(req: IncomingMessage, submittedPassword: string): LoginResult {
    if (!this.#passwordHash || !this.#signingKey) {
      return { ok: true, cookie: '' };
    }
    const ip = clientIp(req);
    const now = this.#now();
    const retryAfterSeconds = this.#retryAfter(ip, now);
    if (retryAfterSeconds > 0) {
      const mins = Math.max(1, Math.ceil(retryAfterSeconds / 60));
      return {
        ok: false,
        status: 429,
        retryAfterSeconds,
        error: `Too many failed login attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
      };
    }

    const candidateHash = sha256(submittedPassword);
    const valid =
      candidateHash.length === this.#passwordHash.length && timingSafeEqual(candidateHash, this.#passwordHash);
    if (!valid) {
      this.#recordFailure(ip, now);
      return { ok: false, status: 401, error: 'Incorrect password.' };
    }

    this.#attempts.delete(ip);
    const token = this.#mintToken(now);
    const maxAge = Math.max(1, Math.floor(this.#sessionTtlMs / 1000));
    const secure = isSecureRequest(req) ? '; Secure' : '';
    return {
      ok: true,
      cookie: `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`,
    };
  }

  logoutCookie(req: IncomingMessage): string {
    const secure = isSecureRequest(req) ? '; Secure' : '';
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
  }

  #mintToken(now: number): string {
    const payload = JSON.stringify({
      exp: now + this.#sessionTtlMs,
      n: randomBytes(12).toString('base64url'),
    });
    const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', this.#signingKey!).update(payloadB64).digest('base64url');
    return `${payloadB64}.${sigB64}`;
  }

  #retryAfter(ip: string, now: number): number {
    const bucket = this.#attempts.get(ip);
    if (!bucket) return 0;
    const cutoff = now - this.#lockWindowMs;
    bucket.failures = bucket.failures.filter((time) => time > cutoff);
    if (bucket.failures.length === 0) {
      this.#attempts.delete(ip);
      return 0;
    }
    if (bucket.failures.length < this.#maxFailedAttempts) return 0;
    const oldest = bucket.failures[0]!;
    return Math.max(1, Math.ceil((oldest + this.#lockWindowMs - now) / 1000));
  }

  #recordFailure(ip: string, now: number): void {
    const cutoff = now - this.#lockWindowMs;
    let bucket = this.#attempts.get(ip);
    if (!bucket) {
      if (this.#attempts.size >= MAX_TRACKED_IPS) {
        this.#prune(cutoff);
        if (this.#attempts.size >= MAX_TRACKED_IPS) {
          const oldestKey = this.#attempts.keys().next().value;
          if (oldestKey !== undefined) this.#attempts.delete(oldestKey);
        }
      }
      bucket = { failures: [] };
      this.#attempts.set(ip, bucket);
    }
    bucket.failures = bucket.failures.filter((time) => time > cutoff);
    bucket.failures.push(now);
  }

  #prune(cutoff: number): void {
    for (const [ip, bucket] of this.#attempts) {
      bucket.failures = bucket.failures.filter((time) => time > cutoff);
      if (bucket.failures.length === 0) this.#attempts.delete(ip);
    }
  }
}

export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** Trusts forwarded IP headers only when connected via a local reverse proxy (e.g. cloudflared). */
export function clientIp(req: IncomingMessage): string {
  const remote = req.socket?.remoteAddress;
  if (isLoopbackAddress(remote)) {
    const cf = headerString(req.headers['cf-connecting-ip']);
    if (cf) return cf.trim();
    const xff = headerString(req.headers['x-forwarded-for']);
    if (xff) {
      const first = xff.split(',')[0]?.trim();
      if (first) return first;
    }
  }
  return remote ?? 'unknown';
}

export function isSecureRequest(req: IncomingMessage): boolean {
  if ((req.socket as TLSSocket | undefined)?.encrypted) return true;
  if (isLoopbackAddress(req.socket?.remoteAddress)) {
    const proto = headerString(req.headers['x-forwarded-proto']);
    if (proto?.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  }
  return false;
}

/** Defense-in-depth CSRF check: when Origin is sent on mutating requests, its host must match Host. */
export function isOriginAllowed(req: IncomingMessage): boolean {
  const origin = headerString(req.headers.origin);
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const host = headerString(req.headers.host)?.trim().toLowerCase();
  if (host && originHost === host) return true;
  if (isLoopbackAddress(req.socket?.remoteAddress)) {
    const forwardedHost = headerString(req.headers['x-forwarded-host'])?.split(',')[0]?.trim().toLowerCase();
    if (forwardedHost && originHost === forwardedHost) return true;
  }
  return false;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function sha256(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function headerString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function loadOrCreateSecret(secretFile?: string): Buffer {
  if (!secretFile) return randomBytes(32);
  try {
    if (existsSync(secretFile)) {
      const existing = readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) return Buffer.from(existing, 'hex');
    }
    const secret = randomBytes(32);
    mkdirSync(path.dirname(secretFile), { recursive: true });
    writeFileSync(secretFile, `${secret.toString('hex')}\n`, { mode: 0o600 });
    return secret;
  } catch {
    return randomBytes(32);
  }
}
