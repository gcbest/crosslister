import { callSlack, SlackApiError } from './slack-api.ts';
import type { FetchLike } from './slack-api.ts';
import type { Logger } from './types.ts';

/** The part of the WHATWG WebSocket used here, so tests can supply a fake. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export interface EventsApiPayload {
  event_id?: string;
  event?: Record<string, unknown>;
}

export interface SlackSocketOptions {
  appToken: string;
  onEvent: (payload: EventsApiPayload) => void | Promise<void>;
  /** Called on every `hello` after the first: messages may have been missed in between. */
  onReconnect?: () => void | Promise<void>;
  log?: Logger;
  fetch?: FetchLike;
  createSocket?: (url: string) => SocketLike;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  helloTimeoutMs?: number;
  /**
   * Replace a connection that has been silent this long. Only a backstop for a silently dropped
   * connection: Slack's keepalive pings are WebSocket control frames the WHATWG API hides, and a
   * quiet channel can easily go many minutes without a message.
   */
  staleAfterMs?: number;
  /** How often to look for a jump in the wall clock, which means the Mac slept. */
  sleepCheckMs?: number;
  /** A gap this much longer than `sleepCheckMs` counts as a sleep; the connection is replaced at once. */
  sleepJumpMs?: number;
  /** Wall clock, for tests. */
  now?: () => number;
  random?: () => number;
}

const OPEN = 1;
const DEFAULT_STALE_AFTER_MS = 30 * 60_000;
const DEFAULT_SLEEP_CHECK_MS = 30_000;
const DEFAULT_SLEEP_JUMP_MS = 60_000;
const FATAL_ERRORS = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'not_allowed_token_type',
  'missing_scope',
]);

/**
 * Slack Socket Mode client. Replacement connections are opened before the old one is closed, so
 * refreshes and stale-connection recovery do not drop events. It never sends its own ping messages:
 * Socket Mode keeps the connection alive with protocol-level pings the runtime answers by itself.
 */
export class SlackSocket {
  readonly #options: SlackSocketOptions;
  readonly #log: Logger;
  #active: SocketLike | null = null;
  #pending: SocketLike | null = null;
  #connecting = false;
  #stopped = true;
  #attempt = 0;
  #connectedBefore = false;
  #lastActivity = 0;
  #retryTimer: NodeJS.Timeout | undefined;
  #helloTimer: NodeJS.Timeout | undefined;
  #staleTimer: NodeJS.Timeout | undefined;
  #sleepTimer: NodeJS.Timeout | undefined;
  #ready: { resolve: () => void; reject: (error: Error) => void } | null = null;

  constructor(options: SlackSocketOptions) {
    this.#options = options;
    this.#log = options.log ?? (() => {});
  }

  /** Resolves on the first `hello`. Rejects on bad credentials; keeps retrying network trouble. */
  start(): Promise<void> {
    this.#stopped = false;
    this.#connectedBefore = false;
    const now = this.#options.now ?? Date.now;
    const staleAfter = this.#options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.#staleTimer = setInterval(
      () => {
        if (!this.#active || now() - this.#lastActivity < staleAfter) return;
        this.#log('Slack socket: silent for too long, reconnecting');
        this.#lastActivity = now();
        void this.#connect();
      },
      Math.max(10, staleAfter / 10),
    );
    // Timers do not run while the Mac sleeps, so a wake shows up as a jump in the wall clock.
    // The old connection is almost certainly dead by then; replace it rather than wait it out.
    const sleepCheck = this.#options.sleepCheckMs ?? DEFAULT_SLEEP_CHECK_MS;
    const sleepJump = this.#options.sleepJumpMs ?? DEFAULT_SLEEP_JUMP_MS;
    let lastCheck = now();
    this.#sleepTimer = setInterval(() => {
      const current = now();
      const gap = current - lastCheck;
      lastCheck = current;
      if (gap - sleepCheck < sleepJump) return;
      this.#log(`Slack socket: woke after ${Math.round(gap / 1000)}s, reconnecting`);
      this.#lastActivity = current;
      void this.#connect();
    }, sleepCheck);
    return new Promise((resolve, reject) => {
      this.#ready = { resolve, reject };
      void this.#connect();
    });
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#helloTimer);
    clearInterval(this.#staleTimer);
    clearInterval(this.#sleepTimer);
    this.#retryTimer = undefined;
    const sockets = [this.#active, this.#pending];
    this.#active = null;
    this.#pending = null;
    for (const socket of sockets) closeQuietly(socket);
    this.#ready?.reject(new Error('Socket stopped'));
    this.#ready = null;
  }

  async #connect(): Promise<void> {
    if (this.#stopped || this.#connecting || this.#pending) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#connecting = true;
    try {
      const json = await callSlack('apps.connections.open', this.#options.appToken, {}, { fetch: this.#options.fetch });
      if (this.#stopped) return;
      const url = String(json['url'] ?? '');
      if (!url.startsWith('wss://')) throw new Error('Slack returned no wss:// URL');
      const create = this.#options.createSocket ?? ((target: string) => new WebSocket(target) as unknown as SocketLike);
      const socket = create(url);
      this.#pending = socket;
      this.#listen(socket);
      this.#helloTimer = setTimeout(() => {
        this.#log('Slack socket: no hello received, retrying');
        this.#drop(socket);
        closeQuietly(socket);
      }, this.#options.helloTimeoutMs ?? 30_000);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.#ready && error instanceof SlackApiError && FATAL_ERRORS.has(error.code)) {
        const ready = this.#ready;
        this.#ready = null;
        this.stop();
        ready.reject(error);
        return;
      }
      this.#log(`Slack socket: ${message}`);
      this.#scheduleReconnect();
    } finally {
      this.#connecting = false;
    }
  }

  #listen(socket: SocketLike): void {
    socket.addEventListener('message', (event) => this.#onMessage(socket, event.data));
    socket.addEventListener('close', () => this.#drop(socket));
    socket.addEventListener('error', () => {
      this.#drop(socket);
      closeQuietly(socket);
    });
  }

  #onMessage(socket: SocketLike, data: unknown): void {
    if (this.#stopped) return;
    this.#lastActivity = (this.#options.now ?? Date.now)();
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message['envelope_id'] === 'string' && socket.readyState === OPEN) {
      try {
        socket.send(JSON.stringify({ envelope_id: message['envelope_id'] }));
      } catch {
        // Slack redelivers unacked envelopes on the next connection; the app dedupes by event_id.
      }
    }
    switch (message['type']) {
      case 'hello':
        this.#promote(socket);
        break;
      case 'disconnect':
        this.#log(`Slack socket: reconnecting (${String(message['reason'] ?? 'requested')})`);
        if (message['reason'] === 'link_disabled') this.#scheduleReconnect();
        else void this.#connect();
        break;
      case 'events_api':
        void this.#dispatch(message['payload'] as EventsApiPayload);
        break;
    }
  }

  async #dispatch(payload: EventsApiPayload | undefined): Promise<void> {
    if (!payload) return;
    try {
      await this.#options.onEvent(payload);
    } catch (error) {
      this.#log(`Slack event handler failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #promote(socket: SocketLike): void {
    if (socket !== this.#pending) return;
    clearTimeout(this.#helloTimer);
    const previous = this.#active;
    this.#pending = null;
    this.#active = socket;
    this.#attempt = 0;
    closeQuietly(previous);
    this.#ready?.resolve();
    this.#ready = null;
    const again = this.#connectedBefore;
    this.#connectedBefore = true;
    // Called right away, before any event on the new connection, so the app knows where the gap began.
    if (again) void this.#reconnected();
  }

  async #reconnected(): Promise<void> {
    try {
      await this.#options.onReconnect?.();
    } catch (error) {
      this.#log(`Slack reconnect handler failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #drop(socket: SocketLike): void {
    if (socket === this.#pending) {
      clearTimeout(this.#helloTimer);
      this.#pending = null;
    } else if (socket === this.#active) {
      this.#active = null;
    } else {
      return; // a socket we already replaced
    }
    this.#scheduleReconnect();
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#pending || this.#retryTimer) return;
    const base = this.#options.backoffBaseMs ?? 1000;
    const ceiling = Math.min(this.#options.backoffMaxMs ?? 60_000, base * 2 ** this.#attempt);
    this.#attempt = Math.min(this.#attempt + 1, 16);
    const delay = ceiling / 2 + (this.#options.random ?? Math.random)() * (ceiling / 2);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      void this.#connect();
    }, delay);
  }
}

function closeQuietly(socket: SocketLike | null): void {
  try {
    socket?.close();
  } catch {
    // already closed
  }
}
