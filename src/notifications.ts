import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import tls from 'node:tls';
import type { Logger, Platform } from './types.ts';

export type AlertSeverity = 'urgent' | 'warning';

export interface AlertNotification {
  key?: string;
  severity: AlertSeverity;
  title: string;
  body: string;
  platform?: Platform;
  listingId?: string;
}

export type AlertNotifier = (alert: AlertNotification) => Promise<void>;

export interface EmailAlertConfig {
  user: string;
  appPassword: string;
  to: string;
  host: string;
  port: number;
}

export interface WebhookAlertConfig {
  url: string;
  token?: string;
}

export interface AlertsConfig {
  desktop?: boolean;
  email?: EmailAlertConfig;
  webhook?: WebhookAlertConfig;
}

/** Minimal subset of tls.TLSSocket used here, so tests can drive SMTP over a fake socket. */
export interface SmtpSocketLike {
  write(data: string): boolean;
  end(): void;
  destroy(): void;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'secureConnect', listener: () => void): unknown;
}

export interface SendSmtpEmailOptions extends EmailAlertConfig {
  alert: AlertNotification;
  createSocket?: (host: string, port: number) => SmtpSocketLike;
  timeoutMs?: number;
  now?: () => Date;
}

export interface AlertNotifierDeps {
  sendDesktop?: (alert: AlertNotification) => Promise<void>;
  sendWebPush?: (alert: AlertNotification) => Promise<void>;
  sendEmail?: (options: SendSmtpEmailOptions) => Promise<void>;
  sendWebhook?: (config: WebhookAlertConfig, alert: AlertNotification) => Promise<void>;
}

const DEFAULT_DESKTOP_TIMEOUT_MS = 10_000;
const DEFAULT_DESKTOP_BODY_LIMIT = 240;
const DEFAULT_SMTP_TIMEOUT_MS = 15_000;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.replaceAll(secret, '[redacted]') : text;
}

function encodeSubjectHeader(subject: string): string {
  const clean = singleLine(subject);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function asciiHeaderValue(value: string): string {
  return singleLine(value).replace(/[^\x20-\x7e]/g, '?');
}

function validateEnvelopeAddress(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || /[\r\n<>]/.test(clean) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    throw new Error(`Invalid SMTP ${label} address`);
  }
  return clean;
}

function normalizeMessageBody(body: string): string {
  return body
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

/** Always prefixes with `[Crosslister]` so Gmail IMAP can ignore self-sent alerts. */
export function formatAlertSubject(alert: AlertNotification): string {
  const title = singleLine(alert.title) || 'Alert';
  return alert.severity === 'urgent' ? `[Crosslister] URGENT: ${title}` : `[Crosslister] ${title}`;
}

export function buildAlertEmailMessage(from: string, to: string, alert: AlertNotification, now = new Date()): string {
  const subject = formatAlertSubject(alert);
  const domain = from.split('@')[1] || 'crosslister.local';
  const messageId = `<${now.getTime()}.${randomBytes(8).toString('hex')}@${domain}>`;
  const headers = [
    `From: Crosslister <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodeSubjectHeader(subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: ${messageId}`,
    'Auto-Submitted: auto-generated',
    'X-Crosslister-Alert: 1',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  ];
  const body = normalizeMessageBody(alert.body);
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n.\r\n`;
}

interface SmtpReply {
  code: number;
  lines: string[];
}

class SmtpClient {
  readonly #socket: SmtpSocketLike;
  readonly #secret: string;
  readonly #timeoutMs: number;
  #buffer = '';
  #replyLines: string[] = [];
  #pending: {
    timer: NodeJS.Timeout;
    resolve: (reply: SmtpReply) => void;
    reject: (error: Error) => void;
  } | null = null;
  #queuedReplies: SmtpReply[] = [];
  #closedError: Error | null = null;

  constructor(socket: SmtpSocketLike, secret: string, timeoutMs: number) {
    this.#socket = socket;
    this.#secret = secret;
    this.#timeoutMs = timeoutMs;
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (error) => this.#fail(new Error(redactSecret(error.message, this.#secret))));
    socket.on('close', () => this.#fail(new Error('SMTP connection closed unexpectedly')));
  }

  #fail(error: Error): void {
    const safeError = new Error(redactSecret(error.message, this.#secret));
    if (!this.#closedError) this.#closedError = safeError;
    if (this.#pending) {
      const pending = this.#pending;
      this.#pending = null;
      clearTimeout(pending.timer);
      pending.reject(safeError);
    }
  }

  #onData(chunk: Buffer): void {
    this.#buffer += chunk.toString('utf8');
    while (true) {
      const idx = this.#buffer.indexOf('\n');
      if (idx < 0) break;
      const rawLine = this.#buffer.slice(0, idx);
      this.#buffer = this.#buffer.slice(idx + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) continue;
      this.#replyLines.push(line);
      if (match[2] === ' ') {
        const reply: SmtpReply = { code: Number(match[1]), lines: this.#replyLines };
        this.#replyLines = [];
        if (this.#pending) {
          const pending = this.#pending;
          this.#pending = null;
          clearTimeout(pending.timer);
          pending.resolve(reply);
        } else {
          this.#queuedReplies.push(reply);
        }
      }
    }
  }

  readReply(): Promise<SmtpReply> {
    if (this.#queuedReplies.length > 0) return Promise.resolve(this.#queuedReplies.shift()!);
    if (this.#closedError) return Promise.reject(this.#closedError);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending) {
          this.#pending = null;
          reject(new Error(`SMTP reply timed out after ${Math.round(this.#timeoutMs / 1000)}s`));
        }
      }, this.#timeoutMs);
      this.#pending = { timer, resolve, reject };
    });
  }

  async expect(expectedCodes: readonly number[], step: string): Promise<SmtpReply> {
    const reply = await this.readReply();
    if (!expectedCodes.includes(reply.code)) {
      const detail = redactSecret(reply.lines.join(' | '), this.#secret);
      throw new Error(`SMTP ${step} failed (${reply.code}): ${detail}`);
    }
    return reply;
  }

  async command(line: string, expectedCodes: readonly number[], step: string): Promise<SmtpReply> {
    this.#socket.write(`${line}\r\n`);
    return this.expect(expectedCodes, step);
  }

  writeRaw(data: string): void {
    this.#socket.write(data);
  }
}

export async function sendSmtpEmail(options: SendSmtpEmailOptions): Promise<void> {
  const from = validateEnvelopeAddress(options.user, 'sender');
  const to = validateEnvelopeAddress(options.to, 'recipient');
  const timeoutMs = options.timeoutMs ?? DEFAULT_SMTP_TIMEOUT_MS;
  const socket: SmtpSocketLike = options.createSocket
    ? options.createSocket(options.host, options.port)
    : tls.connect({ host: options.host, port: options.port, servername: options.host });

  const client = new SmtpClient(socket, options.appPassword, timeoutMs);
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      socket.end();
    } catch {
      // ignore
    }
    try {
      socket.destroy();
    } catch {
      // ignore
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`SMTP connection timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(new Error(redactSecret(err.message, options.appPassword)));
        else resolve();
      };
      socket.on('secureConnect', () => done());
      socket.on('error', (err) => done(err));
      socket.on('close', () => done(new Error('SMTP connection closed before TLS handshake')));
    });

    await client.expect([220], 'greeting');
    await client.command('EHLO crosslister.local', [250], 'EHLO');
    const authToken = Buffer.from(`\0${from}\0${options.appPassword}`, 'utf8').toString('base64');
    await client.command(`AUTH PLAIN ${authToken}`, [235], 'AUTH PLAIN');
    await client.command(`MAIL FROM:<${from}>`, [250], 'MAIL FROM');
    await client.command(`RCPT TO:<${to}>`, [250, 251], 'RCPT TO');
    await client.command('DATA', [354], 'DATA');
    client.writeRaw(buildAlertEmailMessage(from, to, options.alert, options.now?.() ?? new Date()));
    await client.expect([250], 'message body');
    try {
      await client.command('QUIT', [221], 'QUIT');
    } catch {
      // Message is already accepted; ignore QUIT close errors.
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactSecret(message, options.appPassword));
  } finally {
    cleanup();
  }
}

export async function sendWebhookAlert(
  config: WebhookAlertConfig,
  alert: AlertNotification,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const parsed = new URL(config.url);
  const subject = formatAlertSubject(alert);
  const headers: Record<string, string> = {};
  if (config.token) headers['Authorization'] = `Bearer ${config.token}`;

  const isSlack = parsed.hostname === 'hooks.slack.com' || parsed.hostname.endsWith('.hooks.slack.com');
  const isDiscord =
    (parsed.hostname === 'discord.com' || parsed.hostname === 'discordapp.com') &&
    parsed.pathname.includes('/api/webhooks/');

  let body: string;
  if (isSlack) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify({ text: `${subject}\n${alert.body}` });
  } else if (isDiscord) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify({ content: `**${subject}**\n${alert.body}`.slice(0, 1950) });
  } else {
    headers['Content-Type'] = 'text/plain; charset=utf-8';
    headers['Title'] = asciiHeaderValue(subject);
    headers['Priority'] = alert.severity === 'urgent' ? 'high' : 'default';
    headers['Tags'] = alert.severity === 'urgent' ? 'rotating_light' : 'warning';
    body = alert.body;
  }

  const res = await fetchImpl(config.url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(DEFAULT_WEBHOOK_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Webhook alert failed with HTTP ${res.status}`);
  }
}

export interface ExecFileLike {
  (
    file: string,
    args: readonly string[],
    options: { timeout: number },
    callback: (error: Error | null) => void,
  ): unknown;
}

const MAC_NOTIFICATION_SCRIPT = [
  'on run argv',
  '  set bodyText to item 1 of argv',
  '  set titleText to item 2 of argv',
  '  set soundText to item 3 of argv',
  '  if soundText is "" then',
  '    display notification bodyText with title titleText',
  '  else',
  '    display notification bodyText with title titleText sound name soundText',
  '  end if',
  'end run',
].join('\n');

export function formatDesktopNotification(alert: AlertNotification): { title: string; body: string; sound: string } {
  const title = formatAlertSubject(alert);
  const compact = singleLine(alert.body);
  const body =
    compact.length > DEFAULT_DESKTOP_BODY_LIMIT
      ? `${compact.slice(0, DEFAULT_DESKTOP_BODY_LIMIT - 1).trimEnd()}…`
      : compact;
  const sound = alert.severity === 'urgent' ? 'default' : '';
  return { title, body: body || title, sound };
}

export function sendMacNotification(
  alert: AlertNotification,
  execFileImpl: ExecFileLike = execFile,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (platform !== 'darwin') {
    return Promise.reject(new Error('Desktop notifications are only supported on macOS'));
  }
  const { title, body, sound } = formatDesktopNotification(alert);
  return new Promise<void>((resolve, reject) => {
    execFileImpl(
      'osascript',
      ['-e', MAC_NOTIFICATION_SCRIPT, '--', body, title, sound],
      { timeout: DEFAULT_DESKTOP_TIMEOUT_MS },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

export function createAlertNotifier(
  config: AlertsConfig,
  log: Logger,
  deps: AlertNotifierDeps = {},
): AlertNotifier | undefined {
  if (!config.desktop && !config.email && !config.webhook && !deps.sendWebPush) return undefined;
  const sendDesktop = deps.sendDesktop ?? ((alert: AlertNotification) => sendMacNotification(alert));
  const sendWebPush = deps.sendWebPush;
  const sendEmail = deps.sendEmail ?? sendSmtpEmail;
  const sendWebhook = deps.sendWebhook ?? sendWebhookAlert;

  return async (alert: AlertNotification): Promise<void> => {
    const tasks: { channel: string; promise: Promise<void> }[] = [];
    if (config.desktop) {
      tasks.push({ channel: 'desktop', promise: sendDesktop(alert) });
    }
    if (sendWebPush) {
      tasks.push({ channel: 'web-push', promise: sendWebPush(alert) });
    }
    if (config.email) {
      tasks.push({ channel: 'email', promise: sendEmail({ ...config.email, alert }) });
    }
    if (config.webhook) {
      tasks.push({ channel: 'webhook', promise: sendWebhook(config.webhook, alert) });
    }
    const results = await Promise.allSettled(tasks.map((task) => task.promise));
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i]!;
      if (result.status === 'rejected') {
        const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
        log(`alert notify (${tasks[i]!.channel}) failed: ${message}`);
      }
    }
  };
}
