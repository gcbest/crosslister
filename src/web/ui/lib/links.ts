import type { Platform } from '../../../types.ts';

const EBAY_HOST_RE = /(?:^|\.)(ebay\.(?:com\.au|co\.uk|com|ca|de|fr|it|es|ie|nl|pl|at|ch))$/i;

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as { userAgent?: string; maxTouchPoints?: number };
  const ua = nav.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return /Macintosh/i.test(ua) && (nav.maxTouchPoints || 0) > 1;
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /android/i.test(navigator.userAgent || '');
}

export function isMobileDevice(): boolean {
  return isIosDevice() || isAndroidDevice();
}

export function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
  } catch {
    // invalid URL
  }
  return null;
}

export function androidIntentUrl(httpsUrl: string, androidPackage?: string, fallbackUrl?: string): string {
  const safe = safeHttpUrl(httpsUrl);
  if (!safe) return '';
  if (!androidPackage) return safe;
  let target: URL;
  try {
    target = new URL(safe);
  } catch {
    return safe;
  }
  if (target.protocol !== 'https:') return safe;
  let fallback = safe;
  if (fallbackUrl) {
    try {
      const fb = new URL(fallbackUrl);
      if (fb.protocol === 'https:') fallback = fb.href;
    } catch {
      // Keep httpsUrl as fallback
    }
  }
  return `intent://${target.host}${target.pathname}${target.search}#Intent;scheme=https;package=${androidPackage};S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
}

export function draftAppHref(
  appUrl: string,
  webFallbackUrl?: string,
  androidPackage?: string,
): string | null {
  const safeApp = safeHttpUrl(appUrl);
  if (!safeApp) return null;
  if (isAndroidDevice() && androidPackage) {
    return androidIntentUrl(safeApp, androidPackage, safeHttpUrl(webFallbackUrl) || safeApp);
  }
  return safeApp;
}

export interface DetectedDraftLink {
  platform: Platform;
  appUrl: string;
  webFallbackUrl: string;
}

export function detectDraftLinkInText(rawUrl: string, precedingText = ''): DetectedDraftLink | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const pathname = url.pathname;

  const ebayMatch = EBAY_HOST_RE.exec(host);
  if (ebayMatch && ebayMatch[1]) {
    const wwwHost = `www.${ebayMatch[1].toLowerCase()}`;
    if (
      ((pathname === '/lstng' || pathname === '/sl/list') && url.searchParams.get('draftId')?.trim()) ||
      /^\/(?:sh\/lst\/drafts|mys\/drafts)\/?$/i.test(pathname)
    ) {
      const draftsUrl = `https://${wwwHost}/mys/drafts`;
      return { platform: 'ebay', appUrl: draftsUrl, webFallbackUrl: draftsUrl };
    }
  }

  if (/(?:^|\.)mercari\.com$/i.test(host)) {
    if (
      /^\/(?:sell\/draft\/|mypage\/listings\/draft)/i.test(pathname) ||
      (pathname === '/' && /mercari:\s*draft saved\s*$/i.test(precedingText))
    ) {
      const draftsUrl = 'https://www.mercari.com/mypage/listings/draft/';
      return { platform: 'mercari', appUrl: draftsUrl, webFallbackUrl: draftsUrl };
    }
  }

  if (/(?:^|\.)etsy\.com$/i.test(host)) {
    const editMatch = /^\/your\/shops\/[^/]+\/listing-editor\/edit\/(\d{7,})\/?$/i.exec(pathname);
    if (editMatch && editMatch[1]) {
      return {
        platform: 'etsy',
        appUrl: `https://www.etsy.com/your/shops/me/listing-editor/edit/${editMatch[1]}`,
        webFallbackUrl: rawUrl,
      };
    }
    if (/^\/your\/shops\/[^/]+\/tools\/listings\/state:draft\/?$/i.test(pathname)) {
      return {
        platform: 'etsy',
        appUrl: 'https://www.etsy.com/your/shops/me/tools/listings/state:draft',
        webFallbackUrl: rawUrl,
      };
    }
  }

  return null;
}

export type TextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'url'; url: string }
  | { kind: 'draft-link'; platform: Platform; appUrl: string; webFallbackUrl: string };

export function parseLinkifiedSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const re = /(https?:\/\/[^\s)<>]+)/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    const preceding = text.slice(Math.max(0, start - 64), start);
    if (start > last) {
      segments.push({ kind: 'text', text: text.slice(last, start) });
    }
    const url = match[0];
    const detected = detectDraftLinkInText(url, preceding);
    if (detected) {
      segments.push({
        kind: 'draft-link',
        platform: detected.platform,
        appUrl: detected.appUrl,
        webFallbackUrl: detected.webFallbackUrl,
      });
    } else {
      segments.push({ kind: 'url', url });
    }
    last = start + url.length;
  }
  if (last < text.length) {
    segments.push({ kind: 'text', text: text.slice(last) });
  }
  return segments;
}
