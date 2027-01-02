export interface NetworkTaggedError extends Error {
  isNetworkError?: boolean;
}

export function isNetworkError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  if (!error) return false;
  const err = error as NetworkTaggedError;
  if (err.isNetworkError) return true;
  if (err.name === 'TypeError') return true;
  const msg = String(err.message || '');
  return /failed to fetch|load failed|networkerror|network request failed/i.test(msg);
}

export function networkHelpMessage({ short = false }: { short?: boolean } = {}): string {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return short
      ? 'No internet connection. Reconnect to continue.'
      : 'No internet connection detected. Reconnect and try again.';
  }
  return short
    ? "Can't reach Crosslister. Check your connection and try again."
    : 'Could not reach Crosslister. Check your internet connection or try again in a moment.';
}

export async function copyText(text: string): Promise<boolean> {
  const value = String(text ?? '');
  if (!value) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall back to execCommand for non-HTTPS LAN origins or restricted contexts
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.append(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

export function registerServiceWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
    // Ignore registration errors (e.g. unsupported browser or private mode)
  });
}
