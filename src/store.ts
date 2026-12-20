import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { JobQueue } from './queue.ts';
import type { Listing } from './types.ts';

export interface GmailCursor {
  mailbox: string;
  uidValidity: number;
  lastUid: number;
}

interface StoreData {
  version: 1;
  listings: Listing[];
  /** Alert key -> time posted, so repeated checks do not repeat the same alert. */
  alerts: Record<string, string>;
  /** Newest Slack message handled so far; missed messages are looked for after it. */
  lastSeenTs?: string;
  /** Newest Gmail IMAP UID seen in the watched mailbox. */
  gmail?: GmailCursor;
}

/** Orders Slack message timestamps ("1700000000.000100"), like a sort callback. */
export function compareTs(a: string, b: string): number {
  const [aSeconds = 0, aSequence = 0] = a.split('.').map(Number);
  const [bSeconds = 0, bSequence = 0] = b.split('.').map(Number);
  return aSeconds - bSeconds || aSequence - bSequence;
}

/** One JSON file. Writes are serialized and land through temp file + rename. */
export class ListingStore {
  readonly #file: string;
  readonly #writes = new JobQueue();
  readonly #listeners = new Set<() => void>();
  #data: StoreData = { version: 1, listings: [], alerts: {} };

  constructor(file: string) {
    this.#file = file;
  }

  /** Called after every committed write. Returns an unsubscribe callback. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let data: StoreData;
    try {
      data = JSON.parse(text) as StoreData;
      if (data.version !== 1 || !Array.isArray(data.listings)) throw new Error('unexpected shape');
    } catch (error) {
      // Refuse to start rather than overwrite the only record of what is listed where.
      throw new Error(`${this.#file} is unreadable (${(error as Error).message}). Fix or move it, then restart.`);
    }
    this.#data = { ...data, alerts: data.alerts ?? {} };
  }

  all(): Listing[] {
    return structuredClone(this.#data.listings);
  }

  get(id: string): Listing | undefined {
    return structuredClone(this.#data.listings.find((listing) => listing.id === id));
  }

  findByThread(threadTs: string): Listing | undefined {
    return structuredClone(this.#data.listings.find((listing) => listing.threadTs === threadTs));
  }

  get lastSeenTs(): string | undefined {
    return this.#data.lastSeenTs;
  }

  /** Moves the watermark forward, never back. */
  async advanceLastSeenTs(ts: string): Promise<void> {
    await this.#write((data) => advance(data, ts));
  }

  get gmailCursor(): GmailCursor | undefined {
    return this.#data.gmail ? { ...this.#data.gmail } : undefined;
  }

  /** Advances the Gmail UID watermark for the watched mailbox, resetting if mailbox or UIDVALIDITY changed. */
  async setGmailCursor(cursor: GmailCursor): Promise<void> {
    await this.#write((data) => {
      const current = data.gmail;
      if (current && current.mailbox === cursor.mailbox && current.uidValidity === cursor.uidValidity) {
        if (cursor.lastUid > current.lastUid) current.lastUid = cursor.lastUid;
      } else {
        data.gmail = { ...cursor };
      }
    });
  }

  /** Adds the listing unless its Slack message is already tracked. `seenTs` moves the watermark in the same write. */
  insert(listing: Listing, seenTs?: string): Promise<boolean> {
    return this.#write((data) => {
      if (seenTs !== undefined) advance(data, seenTs);
      if (data.listings.some((known) => known.threadTs === listing.threadTs)) return false;
      data.listings.push(structuredClone(listing));
      return true;
    });
  }

  /**
   * Like `insert`, but in the same write also refuses when `isDuplicate` matches a listing already
   * tracked, and returns that one. So two posts of the same link at once cannot both get in.
   */
  insertUnless(
    listing: Listing,
    seenTs: string,
    isDuplicate: (known: Listing) => boolean,
  ): Promise<{ inserted: true } | { inserted: false; existing?: Listing }> {
    return this.#write((data) => {
      advance(data, seenTs);
      if (data.listings.some((known) => known.threadTs === listing.threadTs)) return { inserted: false };
      const existing = data.listings.find(isDuplicate);
      if (existing) return { inserted: false, existing: structuredClone(existing) };
      data.listings.push(structuredClone(listing));
      return { inserted: true };
    });
  }

  /** Read-modify-write under the write lock, so callers can check and claim in one step. */
  async update(id: string, change: (listing: Listing) => void): Promise<Listing> {
    return this.#write((data) => {
      const listing = data.listings.find((candidate) => candidate.id === id);
      if (!listing) throw new Error(`Unknown listing ${id}`);
      change(listing);
      listing.updatedAt = new Date().toISOString();
      return structuredClone(listing);
    });
  }

  /** Records an alert. False if it was already recorded. */
  addAlert(key: string): Promise<boolean> {
    return this.#write((data) => {
      if (Object.hasOwn(data.alerts, key)) return false;
      data.alerts[key] = new Date().toISOString();
      return true;
    });
  }

  async clearAlert(key: string): Promise<void> {
    if (!Object.hasOwn(this.#data.alerts, key)) return;
    await this.#write((data) => {
      delete data.alerts[key];
    });
  }

  #write<T>(change: (data: StoreData) => T): Promise<T> {
    return this.#writes.run(async () => {
      const next = structuredClone(this.#data);
      const result = change(next);
      await mkdir(path.dirname(this.#file), { recursive: true });
      const temp = `${this.#file}.${process.pid}.tmp`;
      try {
        const handle = await open(temp, 'w', 0o600);
        try {
          await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temp, this.#file);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
      this.#data = next; // only after it is safely on disk
      for (const listener of [...this.#listeners]) {
        try {
          listener();
        } catch {
          // Never let a UI subscriber break persistence.
        }
      }
      return result;
    });
  }
}

function advance(data: StoreData, ts: string): void {
  if (!/^\d+\.\d+$/.test(ts)) return;
  if (data.lastSeenTs === undefined || compareTs(ts, data.lastSeenTs) > 0) data.lastSeenTs = ts;
}
