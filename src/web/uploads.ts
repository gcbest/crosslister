import type { IncomingMessage } from 'node:http';
import type { UploadedPhoto } from '../photos.ts';
import { MAX_IMPORTED_PHOTOS } from '../platforms.ts';
import { MAX_IMAGE_BYTES } from '../remote-images.ts';
import { MAX_VIDEO_BYTES, MAX_VIDEOS_PER_LISTING } from '../videos.ts';
import type { UploadedVideo } from '../videos.ts';

export const MAX_JSON_BYTES = 256 * 1024;
export const MAX_UPLOAD_TOTAL_BYTES = 250 * 1024 * 1024;
export const MAX_PHOTOS_PER_UPLOAD = MAX_IMPORTED_PHOTOS;
export const MAX_VIDEOS_PER_UPLOAD = MAX_VIDEOS_PER_LISTING;

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']);
const MP4_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'avc1',
  'mp41',
  'mp42',
  'm4v ',
  'm4vh',
  'm4vp',
  'f4v ',
  'dash',
  'msnv',
  'ndas',
  'ndsc',
  'ndsh',
  'ndsm',
  'ndsp',
  'ndss',
  'ndxc',
  'ndxh',
  'ndxm',
  'ndxp',
  'ndxs',
]);
const THREE_GP_BRANDS = new Set(['3gp4', '3gp5', '3gp6', '3gp7', '3gp8', '3gp9', '3g2a', '3g2b', '3g2c']);

/**
 * Inspects file magic bytes to verify an upload is a genuine supported video format
 * (MP4, QuickTime MOV, WebM, 3GP). Rejects images, scripts, HTML, and arbitrary binaries.
 */
export function detectVideoType(data: Buffer): string | null {
  if (data.length < 12) return null;
  // WebM / Matroska EBML header: 1A 45 DF A3
  if (data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) {
    return 'video/webm';
  }
  // ISO BMFF `ftyp` box at byte 4
  if (data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
    const majorBrand = data.subarray(8, 12).toString('ascii').toLowerCase();
    if (HEIF_BRANDS.has(majorBrand)) return null;
    if (majorBrand === 'qt  ') return 'video/quicktime';
    if (THREE_GP_BRANDS.has(majorBrand)) return 'video/3gpp';
    if (MP4_BRANDS.has(majorBrand)) return 'video/mp4';
    // Check compatible brands in the ftyp box (starting at byte 16, 4 bytes each).
    const boxSize = Math.min(data.readUInt32BE(0) || 64, data.length, 64);
    for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
      const compat = data.subarray(offset, offset + 4).toString('ascii').toLowerCase();
      if (compat === 'qt  ') return 'video/quicktime';
      if (THREE_GP_BRANDS.has(compat)) return 'video/3gpp';
      if (MP4_BRANDS.has(compat)) return 'video/mp4';
    }
  }
  return null;
}

/**
 * Inspects file magic bytes to verify an upload is a genuine supported image format
 * (JPEG, PNG, GIF, WebP, HEIC/HEIF). Rejects SVG, HTML, scripts, and arbitrary binaries.
 */
export function detectImageType(data: Buffer): string | null {
  if (data.length < 12) return null;
  // JPEG: FF D8 FF
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47 &&
    data[4] === 0x0d &&
    data[5] === 0x0a &&
    data[6] === 0x1a &&
    data[7] === 0x0a
  ) {
    return 'image/png';
  }
  // GIF: GIF87a or GIF89a
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38 && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return 'image/webp';
  }
  // HEIC / HEIF: ISO BMFF `ftyp` box at byte 4
  if (data[4] === 0x66 && data[5] === 0x74 && data[6] === 0x79 && data[7] === 0x70) {
    const brand = data.subarray(8, 12).toString('ascii').toLowerCase();
    if (HEIF_BRANDS.has(brand)) return brand.startsWith('hei') || brand.startsWith('hev') ? 'image/heic' : 'image/heif';
  }
  return null;
}

export async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    throw new HttpError(413, `Request too large (limit ${formatBytes(maxBytes)}).`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, `Request too large (limit ${formatBytes(maxBytes)}).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BYTES): Promise<Record<string, unknown>> {
  const raw = (await readBody(req, maxBytes)).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'Expected a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

export interface MultipartLimits {
  maxTotalBytes?: number;
  maxPhotoBytes?: number;
  maxPhotos?: number;
  maxVideoBytes?: number;
  maxVideos?: number;
}

export interface ParsedMultipart {
  fields: Record<string, string>;
  photos: UploadedPhoto[];
  videos: UploadedVideo[];
}

export async function parseMultipartUpload(req: IncomingMessage, limits: MultipartLimits = {}): Promise<ParsedMultipart> {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
    throw new HttpError(400, 'Expected multipart/form-data.');
  }
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_UPLOAD_TOTAL_BYTES;
  const maxPhotoBytes = limits.maxPhotoBytes ?? MAX_IMAGE_BYTES;
  const maxPhotos = limits.maxPhotos ?? MAX_PHOTOS_PER_UPLOAD;
  const maxVideoBytes = limits.maxVideoBytes ?? MAX_VIDEO_BYTES;
  const maxVideos = limits.maxVideos ?? MAX_VIDEOS_PER_UPLOAD;

  const body = await readBody(req, maxTotalBytes);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
  } catch {
    throw new HttpError(400, 'Could not parse multipart form upload.');
  }

  const fields: Record<string, string> = {};
  const photos: UploadedPhoto[] = [];
  const videos: UploadedVideo[] = [];

  for (const [key, value] of form.entries()) {
    if (typeof value === 'string') {
      fields[key] = value;
      continue;
    }
    if (value.size === 0) continue; // ignore empty file inputs
    const declaredType = (value.type || '').split(';')[0]!.trim().toLowerCase();
    if (declaredType === 'image/svg+xml') {
      throw new HttpError(400, `Unsupported image format for "${value.name || 'image'}" (SVG is not allowed).`);
    }
    const maxSingleBytes = Math.max(maxPhotoBytes, maxVideos > 0 ? maxVideoBytes : 0);
    if (value.size > maxSingleBytes) {
      throw new HttpError(413, `File "${value.name || 'upload'}" is too large (limit ${formatBytes(maxSingleBytes)}).`);
    }
    const data = Buffer.from(await value.arrayBuffer());
    const detectedImage = detectImageType(data);
    if (detectedImage) {
      if (maxPhotos <= 0) {
        throw new HttpError(400, `Photos are not accepted on this endpoint.`);
      }
      if (photos.length >= maxPhotos) {
        throw new HttpError(400, `Too many photos (maximum ${maxPhotos} per upload).`);
      }
      if (value.size > maxPhotoBytes) {
        throw new HttpError(413, `Photo "${value.name || 'image'}" is too large (limit ${formatBytes(maxPhotoBytes)}).`);
      }
      photos.push({
        name: value.name || `photo-${photos.length + 1}`,
        data,
        contentType: detectedImage,
      });
      continue;
    }
    const detectedVideo = maxVideos > 0 ? detectVideoType(data) : null;
    if (detectedVideo) {
      if (videos.length >= maxVideos) {
        throw new HttpError(400, `Too many videos (maximum ${maxVideos} per upload).`);
      }
      if (value.size > maxVideoBytes) {
        throw new HttpError(413, `Video "${value.name || 'video'}" is too large (limit ${formatBytes(maxVideoBytes)}).`);
      }
      videos.push({
        name: value.name || `video-${videos.length + 1}`,
        data,
        contentType: detectedVideo,
      });
      continue;
    }
    throw new HttpError(
      400,
      maxVideos > 0
        ? `File "${value.name || 'upload'}" is not a supported image or video (use JPEG, PNG, WebP, GIF, HEIC, MP4, MOV, or WebM).`
        : `File "${value.name || 'image'}" is not a supported image (use JPEG, PNG, WebP, GIF, or HEIC).`,
    );
  }

  return { fields, photos, videos };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
