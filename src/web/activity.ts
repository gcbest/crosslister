import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { SlackClient } from '../app.ts';
import { JobQueue } from '../queue.ts';
import type { DownloadedImage } from '../slack-api.ts';
import type { ListingStore } from '../store.ts';
import type { Logger } from '../types.ts';

export interface ActivityEntry {
  id: string;
  at: string;
  role: 'user' | 'bot';
  listingId?: string;
  threadTs?: string;
  text: string;
}

const MAX_ACTIVITY_ENTRIES = 300;

/** Turns Slack-escaped bot replies into clean plain text for the Web UI. */
export function unescapeSlackText(text: string): string {
  return text
    .replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<@[^>]+>\s*/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

export interface ActivityLogOptions {
  file?: string;
  resolveListingId?: (threadTs: string) => string | undefined;
  log?: Logger;
}

export class ActivityLog {
  readonly #file: string | undefined;
  readonly #resolveListingId: ((threadTs: string) => string | undefined) | undefined;
  readonly #log: Logger;
  readonly #writes = new JobQueue();
  readonly #listeners = new Set<(entry: ActivityEntry) => void>();
  #entries: ActivityEntry[] = [];

  constructor(options: ActivityLogOptions = {}) {
    this.#file = options.file;
    this.#resolveListingId = options.resolveListingId;
    this.#log = options.log ?? (() => {});
  }

  async load(): Promise<void> {
    if (!this.#file) return;
    try {
      const raw = await readFile(this.#file, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      this.#entries = parsed
        .filter((item): item is ActivityEntry => {
          if (!item || typeof item !== 'object') return false;
          const entry = item as Record<string, unknown>;
          return (
            typeof entry['id'] === 'string' &&
            typeof entry['at'] === 'string' &&
            (entry['role'] === 'user' || entry['role'] === 'bot') &&
            typeof entry['text'] === 'string'
          );
        })
        .slice(-MAX_ACTIVITY_ENTRIES);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#log(`Could not read activity log: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  all(): ActivityEntry[] {
    return this.#entries.map((entry) => ({ ...entry }));
  }

  forListing(listingId: string, threadTs?: string): ActivityEntry[] {
    return this.#entries
      .filter((entry) => entry.listingId === listingId || (threadTs !== undefined && entry.threadTs === threadTs))
      .map((entry) => ({ ...entry }));
  }

  subscribe(listener: (entry: ActivityEntry) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  record(input: { role: 'user' | 'bot'; text: string; threadTs?: string; listingId?: string }): ActivityEntry {
    const text = input.role === 'bot' ? unescapeSlackText(input.text) : input.text.trim();
    const listingId = input.listingId ?? (input.threadTs ? this.#resolveListingId?.(input.threadTs) : undefined);
    const entry: ActivityEntry = {
      id: `${Date.now()}-${randomBytes(4).toString('hex')}`,
      at: new Date().toISOString(),
      role: input.role,
      ...(listingId ? { listingId } : {}),
      ...(input.threadTs ? { threadTs: input.threadTs } : {}),
      text,
    };
    this.#entries.push(entry);
    if (this.#entries.length > MAX_ACTIVITY_ENTRIES) {
      this.#entries = this.#entries.slice(-MAX_ACTIVITY_ENTRIES);
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener({ ...entry });
      } catch {
        // Never let a subscriber break recording.
      }
    }
    if (this.#file) {
      const snapshot = this.all();
      void this.#persist(snapshot).catch((error: unknown) => {
        this.#log(`Could not save activity log: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return entry;
  }

  async flush(): Promise<void> {
    await this.#writes.run(async () => {});
  }

  async #persist(snapshot: ActivityEntry[]): Promise<void> {
    if (!this.#file) return;
    await this.#writes.run(async () => {
      await mkdir(path.dirname(this.#file!), { recursive: true });
      const temp = `${this.#file!}.${process.pid}.tmp`;
      try {
        const handle = await open(temp, 'w', 0o600);
        try {
          await handle.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`);
        } finally {
          await handle.close();
        }
        await rename(temp, this.#file!);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    });
  }
}

/**
 * Wraps an optional SlackClient so all bot messages flow to the Web UI activity log (and SSE),
 * while forwarding real Slack threads and global channel alerts to Slack when Slack is enabled.
 */
export function createMessageBridge(options: {
  slack?: SlackClient;
  activity: ActivityLog;
  store: ListingStore;
}): SlackClient {
  const { slack, activity, store } = options;
  const bridge: SlackClient = {
    async postMessage(channel: string, text: string, threadTs?: string): Promise<void> {
      const listingId = threadTs ? store.findByThread(threadTs)?.id : undefined;
      activity.record({ role: 'bot', text, ...(threadTs ? { threadTs } : {}), ...(listingId ? { listingId } : {}) });
      if (!slack) return;
      // Web-created threads use `web-...` IDs that do not exist in Slack.
      if (threadTs && !/^\d+\.\d+$/.test(threadTs)) return;
      await slack.postMessage(channel, text, threadTs);
    },
    async downloadImage(url: string): Promise<DownloadedImage> {
      if (!slack) throw new Error('Slack is not configured');
      return slack.downloadImage(url);
    },
  };
  if (slack?.conversationsHistory) {
    bridge.conversationsHistory = (channel, oldest, limit) => slack.conversationsHistory!(channel, oldest, limit);
  }
  if (slack?.conversationsReplies) {
    bridge.conversationsReplies = (channel, threadTs, oldest, limit) => slack.conversationsReplies!(channel, threadTs, oldest, limit);
  }
  return bridge;
}
