export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SlackApiOptions {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_REDIRECTS = 5;
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

export class SlackApiError extends Error {
  readonly code: string;
  constructor(method: string, code: string) {
    super(`Slack ${method} failed: ${code}`);
    this.code = code;
  }
}

export interface DownloadedImage {
  data: Buffer;
  contentType: string;
}

/** Calls a Slack Web API method, waiting out HTTP 429s. Also used to open Socket Mode connections. */
export async function callSlack(
  method: string,
  token: string,
  body: Record<string, unknown> = {},
  options: SlackApiOptions = {},
): Promise<Record<string, unknown>> {
  const fetchFn = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchFn(`https://slack.com/api/${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    if (response.status === 429) {
      await response.body?.cancel();
      if (attempt >= MAX_RATE_LIMIT_RETRIES) throw new SlackApiError(method, 'ratelimited');
      const seconds = Number(response.headers.get('retry-after'));
      await sleep((Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) : 1) * 1000);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new SlackApiError(method, `http_${response.status}`);
    }
    const json = (await response.json()) as Record<string, unknown>;
    if (json['ok'] !== true) throw new SlackApiError(method, String(json['error'] ?? 'unknown_error'));
    return json;
  }
}

export class SlackApi {
  readonly #token: string;
  readonly #options: SlackApiOptions;

  constructor(token: string, options: SlackApiOptions = {}) {
    this.#token = token;
    this.#options = options;
  }

  async authTest(): Promise<{ userId: string; botId?: string }> {
    const json = await callSlack('auth.test', this.#token, {}, this.#options);
    if (typeof json['user_id'] !== 'string') throw new SlackApiError('auth.test', 'missing_user_id');
    return { userId: json['user_id'], botId: typeof json['bot_id'] === 'string' ? json['bot_id'] : undefined };
  }

  async postMessage(channel: string, text: string, threadTs?: string): Promise<void> {
    const body: Record<string, unknown> = { channel, text, unfurl_links: false, unfurl_media: false };
    if (threadTs) body['thread_ts'] = threadTs;
    await callSlack('chat.postMessage', this.#token, body, this.#options);
  }

  /**
   * Downloads a Slack-hosted image. The bot token goes only to https://*.slack.com, on every hop,
   * and anything that is not an image (such as Slack's HTML sign-in page) is refused.
   */
  async downloadImage(url: string): Promise<DownloadedImage> {
    const fetchFn = this.#options.fetch ?? fetch;
    let current = new URL(url);
    if (!isSlackHost(current)) throw new Error(`Refusing to download from non-Slack host ${current.hostname}`);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (current.protocol !== 'https:') throw new Error('Refusing a non-HTTPS image download');
      const headers: Record<string, string> = isSlackHost(current) ? { Authorization: `Bearer ${this.#token}` } : {};
      const response = await fetchFn(current.href, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#options.timeoutMs ?? 60_000),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) throw new Error(`Slack file redirect (HTTP ${response.status}) had no location`);
        current = new URL(location, current);
        continue;
      }
      const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      const problem =
        response.status !== 200
          ? `Slack file download failed: HTTP ${response.status}`
          : !contentType.startsWith('image/') || contentType === 'image/svg+xml'
            ? `Expected a photo but Slack returned ${contentType || 'no content type'} (is files:read granted?)`
            : Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES
              ? 'Photo is too large'
              : '';
      if (problem) {
        await response.body?.cancel();
        throw new Error(problem);
      }
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length === 0) throw new Error('Slack returned an empty file');
      if (data.length > MAX_IMAGE_BYTES) throw new Error('Photo is too large');
      return { data, contentType };
    }
    throw new Error('Too many redirects while downloading a Slack file');
  }
}

function isSlackHost(url: URL): boolean {
  return url.protocol === 'https:' && (url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com'));
}
