import tls from 'node:tls';
import type { GmailConfig } from './config.ts';
import type { GmailCursor } from './store.ts';
import { PLATFORMS } from './types.ts';
import type { Logger, Platform } from './types.ts';
import { PLATFORM_HOSTS } from './urls.ts';

/** Minimal subset of tls.TLSSocket used here, so tests can drive IMAP over a fake socket. */
export interface ImapSocketLike {
  readonly authorized?: boolean;
  write(data: string): boolean;
  end(): void;
  destroy(): void;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'secureConnect', listener: () => void): unknown;
}

export interface SaleEmail {
  platform: Platform;
  uid: number;
  from: string;
  subject: string;
  date?: string;
}

export interface GmailWatcherOptions {
  user: string;
  appPassword: string;
  mailbox: string;
  host?: string;
  port?: number;
  getCursor: () => GmailCursor | undefined;
  setCursor: (cursor: GmailCursor) => Promise<void>;
  /** Not awaited: the watcher goes straight back to IDLE. Several emails in one batch trigger one call per platform. */
  onSaleEmail: (email: SaleEmail) => void | Promise<void>;
  /**
   * Bad credentials, a revoked app password or a missing mailbox: the watcher has stopped for good
   * (retrying would not help). Called once, whether it happens at start-up or later.
   */
  onFatalError?: (error: ImapError) => void;
  log?: Logger;
  createSocket?: (host: string, port: number) => ImapSocketLike;
  /** Gmail drops IDLE after ~29 min; refresh well before that. */
  idleRefreshMs?: number;
  commandTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
}

export class ImapError extends Error {
  readonly fatal: boolean;
  constructor(message: string, fatal = false) {
    super(message);
    this.fatal = fatal;
  }
}

export interface ImapFrame {
  line: string;
  literals: Buffer[];
}

const DEFAULT_HOST = 'imap.gmail.com';
const DEFAULT_PORT = 993;
const DEFAULT_IDLE_REFRESH_MS = 20 * 60_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

/** Follow-up fetches when mail keeps arriving during a fetch, before going back to IDLE. */
const MAX_FETCH_ROUNDS = 10;

/** In INBOX, these mean "not a sale" whatever else the subject says. */
const NON_SALE_SUBJECT =
  /\b(didn['’]?t sell|did not sell|unsold|outbid|counter-?offer|sent you an offer|made an offer|new offer|offer expired|offer declined|saved search|liked your|buyer asked|question about|message from|listing ended)\b/i;

/** Usually "not a sale", but just as likely part of a listing title ("Draft Horse Figurine"). */
const AMBIGUOUS_SUBJECT = /\b(price drop|watching|relisted|draft)\b/i;

/** Wording only a seller's sale email uses; it outweighs an ambiguous word from the item title. */
const EXPLICIT_SALE_SUBJECT = /\b(you made a sale|you sold|time to ship|ready to ship|please ship|ship your item)\b|^\s*sold[:!]/i;

const EBAY_SALE_SUBJECT =
  /\b(you made a sale|item sold|has sold|you sold|order confirmed|new order|buyer paid|time to ship|ready to ship|sale confirmed|congrats[^.\n]*sold)\b|^\s*sold[:!]/i;

const MERCARI_SALE_SUBJECT =
  /\b(you made a sale|you sold|item sold|has sold|order confirmed|new order|time to ship|please ship|ship your item|sale confirmed|congrats[^.\n]*sold)\b|\bsold!|^\s*sold:/i;

/** Quotes an IMAP string literal safely. Rejects control characters that could split commands. */
export function imapString(value: string): string {
  if (/[\r\n]/.test(value)) throw new ImapError('IMAP value cannot contain line breaks', true);
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Unfolds RFC 5322 headers and decodes RFC 2047 `=?charset?B|Q?...?=` encoded words. */
export function decodeHeaderValue(raw: string): string {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ').trim();
  const joined = unfolded.replace(/\?=[ \t]+=\?/g, '?==?');
  return joined.replace(/=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g, (match, charset: string, encoding: string, data: string) => {
    try {
      const bytes = encoding.toUpperCase() === 'B' ? Buffer.from(data, 'base64') : decodeQBytes(data);
      try {
        return new TextDecoder(charset).decode(bytes);
      } catch {
        return bytes.toString('utf8');
      }
    } catch {
      return match;
    }
  });
}

function decodeQBytes(text: string): Buffer {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '_') {
      out.push(0x20);
    } else if (ch === '=' && i + 2 < text.length && /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(text.charCodeAt(i));
    }
  }
  return Buffer.from(out);
}

/** Extracts From, Subject and Date from a raw RFC 5322 header block. */
export function parseHeaders(raw: string): { from: string; subject: string; date?: string } {
  const fields: Record<string, string> = {};
  let current: string | undefined;
  for (const line of raw.split(/\r?\n/)) {
    if (line === '') break;
    if (/^[ \t]/.test(line) && current) {
      fields[current] = `${fields[current]}\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    current = name;
    fields[name] = value;
  }
  const date = fields['date'] ? decodeHeaderValue(fields['date']) : undefined;
  return {
    from: decodeHeaderValue(fields['from'] ?? ''),
    subject: decodeHeaderValue(fields['subject'] ?? ''),
    ...(date ? { date } : {}),
  };
}

function senderDomain(from: string): string {
  const angle = /<[^<>\s@]+@([^<>\s@]+)>/i.exec(from)?.[1];
  const bare = angle ?? /[^\s@<>]+@([^\s@<>]+)/i.exec(from)?.[1];
  return (bare ?? '').replace(/[>.,;]+$/, '').toLowerCase();
}

const SALE_SUBJECT: Record<Platform, RegExp> = { ebay: EBAY_SALE_SUBJECT, mercari: MERCARI_SALE_SUBJECT };

/**
 * Decides whether an incoming email looks like an eBay or Mercari sale notification.
 *
 * In a dedicated label, the user's Gmail filter already chose these emails, so any email from
 * eBay/Mercari triggers that site: a missed sale costs far more than one extra sale check, and the
 * check itself confirms the sale on the site before anything is delisted. Subjects are not screened
 * there, because listing titles can contain any word. Forwarded sold emails mentioning the site in
 * the subject also match.
 *
 * In `INBOX`, the sender domain and sold wording are both required, and non-sale wording vetoes.
 */
export function classifySaleEmail(headers: { from: string; subject: string }, mailbox: string): Platform | null {
  const domain = senderDomain(headers.from);
  const subject = headers.subject;
  const sender = PLATFORMS.find((platform) => PLATFORM_HOSTS[platform].test(domain));
  const dedicatedLabel = mailbox.trim().toLowerCase() !== 'inbox';

  if (dedicatedLabel) {
    if (sender) return sender;
    if (/\bebay\b/i.test(subject) && EBAY_SALE_SUBJECT.test(subject)) return 'ebay';
    if (/\bmercari\b/i.test(subject) && MERCARI_SALE_SUBJECT.test(subject)) return 'mercari';
    return null;
  }
  if (!sender || !SALE_SUBJECT[sender].test(subject) || NON_SALE_SUBJECT.test(subject)) return null;
  if (AMBIGUOUS_SUBJECT.test(subject) && !EXPLICIT_SALE_SUBJECT.test(subject)) return null;
  return sender;
}

/**
 * Byte-accurate IMAP response reader. Handles `{N}\r\n<N bytes>` literals across arbitrary TCP
 * chunk boundaries so literal header bytes are never confused with IMAP response lines.
 */
export class ImapFrameReader {
  #buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  #parts: string[] = [];
  #literals: Buffer[] = [];
  #needLiteral = -1;

  push(chunk: Buffer | string): ImapFrame[] {
    const incoming = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (incoming.length > 0) this.#buf = this.#buf.length === 0 ? incoming : Buffer.concat([this.#buf, incoming]);
    const frames: ImapFrame[] = [];

    while (this.#buf.length > 0) {
      if (this.#needLiteral >= 0) {
        if (this.#buf.length < this.#needLiteral) break;
        this.#literals.push(Buffer.from(this.#buf.subarray(0, this.#needLiteral)));
        this.#buf = this.#buf.subarray(this.#needLiteral);
        this.#needLiteral = -1;
        continue;
      }
      const nl = this.#buf.indexOf(0x0a);
      if (nl < 0) break;
      const lineEnd = nl > 0 && this.#buf[nl - 1] === 0x0d ? nl - 1 : nl;
      const line = this.#buf.subarray(0, lineEnd).toString('utf8');
      this.#buf = this.#buf.subarray(nl + 1);

      const literal = /\{(\d+)\}$/.exec(line);
      if (literal) {
        this.#parts.push(line);
        this.#needLiteral = Number(literal[1]);
        continue;
      }
      const fullLine = this.#parts.length > 0 ? `${this.#parts.join('')}${line}` : line;
      frames.push({ line: fullLine, literals: this.#literals });
      this.#parts = [];
      this.#literals = [];
    }
    return frames;
  }
}

interface ExamineInfo {
  uidValidity: number;
  uidNext: number;
}

interface PendingCommand {
  tag: string;
  untagged: ImapFrame[];
  timer: NodeJS.Timeout;
  resolve: (result: { status: 'OK' | 'NO' | 'BAD'; text: string; untagged: ImapFrame[] }) => void;
  reject: (error: Error) => void;
}

interface IdleState {
  tag: string;
  confirmed: boolean;
  doneSent: boolean;
  reason: 'exists' | 'refresh' | 'stopped' | null;
  onIdling?: () => void;
  confirmTimer?: NodeJS.Timeout;
  refreshTimer?: NodeJS.Timeout;
  doneTimer?: NodeJS.Timeout;
  resolve: (reason: 'exists' | 'refresh' | 'stopped') => void;
  reject: (error: Error) => void;
}

class ImapSession {
  readonly #socket: ImapSocketLike;
  readonly #reader = new ImapFrameReader();
  readonly #timeoutMs: number;
  #tagSeq = 0;
  #closed = false;
  #greeting: { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null = null;
  #pending: PendingCommand | null = null;
  #idle: IdleState | null = null;
  #exists = 0;

  constructor(socket: ImapSocketLike, timeoutMs: number) {
    this.#socket = socket;
    this.#timeoutMs = timeoutMs;
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (error) => this.#failAll(new ImapError(`IMAP socket error: ${error.message}`)));
    socket.on('close', () => this.#failAll(new ImapError('IMAP connection closed')));
  }

  /** How many `* <n> EXISTS` (new mail) notices have arrived, whenever they came. */
  get existsCount(): number {
    return this.#exists;
  }

  waitForGreeting(): Promise<void> {
    if (this.#closed) return Promise.reject(new ImapError('IMAP connection closed'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#greeting = null;
        this.destroy();
        reject(new ImapError('Timed out waiting for IMAP greeting'));
      }, this.#timeoutMs);
      this.#greeting = { resolve, reject, timer };
    });
  }

  command(cmd: string): Promise<{ status: 'OK' | 'NO' | 'BAD'; text: string; untagged: ImapFrame[] }> {
    if (this.#closed) return Promise.reject(new ImapError('IMAP connection closed'));
    const tag = `t${++this.#tagSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending?.tag !== tag) return;
        this.#pending = null;
        this.destroy();
        reject(new ImapError(`IMAP command timed out (${cmd.split(' ')[0]})`));
      }, this.#timeoutMs);
      this.#pending = { tag, untagged: [], timer, resolve, reject };
      try {
        this.#socket.write(`${tag} ${cmd}\r\n`);
      } catch (error) {
        clearTimeout(timer);
        this.#pending = null;
        reject(new ImapError(error instanceof Error ? error.message : String(error)));
      }
    });
  }

  idle(refreshMs: number, onIdling?: () => void): Promise<'exists' | 'refresh' | 'stopped'> {
    if (this.#closed) return Promise.reject(new ImapError('IMAP connection closed'));
    const tag = `t${++this.#tagSeq}`;
    return new Promise((resolve, reject) => {
      const state: IdleState = { tag, confirmed: false, doneSent: false, reason: null, onIdling, resolve, reject };
      state.confirmTimer = setTimeout(() => {
        if (this.#idle !== state) return;
        this.#clearIdle();
        this.destroy();
        reject(new ImapError('Timed out entering IMAP IDLE'));
      }, this.#timeoutMs);
      state.refreshTimer = setTimeout(() => this.stopIdle('refresh'), refreshMs);
      this.#idle = state;
      try {
        this.#socket.write(`${tag} IDLE\r\n`);
      } catch (error) {
        this.#clearIdle();
        reject(new ImapError(error instanceof Error ? error.message : String(error)));
      }
    });
  }

  stopIdle(reason: 'exists' | 'refresh' | 'stopped'): void {
    const state = this.#idle;
    if (!state) return;
    state.reason ??= reason;
    if (!state.confirmed || state.doneSent) return;
    this.#sendDone(state);
  }

  #sendDone(state: IdleState): void {
    if (state.doneSent || this.#closed) return;
    state.doneSent = true;
    clearTimeout(state.refreshTimer);
    state.doneTimer = setTimeout(() => {
      if (this.#idle !== state) return;
      this.#clearIdle();
      this.destroy();
      state.reject(new ImapError('Timed out exiting IMAP IDLE'));
    }, this.#timeoutMs);
    try {
      this.#socket.write('DONE\r\n');
    } catch (error) {
      this.#clearIdle();
      state.reject(new ImapError(error instanceof Error ? error.message : String(error)));
    }
  }

  async logout(): Promise<void> {
    if (this.#closed) return;
    try {
      if (this.#idle?.confirmed && !this.#idle.doneSent) this.#socket.write('DONE\r\n');
      this.#socket.write(`t${++this.#tagSeq} LOGOUT\r\n`);
      this.#socket.end();
    } catch {
      // already gone
    }
    this.destroy();
  }

  destroy(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#socket.destroy();
    } catch {
      // already gone
    }
    this.#failAll(new ImapError('IMAP connection closed'));
  }

  #onData(chunk: Buffer): void {
    for (const frame of this.#reader.push(chunk)) this.#onFrame(frame);
  }

  #onFrame(frame: ImapFrame): void {
    const line = frame.line;
    if (this.#greeting) {
      if (/^\*\s+OK\b/i.test(line)) {
        const g = this.#greeting;
        this.#greeting = null;
        clearTimeout(g.timer);
        g.resolve();
      } else if (/^\*\s+(?:BYE|NO|BAD)\b/i.test(line)) {
        const g = this.#greeting;
        this.#greeting = null;
        clearTimeout(g.timer);
        g.reject(new ImapError(`IMAP server rejected connection: ${line}`));
      }
      return;
    }

    if (/^\*\s+\d+\s+EXISTS\b/i.test(line)) this.#exists += 1;

    if (this.#idle) {
      const state = this.#idle;
      if (line.startsWith('+')) {
        state.confirmed = true;
        clearTimeout(state.confirmTimer);
        state.onIdling?.();
        if (state.reason) this.#sendDone(state);
        return;
      }
      if (/^\*\s+\d+\s+EXISTS\b/i.test(line)) {
        this.stopIdle('exists');
        return;
      }
      if (/^\*\s+BYE\b/i.test(line)) {
        this.#clearIdle();
        state.reject(new ImapError(`IMAP server closed IDLE: ${line}`));
        return;
      }
      const tagged = parseTagged(line, state.tag);
      if (tagged) {
        this.#clearIdle();
        if (tagged.status === 'OK') state.resolve(state.reason ?? 'refresh');
        else state.reject(new ImapError(`IMAP IDLE failed: ${tagged.text}`));
      }
      return;
    }

    if (this.#pending) {
      const cmd = this.#pending;
      const tagged = parseTagged(line, cmd.tag);
      if (tagged) {
        this.#pending = null;
        clearTimeout(cmd.timer);
        cmd.resolve({ status: tagged.status, text: tagged.text, untagged: cmd.untagged });
      } else {
        cmd.untagged.push(frame);
      }
    }
  }

  #clearIdle(): void {
    if (!this.#idle) return;
    clearTimeout(this.#idle.confirmTimer);
    clearTimeout(this.#idle.refreshTimer);
    clearTimeout(this.#idle.doneTimer);
    this.#idle = null;
  }

  #failAll(error: Error): void {
    this.#closed = true;
    if (this.#greeting) {
      const g = this.#greeting;
      this.#greeting = null;
      clearTimeout(g.timer);
      g.reject(error);
    }
    if (this.#pending) {
      const p = this.#pending;
      this.#pending = null;
      clearTimeout(p.timer);
      p.reject(error);
    }
    if (this.#idle) {
      const state = this.#idle;
      this.#clearIdle();
      if (state.reason === 'stopped') state.resolve('stopped');
      else state.reject(error);
    }
  }
}

function parseTagged(line: string, tag: string): { status: 'OK' | 'NO' | 'BAD'; text: string } | null {
  if (!line.startsWith(`${tag} `)) return null;
  const match = /^(OK|NO|BAD)\b\s*(.*)$/i.exec(line.slice(tag.length + 1));
  if (!match) return null;
  return { status: match[1]!.toUpperCase() as 'OK' | 'NO' | 'BAD', text: match[2] ?? '' };
}

function parseExamine(untagged: ImapFrame[]): ExamineInfo {
  let uidValidity = 0;
  let uidNext = 1;
  for (const { line } of untagged) {
    const validity = /\[UIDVALIDITY\s+(\d+)\]/i.exec(line);
    if (validity) uidValidity = Number(validity[1]);
    const next = /\[UIDNEXT\s+(\d+)\]/i.exec(line);
    if (next) uidNext = Number(next[1]);
  }
  return { uidValidity, uidNext };
}

function parseFetchedMessages(untagged: ImapFrame[]): { uid: number; headers: { from: string; subject: string; date?: string } }[] {
  const out: { uid: number; headers: { from: string; subject: string; date?: string } }[] = [];
  for (const frame of untagged) {
    if (!/^\*\s+\d+\s+FETCH\b/i.test(frame.line)) continue;
    const uidMatch = /\bUID\s+(\d+)\b/i.exec(frame.line);
    if (!uidMatch || frame.literals.length === 0) continue;
    const uid = Number(uidMatch[1]);
    const rawHeaders = frame.literals[0]!.toString('utf8');
    out.push({ uid, headers: parseHeaders(rawHeaders) });
  }
  out.sort((a, b) => a.uid - b.uid);
  return out;
}

/** RFC 5530 codes (and Gmail's wording) for a refusal that should pass if tried again later. */
function isTemporary(text: string): boolean {
  return /\[(?:UNAVAILABLE|INUSE|LIMIT|SERVERBUG|THROTTLED|OVERQUOTA)\b|try again|too many/i.test(text);
}

function defaultCreateSocket(host: string, port: number): ImapSocketLike {
  return tls.connect({ host, port, servername: host });
}

async function openAndExamine(
  config: Pick<GmailConfig, 'user' | 'appPassword' | 'mailbox' | 'host' | 'port'>,
  createSocket: (host: string, port: number) => ImapSocketLike,
  timeoutMs: number,
): Promise<{ session: ImapSession; examine: ExamineInfo }> {
  const socket = createSocket(config.host, config.port);
  const session = new ImapSession(socket, timeoutMs);
  try {
    await session.waitForGreeting();
    const login = await session.command(`LOGIN ${imapString(config.user)} ${imapString(config.appPassword)}`);
    if (login.status !== 'OK') {
      throw new ImapError(`Gmail IMAP login failed (${login.text || login.status})`, !isTemporary(login.text));
    }
    const examineRes = await session.command(`EXAMINE ${imapString(config.mailbox)}`);
    if (examineRes.status !== 'OK') {
      throw new ImapError(
        `Gmail mailbox "${config.mailbox}" could not be opened (${examineRes.text || examineRes.status})`,
        !isTemporary(examineRes.text),
      );
    }
    return { session, examine: parseExamine(examineRes.untagged) };
  } catch (error) {
    session.destroy();
    throw error;
  }
}

/** One-shot login + read-only mailbox check, used by `npm run check`. */
export async function verifyGmailImap(
  config: GmailConfig,
  options: { createSocket?: (host: string, port: number) => ImapSocketLike; timeoutMs?: number } = {},
): Promise<ExamineInfo> {
  const { session, examine } = await openAndExamine(
    config,
    options.createSocket ?? defaultCreateSocket,
    options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
  );
  await session.logout();
  return examine;
}

/**
 * Watches one Gmail mailbox over IMAP IDLE (read-only EXAMINE + BODY.PEEK) and calls
 * `onSaleEmail` whenever a new eBay or Mercari sale notification arrives.
 */
export class GmailImapWatcher {
  readonly #options: GmailWatcherOptions;
  readonly #log: Logger;
  #stopped = true;
  #session: ImapSession | null = null;
  #retryTimer: NodeJS.Timeout | undefined;
  #attempt = 0;
  #ready: { resolve: () => void; reject: (error: Error) => void } | null = null;

  constructor(options: GmailWatcherOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
  }

  /** Resolves once logged in, synced, and entering IDLE. Rejects on bad credentials or missing mailbox. */
  start(): Promise<void> {
    this.#stopped = false;
    return new Promise((resolve, reject) => {
      this.#ready = { resolve, reject };
      void this.#run();
    });
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const session = this.#session;
    this.#session = null;
    if (session) {
      session.stopIdle('stopped');
      void session.logout();
    }
    this.#ready?.reject(new Error('Gmail watcher stopped'));
    this.#ready = null;
  }

  async #run(): Promise<void> {
    if (this.#stopped) return;
    const host = this.#options.host ?? DEFAULT_HOST;
    const port = this.#options.port ?? DEFAULT_PORT;
    const timeoutMs = this.#options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const refreshMs = this.#options.idleRefreshMs ?? DEFAULT_IDLE_REFRESH_MS;
    const createSocket = this.#options.createSocket ?? defaultCreateSocket;

    let session: ImapSession | null = null;
    try {
      const opened = await openAndExamine(
        {
          user: this.#options.user,
          appPassword: this.#options.appPassword,
          mailbox: this.#options.mailbox,
          host,
          port,
        },
        createSocket,
        timeoutMs,
      );
      if (this.#stopped) {
        await opened.session.logout();
        return;
      }
      session = opened.session;
      this.#session = session;
      this.#attempt = 0;

      const { uidValidity, uidNext } = opened.examine;
      await this.#syncOnConnect(session, uidValidity, uidNext);
      if (this.#stopped) {
        await session.logout();
        return;
      }

      while (!this.#stopped) {
        const reason = await session.idle(refreshMs, () => {
          const ready = this.#ready;
          this.#ready = null;
          ready?.resolve();
        });
        if (this.#stopped || reason === 'stopped') break;
        await this.#fetchNew(session, uidValidity);
      }
    } catch (error) {
      if (this.#stopped) return;
      if (error instanceof ImapError && error.fatal) {
        this.#fail(error);
        return;
      }
      this.#log(`Gmail IMAP: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (session) {
        if (this.#session === session) this.#session = null;
        session.destroy();
      }
    }

    if (!this.#stopped) this.#scheduleReconnect();
  }

  /** Retrying a fatal error would only hammer Google with bad credentials, so stop and say so once. */
  #fail(error: ImapError): void {
    const ready = this.#ready;
    this.#ready = null;
    this.stop();
    this.#log(`Gmail IMAP stopped: ${error.message}`);
    ready?.reject(error);
    try {
      this.#options.onFatalError?.(error);
    } catch (handlerError) {
      this.#log(`Gmail fatal-error handler failed: ${handlerError instanceof Error ? handlerError.message : String(handlerError)}`);
    }
  }

  async #syncOnConnect(session: ImapSession, uidValidity: number, uidNext: number): Promise<void> {
    const saved = this.#options.getCursor();
    if (!saved || saved.mailbox !== this.#options.mailbox || saved.uidValidity !== uidValidity) {
      // First run (or new mailbox / UIDVALIDITY): start from now and do not replay old emails.
      await this.#options.setCursor({ mailbox: this.#options.mailbox, uidValidity, lastUid: Math.max(0, uidNext - 1) });
      return;
    }
    if (uidNext - 1 > saved.lastUid) await this.#fetchNew(session, uidValidity);
  }

  /**
   * Fetches everything after the cursor. Mail that arrives meanwhile (an EXISTS during the fetch)
   * is fetched straight away too: IDLE would not announce it again.
   */
  async #fetchNew(session: ImapSession, uidValidity: number): Promise<void> {
    for (let round = 0; round < MAX_FETCH_ROUNDS && !this.#stopped; round += 1) {
      const existsBefore = session.existsCount;
      const lastUid = this.#options.getCursor()?.lastUid ?? 0;
      const response = await session.command(`UID FETCH ${lastUid + 1}:* (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`);
      if (response.status !== 'OK') {
        throw new ImapError(`IMAP UID FETCH failed (${response.text || response.status})`);
      }
      const messages = parseFetchedMessages(response.untagged).filter((message) => message.uid > lastUid);
      if (this.#stopped) return;
      // One sale check covers every sale on a site, so a burst of emails needs only one per site.
      const sales = new Map<Platform, SaleEmail>();
      for (const message of messages) {
        const platform = classifySaleEmail(message.headers, this.#options.mailbox);
        if (!platform) continue;
        sales.set(platform, {
          platform,
          uid: message.uid,
          from: message.headers.from,
          subject: message.headers.subject,
          ...(message.headers.date ? { date: message.headers.date } : {}),
        });
      }
      for (const email of sales.values()) this.#notify(email);
      const newest = messages.at(-1);
      if (newest) await this.#options.setCursor({ mailbox: this.#options.mailbox, uidValidity, lastUid: newest.uid });
      if (session.existsCount === existsBefore) return;
    }
  }

  /** Fire and forget: a sale check can take many minutes, and IDLE must resume right away. */
  #notify(email: SaleEmail): void {
    const failed = (error: unknown) =>
      this.#log(`Gmail sale handler failed: ${error instanceof Error ? error.message : String(error)}`);
    try {
      void Promise.resolve(this.#options.onSaleEmail(email)).catch(failed);
    } catch (error) {
      failed(error);
    }
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#retryTimer) return;
    const base = this.#options.backoffBaseMs ?? 1000;
    const ceiling = Math.min(this.#options.backoffMaxMs ?? 60_000, base * 2 ** this.#attempt);
    this.#attempt = Math.min(this.#attempt + 1, 16);
    const delay = ceiling / 2 + (this.#options.random ?? Math.random)() * (ceiling / 2);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      void this.#run();
    }, delay);
  }
}
