import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, loadEnvFile, PROJECT_ROOT } from '../src/config.ts';
import { DEFAULT_PHOTO_JPEG_QUALITY, DEFAULT_PHOTO_MAX_DIMENSION, optimizePhoto, removePhotoThumbnail } from '../src/photos.ts';
import { ListingStore } from '../src/store.ts';
import type { Listing, Logger } from '../src/types.ts';

export interface OptimizeExistingOptions {
  dataDir: string;
  maxDimension?: number;
  jpegQuality?: number;
  dryRun?: boolean;
  log?: Logger;
}

export interface OptimizeExistingSummary {
  scanned: number;
  optimized: number;
  skipped: number;
  renamed: number;
  beforeBytes: number;
  afterBytes: number;
  bytesSaved: number;
}

function isListingBusy(listing: Listing): boolean {
  if (listing.status === 'drafting' || listing.status === 'publishing') return true;
  return Object.values(listing.platforms).some(
    (state) =>
      state &&
      (state.status === 'queued' ||
        state.status === 'publishing' ||
        state.update?.status === 'queued' ||
        state.update?.status === 'updating' ||
        state.delist?.status === 'pending'),
  );
}

function isServerRunning(dataDir: string): number | null {
  const lockFile = path.join(dataDir, 'app.lock');
  if (!existsSync(lockFile)) return null;
  const pid = Number(readFileSync(lockFile, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return null;
  }
  try {
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 }).trim();
    if (!command) return null;
    if (command.includes('src/index.ts') || command.includes(PROJECT_ROOT)) return pid;
    return null;
  } catch {
    return pid;
  }
}

export async function optimizeExistingPhotos(options: OptimizeExistingOptions): Promise<OptimizeExistingSummary> {
  const {
    dataDir,
    maxDimension = DEFAULT_PHOTO_MAX_DIMENSION,
    jpegQuality = DEFAULT_PHOTO_JPEG_QUALITY,
    dryRun = false,
    log = (message: string) => console.log(message),
  } = options;

  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  await store.load();
  const listings = store.all();

  if (!dryRun) {
    const busy = listings.filter(isListingBusy);
    if (busy.length > 0) {
      throw new Error(
        `Refusing to optimize photos while ${busy.length} listing(s) are busy (${busy.map((l) => l.id).join(', ')}). Finish active jobs first or pass --dry-run.`,
      );
    }
  }

  const seen = new Set<string>();
  const summary: OptimizeExistingSummary = {
    scanned: 0,
    optimized: 0,
    skipped: 0,
    renamed: 0,
    beforeBytes: 0,
    afterBytes: 0,
    bytesSaved: 0,
  };
  const renames = new Map<string, string>();
  const tempDir = dryRun ? await mkdtemp(path.join(tmpdir(), 'crosslister-optimize-dryrun-')) : null;

  try {
    for (const listing of listings) {
      for (const filePath of listing.photos) {
        const resolved = path.resolve(filePath);
        if (seen.has(resolved)) continue;
        seen.add(resolved);

        try {
          await stat(resolved);
        } catch {
          log(`Skipping missing file: ${filePath}`);
          summary.skipped += 1;
          continue;
        }

        summary.scanned += 1;
        if (dryRun && tempDir) {
          const copyPath = path.join(tempDir, `${summary.scanned}-${path.basename(resolved)}`);
          await copyFile(resolved, copyPath);
          const result = await optimizePhoto(copyPath, { maxDimension, jpegQuality }, log);
          summary.beforeBytes += result.beforeBytes;
          summary.afterBytes += result.afterBytes;
          if (result.changed) {
            summary.optimized += 1;
            if (path.extname(result.file) !== path.extname(copyPath)) summary.renamed += 1;
          } else {
            summary.skipped += 1;
          }
          await rm(result.file, { force: true }).catch(() => {});
          await rm(copyPath, { force: true }).catch(() => {});
        } else {
          const result = await optimizePhoto(resolved, { maxDimension, jpegQuality }, log);
          summary.beforeBytes += result.beforeBytes;
          summary.afterBytes += result.afterBytes;
          if (result.changed) {
            summary.optimized += 1;
            await removePhotoThumbnail(resolved);
            if (result.file !== resolved) {
              await removePhotoThumbnail(result.file);
              summary.renamed += 1;
              renames.set(resolved, result.file);
            }
          } else {
            summary.skipped += 1;
          }
        }
      }
    }

    if (!dryRun && renames.size > 0) {
      for (const listing of listings) {
        const hasRename = listing.photos.some((p) => renames.has(path.resolve(p)));
        if (!hasRename) continue;
        await store.update(
          listing.id,
          (entry) => {
            entry.photos = entry.photos.map((p) => renames.get(path.resolve(p)) ?? p);
          },
          { touch: false },
        );
      }
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  summary.bytesSaved = Math.max(0, summary.beforeBytes - summary.afterBytes);
  return summary;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function parseArgs(argv: string[]): { dryRun: boolean; maxDimension?: number; jpegQuality?: number; dataDir?: string } {
  let dryRun = false;
  let maxDimension: number | undefined;
  let jpegQuality: number | undefined;
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--max-dimension' && argv[i + 1]) {
      maxDimension = Number(argv[++i]);
    } else if (arg === '--quality' && argv[i + 1]) {
      jpegQuality = Number(argv[++i]);
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = path.resolve(argv[++i]!);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return { dryRun, maxDimension, jpegQuality, dataDir };
}

async function main(): Promise<void> {
  loadEnvFile(path.join(PROJECT_ROOT, '.env'));
  const config = loadConfig();
  const args = parseArgs(process.argv.slice(2));
  const dataDir = args.dataDir ?? config.dataDir;
  const maxDimension = args.maxDimension ?? config.photoMaxDimension;
  const jpegQuality = args.jpegQuality ?? config.photoJpegQuality;

  if (!args.dryRun) {
    const runningPid = isServerRunning(dataDir);
    if (runningPid !== null) {
      throw new Error(
        `Crosslister is currently running (pid ${runningPid}). Stop it first (scripts/launchd.sh uninstall) before optimizing live photos, or pass --dry-run.`,
      );
    }
  }

  const label = args.dryRun ? '[dry-run] ' : '';
  console.log(`${label}Optimizing photos in ${dataDir} (max ${maxDimension}px, sips JPEG quality ${jpegQuality})...`);
  const summary = await optimizeExistingPhotos({ dataDir, maxDimension, jpegQuality, dryRun: args.dryRun });
  const pct = summary.beforeBytes > 0 ? ((summary.bytesSaved / summary.beforeBytes) * 100).toFixed(1) : '0.0';
  console.log(
    `${label}Done: scanned ${summary.scanned}, optimized ${summary.optimized}, skipped ${summary.skipped}` +
      (summary.renamed > 0 ? `, renamed ${summary.renamed}` : '') +
      `. Size: ${formatMb(summary.beforeBytes)} -> ${formatMb(summary.afterBytes)} (saved ${formatMb(summary.bytesSaved)}, ${pct}%).`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
