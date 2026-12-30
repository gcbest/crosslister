import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from './types.ts';

export const MAX_VIDEOS_PER_LISTING = 5;
/** 150 MB per video (matches eBay's listing video limit). */
export const MAX_VIDEO_BYTES = 150 * 1024 * 1024;

const VIDEO_EXTENSIONS: Record<string, string> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'video/3gpp': '3gp',
  'video/3gpp2': '3g2',
};

export interface UploadedVideo {
  name: string;
  data: Buffer;
  contentType: string;
}

/** "../My Clip (1).MOV", video/quicktime -> "01-my-clip-1.mov" */
export function videoFilename(index: number, name: string, contentType: string): string {
  const base = path.posix.basename(name.replace(/\\/g, '/')).replace(/\.[^.]*$/, '');
  const safe = base
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const extension =
    VIDEO_EXTENSIONS[contentType] ?? contentType.replace(/^video\//, '').replace(/[^a-z0-9]/g, '').slice(0, 8);
  return `${String(index + 1).padStart(2, '0')}-${safe || 'video'}.${extension || 'mp4'}`;
}

/** Next 0-based index for appended videos, never colliding with existing numbered files. */
export function nextVideoIndex(existingPaths: readonly string[]): number {
  let next = existingPaths.length;
  for (const file of existingPaths) {
    const match = /^(\d+)-/.exec(path.basename(file));
    if (match) next = Math.max(next, Number(match[1]));
  }
  return next;
}

/** Saves uploaded video buffers in order and reports any failures. */
export async function saveVideoBuffers(
  files: UploadedVideo[],
  directory: string,
  log: Logger,
  startIndex = 0,
): Promise<{ videos: string[]; failures: string[] }> {
  await mkdir(directory, { recursive: true });
  const videos: string[] = [];
  const failures: string[] = [];
  for (const [index, file] of files.entries()) {
    try {
      const target = path.join(directory, videoFilename(startIndex + index, file.name, file.contentType));
      await writeFile(target, file.data);
      videos.push(target);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`Video ${file.name}: ${reason}`);
      failures.push(`${file.name}: ${reason}`);
    }
  }
  return { videos, failures };
}
