import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PRUNE_CLOSED_PHOTOS_DAYS, DEFAULT_PRUNE_LIVE_VIDEOS_DAYS } from './app.ts';
import {
  DEFAULT_DECISIONS_MIN_CONFIDENCE,
  DEFAULT_GEMINI_DECISIONS_MODEL,
  resolveGeminiDecisionsApiKey,
} from './gemini-decisions.ts';
import type { ApiKeySource } from './gemini-decisions.ts';
import { resolveGeminiDraftModels } from './gemini-draft.ts';
import type { AlertsConfig, EmailAlertConfig, WebhookAlertConfig } from './notifications.ts';
import { DEFAULT_PHOTO_JPEG_QUALITY, DEFAULT_PHOTO_MAX_DIMENSION } from './photos.ts';
import { ALL_PLATFORMS, DEFAULT_PLATFORMS, parsePlatformList } from './platforms.ts';
import type { Platform, PublishMode } from './types.ts';

export type Env = Record<string, string | undefined>;

export const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));

export interface GeminiDecisionsConfig {
  enabled: boolean;
  apiKey?: string;
  apiKeySource?: ApiKeySource;
  model: string;
  minConfidence: number;
}

export interface GeminiDraftConfig {
  enabled: boolean;
  apiKey?: string;
  apiKeySource?: ApiKeySource;
  models: string[];
}

export type EbayEnvironment = 'production' | 'sandbox';

export interface EbayApiConfig {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  devId?: string;
  environment: EbayEnvironment;
  siteId: number;
}

export interface GmailConfig {
  user: string;
  appPassword: string;
  mailbox: string;
  host: string;
  port: number;
}

export interface WebTlsConfig {
  certFile: string;
  keyFile: string;
  host?: string;
}

export interface WebConfig {
  port: number;
  host: string;
  password?: string;
  tls?: WebTlsConfig;
}

export interface Config {
  web: WebConfig;
  /** Enabled marketplaces, in the order new listings are published to them. */
  platforms: Platform[];
  publishMode: PublishMode;
  saleCheckIntervalMinutes: number;
  /** Optional local wall-clock HH:MM times to run daily sale checks (overrides interval when non-empty). */
  saleCheckTimes: string[];
  /** Minutes between automatic draft-to-live and price syncs (0 disables; runs before daily sale checks when SALE_CHECK_TIMES is set). */
  statusSyncIntervalMinutes: number;
  autoDelistDryRun: boolean;
  /** Also watch enabled marketplaces for sales of listings created outside Crosslister. */
  watchUntrackedSales: boolean;
  opencodeBin: string;
  /** Ordered draft models to try (first succeeds, or escalates to the next on failure). */
  draftModels: string[];
  draftModel?: string;
  /** Ordered browser models to try (escalates only when safe, before any site mutation). */
  browserModels: string[];
  browserModel?: string;
  draftTimeoutMs: number;
  compTimeoutMs: number;
  browserTimeoutMs: number;
  dataDir: string;
  /** Max pixel length of the long edge on ingested photos (0 disables resize/compression). */
  photoMaxDimension: number;
  /** macOS `sips` JPEG quality (1-100) for ingested photos. */
  photoJpegQuality: number;
  /** Days after a listing is sold/delisted/cancelled before pruning non-cover photos (0 disables). */
  pruneClosedPhotosDays: number;
  /** Days after a listing has been made live before removing local video files (0 disables). */
  pruneLiveVideosDays: number;
  gmail?: GmailConfig;
  ebayApi?: EbayApiConfig;
  alerts: AlertsConfig;
  /** Automatically propose, verify, and cache declarative CSS selector overrides when direct Browse DOM checkers fail. */
  selfHealSelectors: boolean;
  geminiDecisions: GeminiDecisionsConfig;
  geminiDraft: GeminiDraftConfig;
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!match) continue; // blank lines, comments, anything that is not KEY=value
    const key = match[1]!;
    const value = match[2]!;
    const quoted = /^(["'])(.*?)(?<!\\)\1\s*(?:#.*)?$/.exec(value);
    if (quoted) {
      out[key] =
        quoted[1] === '"'
          ? quoted[2]!.replace(/\\([nrt"\\])/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t' })[c] ?? c)
          : quoted[2]!;
    } else {
      out[key] = value.replace(/(^|\s)#.*$/, '').trim();
    }
  }
  return out;
}

export function loadEnvFile(file: string, env: Env = process.env): void {
  if (!existsSync(file)) return;
  for (const [key, value] of Object.entries(parseEnvFile(readFileSync(file, 'utf8')))) {
    if (env[key] === undefined) env[key] = value;
  }
}

export class ConfigError extends Error {}

export function loadConfig(env: Env = process.env): Config {
  const problems: string[] = [];
  const get = (key: string): string => (env[key] ?? '').trim();

  const number = (key: string, fallback: number, min: number, max: number): number => {
    const raw = get(key);
    if (!raw) return fallback;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= min && value <= max) return value;
    problems.push(`${key} must be a number from ${min} to ${max}`);
    return fallback;
  };
  const choice = <T extends string>(key: string, options: readonly T[], fallback: T): T => {
    const raw = get(key).toLowerCase();
    if (!raw) return fallback;
    const found = options.find((option) => option === raw);
    if (found) return found;
    problems.push(`${key} must be one of: ${options.join(', ')}`);
    return fallback;
  };

  const ebayClientId = get('EBAY_CLIENT_ID');
  const ebayClientSecret = get('EBAY_CLIENT_SECRET');
  const ebayRefreshToken = get('EBAY_REFRESH_TOKEN');
  const ebayDevId = get('EBAY_DEV_ID');
  let ebayApi: EbayApiConfig | undefined;
  if (ebayClientId || ebayClientSecret || ebayRefreshToken) {
    const ebayEnvironment = choice('EBAY_ENVIRONMENT', ['production', 'sandbox'], 'production');
    const rawSiteId = get('EBAY_SITE_ID');
    const ebaySiteId = number('EBAY_SITE_ID', 0, 0, 999);
    if (rawSiteId && Number.isFinite(ebaySiteId) && !Number.isInteger(ebaySiteId)) {
      problems.push('EBAY_SITE_ID must be a whole number from 0 to 999');
    }
    if (!ebayClientId) problems.push('EBAY_CLIENT_ID is required when configuring the eBay API');
    else if (/[\r\n\s]/.test(ebayClientId)) problems.push('EBAY_CLIENT_ID looks wrong (must not contain whitespace)');
    if (!ebayClientSecret) problems.push('EBAY_CLIENT_SECRET is required when configuring the eBay API');
    else if (/[\r\n\s]/.test(ebayClientSecret)) problems.push('EBAY_CLIENT_SECRET looks wrong (must not contain whitespace)');
    if (!ebayRefreshToken) problems.push('EBAY_REFRESH_TOKEN is required when configuring the eBay API');
    else if (/[\r\n\s]/.test(ebayRefreshToken)) problems.push('EBAY_REFRESH_TOKEN looks wrong (must not contain whitespace)');
    if (ebayDevId && /[\r\n\s]/.test(ebayDevId)) problems.push('EBAY_DEV_ID looks wrong (must not contain whitespace)');
    if (
      ebayClientId &&
      !/[\r\n\s]/.test(ebayClientId) &&
      ebayClientSecret &&
      !/[\r\n\s]/.test(ebayClientSecret) &&
      ebayRefreshToken &&
      !/[\r\n\s]/.test(ebayRefreshToken) &&
      (!ebayDevId || !/[\r\n\s]/.test(ebayDevId))
    ) {
      ebayApi = {
        clientId: ebayClientId,
        clientSecret: ebayClientSecret,
        refreshToken: ebayRefreshToken,
        ...(ebayDevId ? { devId: ebayDevId } : {}),
        environment: ebayEnvironment,
        siteId: Number.isInteger(ebaySiteId) ? ebaySiteId : 0,
      };
    }
  }

  const gmailUser = get('GMAIL_USER');
  const gmailPassword = get('GMAIL_APP_PASSWORD').replace(/\s+/g, '');
  const gmailMailbox = get('GMAIL_MAILBOX') || 'INBOX';
  const gmailHost = get('GMAIL_IMAP_HOST') || 'imap.gmail.com';
  let gmail: GmailConfig | undefined;
  if (gmailUser || gmailPassword) {
    const gmailPort = number('GMAIL_IMAP_PORT', 993, 1, 65535);
    if (!gmailUser) problems.push('GMAIL_USER is required when GMAIL_APP_PASSWORD is set');
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gmailUser)) problems.push('GMAIL_USER looks wrong (expected an email address)');
    if (!gmailPassword) problems.push('GMAIL_APP_PASSWORD is required when GMAIL_USER is set');
    if (/[\r\n]/.test(gmailMailbox)) problems.push('GMAIL_MAILBOX must be a single line');
    if (/[\r\n\s]/.test(gmailHost)) problems.push('GMAIL_IMAP_HOST looks wrong');
    gmail = { user: gmailUser, appPassword: gmailPassword, mailbox: gmailMailbox, host: gmailHost, port: gmailPort };
  }

  const rawAlertEmailEnabled = get('ALERT_EMAIL_ENABLED');
  const alertEmailEnabled = rawAlertEmailEnabled
    ? choice('ALERT_EMAIL_ENABLED', ['true', 'false'], 'false') === 'true'
    : Boolean(gmail);
  let alertEmail: EmailAlertConfig | undefined;
  if (alertEmailEnabled) {
    if (!gmailUser || !gmailPassword) {
      problems.push('ALERT_EMAIL_ENABLED=true requires GMAIL_USER and GMAIL_APP_PASSWORD');
    }
    const alertTo = get('ALERT_EMAIL_TO') || gmailUser;
    const alertSmtpHost = get('ALERT_SMTP_HOST') || 'smtp.gmail.com';
    const alertSmtpPort = number('ALERT_SMTP_PORT', 465, 1, 65535);
    if (!alertTo || /[\r\n]/.test(alertTo) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertTo)) {
      problems.push('ALERT_EMAIL_TO looks wrong (expected an email address)');
    }
    if (/[\r\n\s]/.test(alertSmtpHost)) problems.push('ALERT_SMTP_HOST looks wrong');
    if (gmailUser && gmailPassword && alertTo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(alertTo) && !/[\r\n\s]/.test(alertSmtpHost)) {
      alertEmail = {
        user: gmailUser,
        appPassword: gmailPassword,
        to: alertTo,
        host: alertSmtpHost,
        port: alertSmtpPort,
      };
    }
  }

  const rawAlertWebhookUrl = get('ALERT_WEBHOOK_URL');
  const alertWebhookToken = get('ALERT_WEBHOOK_TOKEN');
  let alertWebhook: WebhookAlertConfig | undefined;
  if (rawAlertWebhookUrl) {
    if (/[\r\n\s]/.test(rawAlertWebhookUrl)) {
      problems.push('ALERT_WEBHOOK_URL looks wrong');
    } else {
      try {
        const parsedWebhook = new URL(rawAlertWebhookUrl);
        if (parsedWebhook.protocol !== 'http:' && parsedWebhook.protocol !== 'https:') {
          problems.push('ALERT_WEBHOOK_URL must use http:// or https://');
        } else {
          alertWebhook = {
            url: rawAlertWebhookUrl,
            ...(alertWebhookToken ? { token: alertWebhookToken } : {}),
          };
        }
      } catch {
        problems.push('ALERT_WEBHOOK_URL looks wrong (expected an http:// or https:// URL)');
      }
    }
  }
  if (alertWebhookToken && /[\r\n]/.test(alertWebhookToken)) {
    problems.push('ALERT_WEBHOOK_TOKEN must be a single line');
  }
  const rawAlertDesktopEnabled = get('ALERT_DESKTOP_ENABLED');
  const alertDesktopEnabled = rawAlertDesktopEnabled
    ? choice('ALERT_DESKTOP_ENABLED', ['true', 'false'], 'false') === 'true'
    : process.platform === 'darwin';

  const alerts: AlertsConfig = {
    ...(alertDesktopEnabled ? { desktop: true } : {}),
    ...(alertEmail ? { email: alertEmail } : {}),
    ...(alertWebhook ? { webhook: alertWebhook } : {}),
  };

  const rawWebPort = get('WEB_PORT');
  const port = number('WEB_PORT', 3000, 1, 65535);
  if (rawWebPort && Number.isFinite(port) && !Number.isInteger(port)) {
    problems.push('WEB_PORT must be a whole number from 1 to 65535');
  }
  const host = get('WEB_HOST') || '0.0.0.0';
  if (/[\r\n\s]/.test(host)) problems.push('WEB_HOST looks wrong');
  const password = get('WEB_PASSWORD') || undefined;
  if (password && /[\r\n]/.test(password)) problems.push('WEB_PASSWORD must be a single line');
  const rawTlsCert = get('WEB_TLS_CERT');
  const rawTlsKey = get('WEB_TLS_KEY');
  const rawTlsHost = get('WEB_TLS_HOST');
  let tls: WebTlsConfig | undefined;
  if (rawTlsCert || rawTlsKey) {
    if (!rawTlsCert) problems.push('WEB_TLS_CERT is required when WEB_TLS_KEY is set');
    if (!rawTlsKey) problems.push('WEB_TLS_KEY is required when WEB_TLS_CERT is set');
    if (/[\r\n]/.test(rawTlsCert)) problems.push('WEB_TLS_CERT must be a single line');
    if (/[\r\n]/.test(rawTlsKey)) problems.push('WEB_TLS_KEY must be a single line');
    if (rawTlsHost && /[\r\n\s/]/.test(rawTlsHost)) problems.push('WEB_TLS_HOST must be a hostname (without https:// or path)');
    if (rawTlsCert && rawTlsKey) {
      tls = {
        certFile: path.resolve(PROJECT_ROOT, rawTlsCert),
        keyFile: path.resolve(PROJECT_ROOT, rawTlsKey),
        ...(rawTlsHost ? { host: rawTlsHost } : {}),
      };
    }
  } else if (rawTlsHost) {
    problems.push('WEB_TLS_CERT and WEB_TLS_KEY are required when WEB_TLS_HOST is set');
  }
  const web: WebConfig = { port, host, ...(password ? { password } : {}), ...(tls ? { tls } : {}) };

  const rawPlatforms = get('PLATFORMS');
  let platforms: Platform[] = [...DEFAULT_PLATFORMS];
  if (rawPlatforms) {
    const parsed = parsePlatformList(rawPlatforms);
    if (parsed.invalid.length > 0) {
      problems.push(
        `PLATFORMS contains unknown platform(s): ${parsed.invalid.join(', ')} (supported: ${ALL_PLATFORMS.join(', ')})`,
      );
    } else if (parsed.platforms.length > 0) {
      platforms = parsed.platforms;
    }
  }

  const draftModels = parseModelList(get('OPENCODE_DRAFT_MODEL'));
  const browserModels = parseModelList(get('OPENCODE_BROWSER_MODEL'));
  const rawSaleCheckTimes = get('SALE_CHECK_TIMES');
  let saleCheckTimes: string[] = [];
  if (rawSaleCheckTimes) {
    const parsedTimes = parseSaleCheckTimes(rawSaleCheckTimes);
    if (parsedTimes.invalid.length > 0) {
      problems.push(`SALE_CHECK_TIMES contains invalid time(s): ${parsedTimes.invalid.join(', ')} (use HH:MM, e.g. 00:00,08:00,16:00)`);
    } else {
      saleCheckTimes = parsedTimes.times;
    }
  }

  const selfHealSelectors = choice('SELF_HEAL_SELECTORS', ['true', 'false'], 'true') === 'true';
  const decisionsEnabled = choice('GEMINI_DECISIONS_ENABLED', ['true', 'false'], 'true') === 'true';
  const decisionsModel = get('GEMINI_DECISIONS_MODEL') || DEFAULT_GEMINI_DECISIONS_MODEL;
  const decisionsMinConfidence = number('GEMINI_DECISIONS_MIN_CONFIDENCE', DEFAULT_DECISIONS_MIN_CONFIDENCE, 0.1, 0.99);
  const geminiDraftEnabled = choice('GEMINI_DRAFT_ENABLED', ['true', 'false'], 'true') === 'true';
  const geminiDraftModels = resolveGeminiDraftModels(parseModelList(get('GEMINI_DRAFT_MODEL')), draftModels);
  const resolvedGeminiKey = decisionsEnabled || geminiDraftEnabled ? resolveGeminiDecisionsApiKey(env) : undefined;
  const resolvedDecisionsKey = decisionsEnabled ? resolvedGeminiKey : undefined;
  const resolvedDraftKey = geminiDraftEnabled ? resolvedGeminiKey : undefined;

  const config: Config = {
    web,
    platforms,
    publishMode: choice('PUBLISH_MODE', ['draft', 'live'], 'draft'),
    saleCheckIntervalMinutes: number('SALE_CHECK_INTERVAL_MINUTES', 20, 0, 1440),
    saleCheckTimes,
    statusSyncIntervalMinutes: number('STATUS_SYNC_INTERVAL_MINUTES', 60, 0, 1440),
    autoDelistDryRun: choice('AUTO_DELIST_DRY_RUN', ['true', 'false'], 'false') === 'true',
    watchUntrackedSales: choice('WATCH_UNTRACKED_SALES', ['true', 'false'], 'false') === 'true',
    opencodeBin: get('OPENCODE_BIN') || defaultOpencodeBin(),
    draftModels,
    draftModel: draftModels[0],
    browserModels,
    browserModel: browserModels[0],
    draftTimeoutMs: number('OPENCODE_DRAFT_TIMEOUT_SECONDS', 180, 10, 3600) * 1000,
    compTimeoutMs: number('OPENCODE_COMP_TIMEOUT_SECONDS', 60, 10, 600) * 1000,
    browserTimeoutMs: number('OPENCODE_BROWSER_TIMEOUT_MINUTES', 20, 1, 120) * 60_000,
    dataDir: path.resolve(PROJECT_ROOT, get('DATA_DIR') || 'data'),
    photoMaxDimension: number('PHOTO_MAX_DIMENSION', DEFAULT_PHOTO_MAX_DIMENSION, 0, 8000),
    photoJpegQuality: number('PHOTO_JPEG_QUALITY', DEFAULT_PHOTO_JPEG_QUALITY, 1, 100),
    pruneClosedPhotosDays: number('PRUNE_CLOSED_PHOTOS_DAYS', DEFAULT_PRUNE_CLOSED_PHOTOS_DAYS, 0, 3650),
    pruneLiveVideosDays: number('PRUNE_LIVE_VIDEOS_DAYS', DEFAULT_PRUNE_LIVE_VIDEOS_DAYS, 0, 3650),
    gmail,
    ebayApi,
    alerts,
    selfHealSelectors,
    geminiDecisions: {
      enabled: decisionsEnabled && Boolean(resolvedDecisionsKey),
      ...(resolvedDecisionsKey ? { apiKey: resolvedDecisionsKey.key, apiKeySource: resolvedDecisionsKey.source } : {}),
      model: decisionsModel,
      minConfidence: decisionsMinConfidence,
    },
    geminiDraft: {
      enabled: geminiDraftEnabled && Boolean(resolvedDraftKey),
      ...(resolvedDraftKey ? { apiKey: resolvedDraftKey.key, apiKeySource: resolvedDraftKey.source } : {}),
      models: geminiDraftModels,
    },
  };
  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  return config;
}

export function parseSaleCheckTimes(raw: string): { times: string[]; invalid: string[] } {
  const seen = new Set<string>();
  const invalid: string[] = [];
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    const normalized = normalizeTimeToken(token);
    if (!normalized) invalid.push(part.trim());
    else seen.add(normalized);
  }
  return { times: [...seen].sort(), invalid };
}

function normalizeTimeToken(token: string): string | null {
  if (token === 'midnight') return '00:00';
  if (token === 'noon') return '12:00';
  const ampm = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/.exec(token);
  if (ampm) {
    const rawHour = Number(ampm[1]);
    const minute = ampm[2] ? Number(ampm[2]) : 0;
    if (rawHour < 1 || rawHour > 12 || minute < 0 || minute > 59) return null;
    const hour = ampm[3] === 'am' ? (rawHour === 12 ? 0 : rawHour) : rawHour === 12 ? 12 : rawHour + 12;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }
  const h24 = /^(\d{1,2}):(\d{2})$/.exec(token);
  if (h24) {
    const hour = Number(h24[1]);
    const minute = Number(h24[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  }
  return null;
}

export function parseModelList(raw: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const part of raw.split(',')) {
    const model = part.trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    models.push(model);
  }
  return models;
}

export function defaultOpencodeBin(): string {
  const installed = path.join(homedir(), '.opencode', 'bin', 'opencode');
  return existsSync(installed) ? installed : 'opencode';
}
