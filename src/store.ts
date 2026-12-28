import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { JobQueue } from './queue.ts';
import type { Listing, Platform } from './types.ts';

export interface GmailCursor {
  mailbox: string;
  uidValidity: number;
  lastUid: number;
}

export interface ExternalSalesState {
  seededAt: string;
  seenKeys: string[];
}

const MAX_EXTERNAL_SEEN_KEYS = 500;

function dedupeCap(keys: readonly string[], existing: readonly string[] = []): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of existing) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  for (const key of keys) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.length > MAX_EXTERNAL_SEEN_KEYS ? out.slice(out.length - MAX_EXTERNAL_SEEN_KEYS) : out;
}

export interface ActiveAlert {
  key: string;
  at: string;
  detail?: string;
}

interface StoreData {
  version: 1;
  listings: Listing[];
  /** Alert key -> time posted, so repeated checks do not repeat the same alert. */
  alerts: Record<string, string>;
  /** Optional latest detail text per active alert key (e.g., sign-in error reason). */
  alertDetails?: Record<string, string>;
  /** Newest Gmail IMAP UID seen in the watched mailbox. */
  gmail?: GmailCursor;
  /** Per-platform baseline and seen keys for untracked (externally created) sales. */
  externalSales?: Partial<Record<Platform, ExternalSalesState>>;
}

/** One JSON file. Writes are serialized and land through temp file + rename. */
export class ListingStore {
  readonly #file: string;
  readonly #writes = new JobQueue();
  readonly #listeners = new Set<() => void>();
  #data: StoreData = { version: 1, listings: [], alerts: {} };
  #byId = new Map<string, Listing>();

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
    this.#rebuildIndex();
  }

  all(): Listing[] {
    return structuredClone(this.#data.listings);
  }

  get(id: string): Listing | undefined {
    const found = this.#byId.get(id);
    return found ? structuredClone(found) : undefined;
  }

  /** Read-only O(1) lookup without cloning. Never mutate the returned object. */
  peek(id: string): Readonly<Listing> | undefined {
    return this.#byId.get(id);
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

  externalSalesState(platform: Platform): ExternalSalesState | undefined {
    const state = this.#data.externalSales?.[platform];
    return state ? structuredClone(state) : undefined;
  }

  async seedExternalSales(
    platform: Platform,
    keys: readonly string[],
    seededAt = new Date().toISOString(),
  ): Promise<void> {
    await this.#write((data) => {
      data.externalSales ??= {};
      data.externalSales[platform] = { seededAt, seenKeys: dedupeCap(keys) };
    });
  }

  async recordExternalSalesSeen(platform: Platform, keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.#write((data) => {
      data.externalSales ??= {};
      const current = data.externalSales[platform];
      const seededAt = current?.seededAt ?? new Date().toISOString();
      data.externalSales[platform] = {
        seededAt,
        seenKeys: dedupeCap(keys, current?.seenKeys ?? []),
      };
    });
  }

  /** Adds the listing unless its ID is already tracked. */
  insert(listing: Listing): Promise<boolean> {
    return this.#write((data) => {
      if (data.listings.some((known) => known.id === listing.id)) return false;
      data.listings.push(structuredClone(listing));
      return true;
    });
  }

  /**
   * Like `insert`, but in the same write also refuses when `isDuplicate` matches a listing already
   * tracked, and returns that one. So two imports of the same link at once cannot both get in.
   */
  insertUnless(
    listing: Listing,
    isDuplicate: (known: Listing) => boolean,
  ): Promise<{ inserted: true } | { inserted: false; existing?: Listing }> {
    return this.#write((data) => {
      if (data.listings.some((known) => known.id === listing.id)) return { inserted: false };
      const existing = data.listings.find(isDuplicate);
      if (existing) return { inserted: false, existing: structuredClone(existing) };
      data.listings.push(structuredClone(listing));
      return { inserted: true };
    });
  }

  /** Read-modify-write under the write lock, so callers can check and claim in one step. */
  async update(id: string, change: (listing: Listing) => void, options?: { touch?: boolean }): Promise<Listing> {
    return this.#write((data) => {
      const listing = data.listings.find((candidate) => candidate.id === id);
      if (!listing) throw new Error(`Unknown listing ${id}`);
      change(listing);
      if (options?.touch !== false) listing.updatedAt = new Date().toISOString();
      return structuredClone(listing);
    });
  }

  /** Removes a listing and its per-listing alerts. Returns the removed listing, or undefined if missing. */
  async delete(id: string): Promise<Listing | undefined> {
    return this.#write((data) => {
      const index = data.listings.findIndex((candidate) => candidate.id === id);
      if (index === -1) return undefined;
      const [removed] = data.listings.splice(index, 1);
      for (const key of Object.keys(data.alerts)) {
        if (key.split(':').includes(id)) {
          delete data.alerts[key];
          if (data.alertDetails) delete data.alertDetails[key];
        }
      }
      return structuredClone(removed);
    });
  }

  /** Returns all currently active alerts with their timestamps and optional details. */
  activeAlerts(): ActiveAlert[] {
    return Object.entries(this.#data.alerts).map(([key, at]) => {
      const detail = this.#data.alertDetails?.[key];
      return { key, at, ...(detail !== undefined ? { detail } : {}) };
    });
  }

  /** Records an alert. False if it was already recorded (still updates stored detail if changed). */
  addAlert(key: string, detail?: string): Promise<boolean> {
    if (
      Object.hasOwn(this.#data.alerts, key) &&
      (detail === undefined || this.#data.alertDetails?.[key] === detail)
    ) {
      return Promise.resolve(false);
    }
    return this.#write((data) => {
      if (Object.hasOwn(data.alerts, key)) {
        if (detail !== undefined && data.alertDetails?.[key] !== detail) {
          (data.alertDetails ??= {})[key] = detail;
        }
        return false;
      }
      data.alerts[key] = new Date().toISOString();
      if (detail !== undefined) (data.alertDetails ??= {})[key] = detail;
      return true;
    });
  }

  async clearAlert(key: string): Promise<void> {
    if (!Object.hasOwn(this.#data.alerts, key) && !this.#data.alertDetails?.[key]) return;
    await this.#write((data) => {
      delete data.alerts[key];
      if (data.alertDetails) {
        delete data.alertDetails[key];
        if (Object.keys(data.alertDetails).length === 0) delete data.alertDetails;
      }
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
      this.#rebuildIndex();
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

  #rebuildIndex(): void {
    const next = new Map<string, Listing>();
    for (const listing of this.#data.listings) next.set(listing.id, listing);
    this.#byId = next;
  }
}
