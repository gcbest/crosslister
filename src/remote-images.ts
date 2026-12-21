import { IMAGE_HOST_DOMAINS } from './platforms.ts';

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

export interface DownloadedImage {
  data: Buffer;
  contentType: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Where marketplace listing photos are served from. Only these are ever fetched, on every redirect
 * hop too, so a link copied off a page can never reach this Mac's network or anything else.
 */
export { IMAGE_HOST_DOMAINS };

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 30_000;

/** True for an https URL on a marketplace image host, with no credentials and the default port. */
export function isAllowedImageUrl(value: string | URL): boolean {
  let url: URL;
  try {
    url = typeof value === 'string' ? new URL(value) : value;
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return IMAGE_HOST_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export interface RemoteImageOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
  maxBytes?: number;
}

/**
 * Downloads one listing photo from a marketplace image host. Sends no credentials, follows at most
 * a few redirects (each checked again), and accepts only a non-empty raster image under the size cap.
 */
export async function fetchRemoteImage(url: string, options: RemoteImageOptions = {}): Promise<DownloadedImage> {
  const fetchFn = options.fetch ?? fetch;
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    throw new Error('Not a valid photo link');
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isAllowedImageUrl(current)) throw new Error(`Refusing to download a photo from ${current.protocol}//${current.hostname}`);
    const response = await fetchFn(current.href, {
      headers: { Accept: 'image/jpeg,image/png,image/webp,image/*;q=0.8' },
      redirect: 'manual',
      credentials: 'omit',
      signal,
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new Error(`Photo redirect (HTTP ${response.status}) had no location`);
      current = new URL(location, current);
      continue;
    }
    const declared = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const problem =
      response.status !== 200
        ? `Photo download failed: HTTP ${response.status}`
        : !declared.startsWith('image/') || declared === 'image/svg+xml'
          ? `Expected a photo but got ${declared || 'no content type'}`
          : Number(response.headers.get('content-length')) > maxBytes
            ? 'Photo is too large'
            : '';
    if (problem) {
      await response.body?.cancel();
      throw new Error(problem);
    }
    const data = await readCapped(response, maxBytes);
    if (data.length === 0) throw new Error('Photo was empty');
    const contentType = sniffImage(data);
    if (!contentType) throw new Error('Photo is not a JPEG, PNG, WebP, GIF, HEIC or AVIF image');
    return { data, contentType };
  }
  throw new Error('Too many redirects while downloading a photo');
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error('Photo is too large'); // leaving the loop cancels the stream
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** The real type from the first bytes, so an HTML page or script labelled as an image is refused. */
export function sniffImage(data: Buffer): string | undefined {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (/^GIF8[79]a/.test(data.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = data.subarray(8, 12).toString('latin1');
    if (/^avi[fs]$/.test(brand)) return 'image/avif';
    if (/^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(brand)) return 'image/heic';
  }
  return undefined;
}
