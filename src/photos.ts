import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { DownloadedImage } from './remote-images.ts';
import type { Logger } from './types.ts';

export interface RemotePhotoRef {
  name: string;
  url: string;
}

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

/** Saves uploaded image buffers in order, converting HEIC/HEIF to JPEG when possible. */
export async function savePhotoBuffers(
  files: UploadedPhoto[],
  directory: string,
  log: Logger,
  startIndex = 0,
): Promise<{ photos: string[]; failures: string[] }> {
  await mkdir(directory, { recursive: true });
  const photos: string[] = [];
  const failures: string[] = [];
  for (const [index, file] of files.entries()) {
    try {
      const target = path.join(directory, photoFilename(startIndex + index, file.name, file.contentType));
      await writeFile(target, file.data);
      photos.push(await toJpegIfHeic(target, log));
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
): Promise<{ photos: string[]; failures: string[] }> {
  await mkdir(directory, { recursive: true });
  const photos: string[] = [];
  const failures: string[] = [];
  for (const [index, file] of files.entries()) {
    try {
      const image = await download(file.url);
      const target = path.join(directory, photoFilename(startIndex + index, file.name, image.contentType));
      await writeFile(target, image.data);
      photos.push(await toJpegIfHeic(target, log));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`Photo ${file.name}: ${reason}`);
      failures.push(`${file.name}: ${reason}`);
    }
  }
  return { photos, failures };
}

/** iPhones shoot HEIC, which models and marketplaces often reject. macOS ships `sips` to convert it. */
async function toJpegIfHeic(file: string, log: Logger): Promise<string> {
  if (!/\.hei[cf]$/.test(file)) return file;
  const jpeg = file.replace(/\.hei[cf]$/, '.jpg');
  try {
    await promisify(execFile)('/usr/bin/sips', ['-s', 'format', 'jpeg', file, '--out', jpeg], { timeout: 30_000 });
    await rm(file, { force: true });
    return jpeg;
  } catch (error) {
    log(`Could not convert ${path.basename(file)} to JPEG: ${error instanceof Error ? error.message : String(error)}`);
    return file;
  }
}
