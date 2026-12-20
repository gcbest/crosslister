import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_PLATFORMS, DEFAULT_PLATFORMS, parsePlatformList } from './platforms.ts';
import type { Platform, PublishMode } from './types.ts';

export type Env = Record<string, string | undefined>;

export const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));

export interface GmailConfig {
  user: string;
  appPassword: string;
  mailbox: string;
  host: string;
  port: number;
}

export interface SlackConfig {
  botToken: string;
  appToken: string;
  channelId: string;
  allowedUserIds: string[];
}

export interface WebConfig {
  port: number;
  host: string;
  password?: string;
}

export interface Config {
  slackBotToken: string;
  slackAppToken: string;
  slackChannelId: string;
  allowedUserIds: string[];
  /** Present when Slack is configured. Optional when the Web UI is enabled. */
  slack?: SlackConfig;
  /** Present when the Web UI is enabled via WEB_ENABLED=true or WEB_PORT. */
  web?: WebConfig;
  /** Enabled marketplaces, in the order new listings are published to them. */
  platforms: Platform[];
  publishMode: PublishMode;
  saleCheckIntervalMinutes: number;
  autoDelistDryRun: boolean;
  opencodeBin: string;
  draftModel?: string;
  browserModel?: string;
  draftTimeoutMs: number;
  browserTimeoutMs: number;
  dataDir: string;
  gmail?: GmailConfig;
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

  const required = (key: string, pattern: RegExp, hint: string): string => {
    const value = get(key);
    if (!value) problems.push(`${key} is required (${hint})`);
    else if (!pattern.test(value)) problems.push(`${key} looks wrong (${hint})`);
    return value;
  };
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

  const rawWebEnabled = get('WEB_ENABLED').toLowerCase();
  const rawWebPort = get('WEB_PORT');
  let webEnabled = false;
  if (rawWebEnabled) {
    if (rawWebEnabled === 'true') webEnabled = true;
    else if (rawWebEnabled === 'false') webEnabled = false;
    else problems.push('WEB_ENABLED must be one of: true, false');
  } else if (rawWebPort) {
    webEnabled = true;
  }

  let web: WebConfig | undefined;
  if (webEnabled) {
    const port = number('WEB_PORT', 3000, 1, 65535);
    if (rawWebPort && Number.isFinite(port) && !Number.isInteger(port)) {
      problems.push('WEB_PORT must be a whole number from 1 to 65535');
    }
    const host = get('WEB_HOST') || '0.0.0.0';
    if (/[\r\n\s]/.test(host)) problems.push('WEB_HOST looks wrong');
    const password = get('WEB_PASSWORD') || undefined;
    if (password && /[\r\n]/.test(password)) problems.push('WEB_PASSWORD must be a single line');
    web = { port, host, ...(password ? { password } : {}) };
  }

  const hasSlackEnv = Boolean(get('SLACK_BOT_TOKEN') || get('SLACK_APP_TOKEN') || get('SLACK_CHANNEL_ID'));
  const allowedUserIds = get('SLACK_ALLOWED_USER_IDS').split(/[\s,]+/).filter(Boolean);
  let slackBotToken = '';
  let slackAppToken = '';
  let slackChannelId = '';
  let slack: SlackConfig | undefined;
  if (hasSlackEnv || !web) {
    const beforeSlack = problems.length;
    slackBotToken = required('SLACK_BOT_TOKEN', /^xoxb-/, 'Bot User OAuth Token, starts with xoxb-');
    slackAppToken = required('SLACK_APP_TOKEN', /^xapp-/, 'App-Level Token, starts with xapp-');
    slackChannelId = required('SLACK_CHANNEL_ID', /^[CG][A-Z0-9]{6,}$/, 'channel ID such as C0123456789');
    if (problems.length === beforeSlack) {
      slack = { botToken: slackBotToken, appToken: slackAppToken, channelId: slackChannelId, allowedUserIds };
    }
  }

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

  const config: Config = {
    slackBotToken,
    slackAppToken,
    slackChannelId,
    allowedUserIds,
    ...(slack ? { slack } : {}),
    ...(web ? { web } : {}),
    platforms,
    publishMode: choice('PUBLISH_MODE', ['draft', 'live'], 'draft'),
    saleCheckIntervalMinutes: number('SALE_CHECK_INTERVAL_MINUTES', 20, 0, 1440),
    autoDelistDryRun: choice('AUTO_DELIST_DRY_RUN', ['true', 'false'], 'false') === 'true',
    opencodeBin: get('OPENCODE_BIN') || defaultOpencodeBin(),
    draftModel: get('OPENCODE_DRAFT_MODEL') || undefined,
    browserModel: get('OPENCODE_BROWSER_MODEL') || undefined,
    draftTimeoutMs: number('OPENCODE_DRAFT_TIMEOUT_SECONDS', 180, 10, 3600) * 1000,
    browserTimeoutMs: number('OPENCODE_BROWSER_TIMEOUT_MINUTES', 20, 1, 120) * 60_000,
    dataDir: path.resolve(PROJECT_ROOT, get('DATA_DIR') || 'data'),
    gmail,
  };
  if (problems.length > 0) throw new ConfigError(`Invalid configuration:\n- ${problems.join('\n- ')}`);
  return config;
}

export function defaultOpencodeBin(): string {
  const installed = path.join(homedir(), '.opencode', 'bin', 'opencode');
  return existsSync(installed) ? installed : 'opencode';
}
