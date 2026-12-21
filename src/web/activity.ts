import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { JobQueue } from '../queue.ts';
import type { Logger } from '../types.ts';

export interface ActivityEntry {
  id: string;
  at: string;
  role: 'user' | 'bot';
  listingId?: string;
  text: string;
}

const MAX_ACTIVITY_ENTRIES = 300;

export interface ActivityLogOptions {
  file?: string;
  log?: Logger;
}

export class ActivityLog {
  readonly #file: string | undefined;
  readonly #log: Logger;
  readonly #writes = new JobQueue();
  readonly #listeners = new Set<(entry: ActivityEntry) => void>();
  #entries: ActivityEntry[] = [];

  constructor(options: ActivityLogOptions = {}) {
    this.#file = options.file;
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
        .map((entry) => ({
          id: entry.id,
          at: entry.at,
          role: entry.role,
          ...(typeof entry.listingId === 'string' ? { listingId: entry.listingId } : {}),
          text: entry.text,
        }))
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

  forListing(listingId: string): ActivityEntry[] {
    return this.#entries.filter((entry) => entry.listingId === listingId).map((entry) => ({ ...entry }));
  }

  subscribe(listener: (entry: ActivityEntry) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  record(input: { role: 'user' | 'bot'; text: string; listingId?: string }): ActivityEntry {
    const entry: ActivityEntry = {
      id: `${Date.now()}-${randomBytes(4).toString('hex')}`,
      at: new Date().toISOString(),
      role: input.role,
      ...(input.listingId ? { listingId: input.listingId } : {}),
      text: input.text.trim(),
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

  removeListing(listingId: string): boolean {
    const before = this.#entries.length;
    this.#entries = this.#entries.filter((entry) => entry.listingId !== listingId);
    if (this.#entries.length === before) return false;
    if (this.#file) {
      const snapshot = this.all();
      void this.#persist(snapshot).catch((error: unknown) => {
        this.#log(`Could not save activity log: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    return true;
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
