import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DownloadedImage } from './remote-images.ts';
import type { Logger } from './types.ts';

export const DEFAULT_PHOTO_MAX_DIMENSION = 1600;
/** macOS `sips` formatOptions scale (~libjpeg Q=84 on typical photos). */
export const DEFAULT_PHOTO_JPEG_QUALITY = 60;
export const THUMBS_DIR_NAME = '.thumbs';
export const DEFAULT_THUMB_MAX_DIMENSION = 400;
export const DEFAULT_THUMB_JPEG_QUALITY = 55;
const MAX_CONCURRENT_THUMBS = 4;
const SMALL_PHOTO_SKIP_THUMB_BYTES = 32 * 1024;

export interface PhotoOptimizeOptions {
  /** Max pixel length of the long edge (0 disables resizing and JPEG compression). */
  maxDimension?: number;
  /** macOS `sips` JPEG quality (1-100). */
  jpegQuality?: number;
  /** Override path to `sips` (mainly for testing). */
  sipsBin?: string;
}

export interface PhotoThumbOptions {
  /** Max pixel length of the long edge (0 disables thumbnails). */
  maxDimension?: number;
  /** macOS `sips` JPEG quality (1-100). */
  jpegQuality?: number;
  /** Override path to `sips` (mainly for testing). */
  sipsBin?: string;
}

export interface PhotoOptimizeResult {
  file: string;
  changed: boolean;
  beforeBytes: number;
  afterBytes: number;
}

export interface RemotePhotoRef {
  name: string;
  url: string;
}

const execFileAsync = promisify(execFile);

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

/** "../My Pic (1).JPG", image/jpeg -> "01-my-pic-1.jpg" */
export function photoFilename(index: number, name: string, contentType: string): string {
  const base = path.posix.basename(name.replace(/\\/g, '/')).replace(/\.[^.]*$/, '');
  const safe = base
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const extension = EXTENSIONS[contentType] ?? contentType.replace(/^image\//, '').replace(/[^a-z0-9]/g, '').slice(0, 8);
  return `${String(index + 1).padStart(2, '0')}-${safe || 'photo'}.${extension || 'img'}`;
}

/**
 * Generates a fresh, cache-busting filename for a cropped replacement of an existing photo,
 * preserving its leading numeric prefix and stripping any prior `-crop-xxxxxx` suffix.
 */
export function croppedPhotoFilename(existingFilename: string, contentType: string, token?: string): string {
  const baseName = path.posix.basename(existingFilename.replace(/\\/g, '/')).replace(/\.[^.]*$/, '');
  const stripped = baseName.replace(/-crop-[0-9a-f]{6}$/i, '');
  const prefixMatch = /^(\d+)-([\s\S]*)$/.exec(stripped);
  const prefix = prefixMatch ? `${prefixMatch[1]}-` : '';
  const body = (prefixMatch ? prefixMatch[2]! : stripped)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const extension = EXTENSIONS[contentType] ?? contentType.replace(/^image\//, '').replace(/[^a-z0-9]/g, '').slice(0, 8);
  const suffix = token ?? randomBytes(3).toString('hex');
  return `${prefix}${body || 'photo'}-crop-${suffix}.${extension || 'jpg'}`;
}

/** Next 0-based index for appended photos, never colliding with existing numbered files. */
export function nextPhotoIndex(existingPaths: string[]): number {
  let next = existingPaths.length;
  for (const file of existingPaths) {
    const match = /^(\d+)-/.exec(path.basename(file));
    if (match) next = Math.max(next, Number(match[1]));
  }
  return next;
}

export interface UploadedPhoto {
  name: string;
  data: Buffer;
  contentType: string;
}

/** Saves uploaded image buffers in order, converting HEIC/HEIF and optimizing size via `sips`. */
export async function savePhotoBuffers(
  files: UploadedPhoto[],
  directory: string,
  log: Logger,
  startIndex = 0,
  optimize?: PhotoOptimizeOptions,
): Promise<{ photos: string[]; failures: string[] }> {
  await mkdir(directory, { recursive: true });
  const photos: string[] = [];
  const failures: string[] = [];
  for (const [index, file] of files.entries()) {
    try {
      const target = path.join(directory, photoFilename(startIndex + index, file.name, file.contentType));
      await writeFile(target, file.data);
      photos.push((await optimizePhoto(target, optimize, log)).file);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`Photo ${file.name}: ${reason}`);
      failures.push(`${file.name}: ${reason}`);
    }
  }
  return { photos, failures };
}

/** Saves every image it can, in order, and reports the ones it could not. */
export async function savePhotos(
  files: RemotePhotoRef[],
  directory: string,
  download: (url: string) => Promise<DownloadedImage>,
  log: Logger,
  startIndex = 0,
  optimize?: PhotoOptimizeOptions,
): Promise<{ photos: string[]; failures: string[] }> {
  await mkdir(directory, { recursive: true });
  const photos: string[] = [];
  const failures: string[] = [];
  for (const [index, file] of files.entries()) {
    try {
      const image = await download(file.url);
      const target = path.join(directory, photoFilename(startIndex + index, file.name, image.contentType));
      await writeFile(target, image.data);
      photos.push((await optimizePhoto(target, optimize, log)).file);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`Photo ${file.name}: ${reason}`);
      failures.push(`${file.name}: ${reason}`);
    }
  }
  return { photos, failures };
}

/**
 * Resizes and compresses a saved photo using macOS `sips` (no extra dependencies).
 * - Converts HEIC/HEIF to JPEG for marketplace compatibility.
 * - Never upscales images smaller than `maxDimension`.
 * - Preserves transparency on PNGs with alpha.
 * - Skips GIFs and leaves files untouched when already compact (idempotent).
 */
export async function optimizePhoto(
  file: string,
  options: PhotoOptimizeOptions = {},
  log: Logger = () => {},
): Promise<PhotoOptimizeResult> {
  const beforeBytes = (await stat(file)).size;
  const unchanged: PhotoOptimizeResult = { file, changed: false, beforeBytes, afterBytes: beforeBytes };
  const ext = path.extname(file).toLowerCase();
  if (ext === '.gif') return unchanged;

  const isHeic = ext === '.heic' || ext === '.heif';
  const maxDimension = options.maxDimension ?? DEFAULT_PHOTO_MAX_DIMENSION;
  const jpegQuality = options.jpegQuality ?? DEFAULT_PHOTO_JPEG_QUALITY;
  const sipsBin = options.sipsBin ?? '/usr/bin/sips';

  if (maxDimension <= 0 && !isHeic) return unchanged;

  let pixelWidth = 0;
  let pixelHeight = 0;
  let hasAlpha = false;
  let inspected = false;
  try {
    const { stdout } = await execFileAsync(
      sipsBin,
      ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'hasAlpha', file],
      { timeout: 30_000 },
    );
    const widthMatch = /pixelWidth:\s*(\d+)/.exec(stdout);
    const heightMatch = /pixelHeight:\s*(\d+)/.exec(stdout);
    const alphaMatch = /hasAlpha:\s*(yes|no)/i.exec(stdout);
    if (widthMatch && heightMatch) {
      pixelWidth = Number(widthMatch[1]);
      pixelHeight = Number(heightMatch[1]);
      hasAlpha = alphaMatch?.[1]?.toLowerCase() === 'yes';
      inspected = pixelWidth > 0 && pixelHeight > 0;
    }
  } catch {
    inspected = false;
  }

  if (!inspected) {
    if (!isHeic) return unchanged;
    const jpeg = file.replace(/\.hei[cf]$/i, '.jpg');
    if (jpeg !== file && existsSync(jpeg)) return unchanged;
    const tempOut = makeTempPhotoPath(jpeg, 'jpg');
    try {
      await execFileAsync(sipsBin, ['-s', 'format', 'jpeg', file, '--out', tempOut], { timeout: 30_000 });
      const afterBytes = (await stat(tempOut)).size;
      if (afterBytes <= 0) return unchanged;
      await rename(tempOut, jpeg);
      if (jpeg !== file) await rm(file, { force: true });
      return { file: jpeg, changed: true, beforeBytes, afterBytes };
    } catch (error) {
      log(`Could not convert ${path.basename(file)} to JPEG: ${error instanceof Error ? error.message : String(error)}`);
      return unchanged;
    } finally {
      await rm(tempOut, { force: true }).catch(() => {});
    }
  }

  const needsResize = maxDimension > 0 && Math.max(pixelWidth, pixelHeight) > maxDimension;
  const keepPng = ext === '.png' && hasAlpha;
  if (keepPng && !needsResize) return unchanged;

  const targetFormat = keepPng ? 'png' : 'jpeg';
  const finalExt = keepPng ? 'png' : 'jpg';
  const finalPath = keepPng || ext === '.jpg' || ext === '.jpeg' ? file : file.replace(/\.[^.]+$/, '.jpg');
  if (finalPath !== file && existsSync(finalPath)) return unchanged;

  const args: string[] = [];
  if (needsResize) args.push('-Z', String(maxDimension));
  args.push('-s', 'format', targetFormat);
  if (targetFormat === 'jpeg') args.push('-s', 'formatOptions', String(jpegQuality));
  const tempOut = makeTempPhotoPath(finalPath, finalExt);
  args.push(file, '--out', tempOut);

  try {
    await execFileAsync(sipsBin, args, { timeout: 30_000 });
    const afterBytes = (await stat(tempOut)).size;
    if (afterBytes <= 0) return unchanged;
    const accept = isHeic || needsResize || afterBytes < beforeBytes * 0.95;
    if (!accept) return unchanged;
    await rename(tempOut, finalPath);
    if (finalPath !== file) await rm(file, { force: true });
    return { file: finalPath, changed: true, beforeBytes, afterBytes };
  } catch (error) {
    log(`Could not optimize ${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
    return unchanged;
  } finally {
    await rm(tempOut, { force: true }).catch(() => {});
  }
}

function makeTempPhotoPath(targetFile: string, ext: string): string {
  return path.join(
    path.dirname(targetFile),
    `.${path.basename(targetFile)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp.${ext}`,
  );
}

/** Deterministic cache path for a photo's thumbnail inside `<photoDir>/.thumbs/`. */
export function thumbnailPath(sourceFile: string): string {
  const resolved = path.resolve(sourceFile);
  const ext = path.extname(resolved).toLowerCase();
  const base = path.basename(resolved, path.extname(resolved));
  const thumbExt = ext === '.png' ? '.png' : '.jpg';
  return path.join(path.dirname(resolved), THUMBS_DIR_NAME, `${base}${thumbExt}`);
}

/** Best-effort removal of a cached thumbnail when its source photo is deleted or modified. */
export async function removePhotoThumbnail(sourceFile: string): Promise<void> {
  await rm(thumbnailPath(sourceFile), { force: true }).catch(() => {});
}

let activeThumbJobs = 0;
const thumbWaiters: (() => void)[] = [];
const inFlightThumbs = new Map<string, Promise<string | null>>();

async function withThumbSlot<T>(work: () => Promise<T>): Promise<T> {
  if (activeThumbJobs >= MAX_CONCURRENT_THUMBS) {
    await new Promise<void>((resolve) => {
      thumbWaiters.push(resolve);
    });
  }
  activeThumbJobs += 1;
  try {
    return await work();
  } finally {
    activeThumbJobs -= 1;
    const next = thumbWaiters.shift();
    if (next) next();
  }
}

async function isFreshThumbnail(target: string, sourceMtimeMs: number): Promise<boolean> {
  try {
    const thumbStat = await stat(target);
    return thumbStat.size > 0 && thumbStat.mtimeMs >= sourceMtimeMs;
  } catch {
    return false;
  }
}

/**
 * Generates (or reuses) a cached thumbnail under `<photoDir>/.thumbs/` via macOS `sips`.
 * Returns `null` if thumbnails are disabled, unsupported, invalid, or no smaller than the original.
 */
export async function ensurePhotoThumbnail(
  sourceFile: string,
  options: PhotoThumbOptions = {},
  log: Logger = () => {},
): Promise<string | null> {
  const resolved = path.resolve(sourceFile);
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.gif') return null;

  const maxDimension = options.maxDimension ?? DEFAULT_THUMB_MAX_DIMENSION;
  const jpegQuality = options.jpegQuality ?? DEFAULT_THUMB_JPEG_QUALITY;
  const sipsBin = options.sipsBin ?? '/usr/bin/sips';
  if (maxDimension <= 0) return null;

  let sourceStat: Awaited<ReturnType<typeof stat>>;
  try {
    sourceStat = await stat(resolved);
  } catch {
    return null;
  }

  const target = thumbnailPath(resolved);
  if (await isFreshThumbnail(target, sourceStat.mtimeMs)) {
    return target;
  }

  const key = `${resolved}:${maxDimension}:${jpegQuality}:${sipsBin}`;
  const existing = inFlightThumbs.get(key);
  if (existing) return existing;

  const task = withThumbSlot(async (): Promise<string | null> => {
    let latestSourceStat: Awaited<ReturnType<typeof stat>>;
    try {
      latestSourceStat = await stat(resolved);
    } catch {
      return null;
    }
    if (await isFreshThumbnail(target, latestSourceStat.mtimeMs)) {
      return target;
    }

    let pixelWidth = 0;
    let pixelHeight = 0;
    try {
      const { stdout } = await execFileAsync(
        sipsBin,
        ['-g', 'pixelWidth', '-g', 'pixelHeight', resolved],
        { timeout: 15_000 },
      );
      const widthMatch = /pixelWidth:\s*(\d+)/.exec(stdout);
      const heightMatch = /pixelHeight:\s*(\d+)/.exec(stdout);
      if (!widthMatch || !heightMatch) return null;
      pixelWidth = Number(widthMatch[1]);
      pixelHeight = Number(heightMatch[1]);
      if (!(pixelWidth > 0 && pixelHeight > 0)) return null;
    } catch {
      return null;
    }

    const needsResize = Math.max(pixelWidth, pixelHeight) > maxDimension;
    if (!needsResize && latestSourceStat.size <= SMALL_PHOTO_SKIP_THUMB_BYTES) return null;

    const keepPng = ext === '.png';
    const targetFormat = keepPng ? 'png' : 'jpeg';
    const finalExt = keepPng ? 'png' : 'jpg';
    const tempOut = makeTempPhotoPath(target, finalExt);

    try {
      await mkdir(path.dirname(target), { recursive: true });
      const args: string[] = [];
      if (needsResize) args.push('-Z', String(maxDimension));
      args.push('-s', 'format', targetFormat);
      if (targetFormat === 'jpeg') args.push('-s', 'formatOptions', String(jpegQuality));
      args.push(resolved, '--out', tempOut);
      await execFileAsync(sipsBin, args, { timeout: 15_000 });
      const afterBytes = (await stat(tempOut)).size;
      if (afterBytes <= 0 || afterBytes >= latestSourceStat.size) return null;
      await rename(tempOut, target);
      return target;
    } catch (error) {
      log(`Could not generate thumbnail for ${path.basename(resolved)}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      await rm(tempOut, { force: true }).catch(() => {});
    }
  }).finally(() => {
    inFlightThumbs.delete(key);
  });

  inFlightThumbs.set(key, task);
  return task;
}
