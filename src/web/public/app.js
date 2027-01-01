// Zero-dependency mobile-first Crosslister Web UI

const CAMERA_ASPECT_STORAGE_KEY = 'crosslister.cameraAspect';

function loadCameraAspect() {
  try {
    return localStorage.getItem(CAMERA_ASPECT_STORAGE_KEY) === 'square' ? 'square' : 'portrait';
  } catch {
    return 'portrait';
  }
}

function saveCameraAspect(aspect) {
  try {
    localStorage.setItem(CAMERA_ASPECT_STORAGE_KEY, aspect === 'square' ? 'square' : 'portrait');
  } catch {
    // ignore storage errors (private mode / quota)
  }
}

function loadClientUiVersion() {
  const meta = document.querySelector('meta[name="ui-version"]');
  const content = meta?.getAttribute('content')?.trim();
  return content || null;
}

const state = {
  clientUiVersion: loadClientUiVersion(),
  updateAvailable: false,
  authenticated: false,
  authRequired: false,
  config: null,
  listings: [],
  queueSize: 0,
  activity: [],
  homeTab: 'open', // 'open' | 'sold'
  showDelistedCancelled: false,
  searchQuery: '',
  createTab: 'photos', // 'photos' | 'link' | 'template'
  createFiles: [], // { id, file, previewUrl }
  createVideos: [], // { id, file, previewUrl }
  createPhotoNote: '',
  createPhotoQuantity: '',
  createPhotoWeightLbs: '',
  createPhotoWeightOz: '',
  createPhotoDimL: '',
  createPhotoDimW: '',
  createPhotoDimH: '',
  createPhotoPlatforms: null, // Set<string> | null
  createLinkFiles: [], // { file, previewUrl }
  createLinkText: '',
  createLinkQuantity: '',
  createLinkWeightLbs: '',
  createLinkWeightOz: '',
  createLinkDimL: '',
  createLinkDimW: '',
  createLinkDimH: '',
  createLinkMode: 'default',
  createLinkReview: false,
  createLinkTargets: null, // Set<string> | null
  createLinkTargetsTouched: false,
  templateSourceId: null, // string | null
  templateSearchQuery: '',
  templateFilter: 'all', // 'all' | 'open' | 'sold'
  templateKeepPhotos: [], // string[] filenames from source listing
  templateNewFiles: [], // { id, file, previewUrl }
  templateNewVideos: [], // { id, file, previewUrl }
  templatePlatforms: null, // Set<string> | null
  templateForm: null, // pre-filled draft field values | null
  selectedSitesByListing: new Map(), // Map<string, Set<string>>
  draftDirty: false,
  draftListingId: null,
  draftUpdatedAt: null,
  draftServerChanged: false,
  storageDirty: false,
  storageListingId: null,
  storageStagedFile: null, // { file, previewUrl } | null
  storageRemovePending: false,
  sseState: 'connecting',
  alerts: [],
  eventSource: null,
  networkUnreachable: false,
  bootFailed: false,
  hasRendered: false,
  busy: false,
  photoDragging: false,
  photoReorderEnabled: false,
  pendingListingsAfterDrag: null,
  reorderingListingIds: new Set(),
  cameraAspect: loadCameraAspect(),
};

let nextLocalFileId = 0;

const offlineView = document.getElementById('offline-view');
const offlineMessage = document.getElementById('offline-message');
const offlineRetry = document.getElementById('offline-retry');
const loginView = document.getElementById('login-view');
const loginForm = document.getElementById('login-form');
const loginPassword = document.getElementById('login-password');
const loginError = document.getElementById('login-error');
const loginSubmit = document.getElementById('login-submit');
const appView = document.getElementById('app-view');
const mainContent = document.getElementById('main-content');
const sseDot = document.getElementById('sse-dot');
const btnMarketplaceChecks = document.getElementById('btn-marketplace-checks');
const btnNew = document.getElementById('btn-new');
const btnLogout = document.getElementById('btn-logout');
const navHome = document.getElementById('nav-home');
const networkBanner = document.getElementById('network-banner');
const networkBannerText = document.getElementById('network-banner-text');
const btnRetryConnection = document.getElementById('btn-retry-connection');
const alertBanner = document.getElementById('alert-banner');
const alertBannerInner = document.getElementById('alert-banner-inner');
const updateBanner = document.getElementById('update-banner');
const btnRefreshApp = document.getElementById('btn-refresh-app');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');
const modalClose = document.getElementById('modal-close');
const lightbox = document.getElementById('lightbox');
const lightboxStage = document.getElementById('lightbox-stage');
const lightboxTrack = document.getElementById('lightbox-track');
const lightboxCounter = document.getElementById('lightbox-counter');
const lightboxCaption = document.getElementById('lightbox-caption');
const lightboxClose = document.getElementById('lightbox-close');
const lightboxPrev = document.getElementById('lightbox-prev');
const lightboxNext = document.getElementById('lightbox-next');
const lightboxZoomOut = document.getElementById('lightbox-zoom-out');
const lightboxZoomReset = document.getElementById('lightbox-zoom-reset');
const lightboxZoomIn = document.getElementById('lightbox-zoom-in');
const lightboxCrop = document.getElementById('lightbox-crop');
const cameraOverlay = document.getElementById('camera-overlay');
const cropOverlay = document.getElementById('crop-overlay');
const toastContainer = document.getElementById('toast-container');

let activeCameraClose = null;
let activeCropClose = null;

// ---- Utilities ----------------------------------------------------------------------------------

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'checked' || key === 'indeterminate' || key === 'disabled') {
      node[key] = Boolean(value);
      continue;
    }
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

const EBAY_HOST_RE = /(?:^|\.)(ebay\.(?:com\.au|co\.uk|com|ca|de|fr|it|es|ie|nl|pl|at|ch))$/i;

function isIosDevice() {
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return /Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1;
}

function isAndroidDevice() {
  return /android/i.test(navigator.userAgent || '');
}

function isMobileDevice() {
  return isIosDevice() || isAndroidDevice();
}

function androidIntentUrl(httpsUrl, androidPackage, fallbackUrl) {
  if (!androidPackage) return httpsUrl;
  let target;
  try {
    target = new URL(httpsUrl);
  } catch {
    return httpsUrl;
  }
  if (target.protocol !== 'https:') return httpsUrl;
  let fallback = httpsUrl;
  if (fallbackUrl) {
    try {
      const fb = new URL(fallbackUrl);
      if (fb.protocol === 'https:') fallback = fb.href;
    } catch {
      // Keep httpsUrl as fallback
    }
  }
  return `intent://${target.host}${target.pathname}${target.search}${target.hash}#Intent;scheme=https;package=${androidPackage};S.browser_fallback_url=${encodeURIComponent(fallback)};end`;
}

function draftAppHref(platform, appUrl, webFallbackUrl) {
  const spec = platformSpec(platform);
  if (isAndroidDevice() && spec?.androidPackage) {
    return androidIntentUrl(appUrl, spec.androidPackage, webFallbackUrl || appUrl);
  }
  return appUrl;
}

function platformDraftLabel(id) {
  return platformSpec(id)?.draftLabel || `Open ${platformName(id)} drafts`;
}

function renderDraftAppLink(platform, appUrl, webFallbackUrl, { inline = false } = {}) {
  const attrs = {
    href: draftAppHref(platform, appUrl, appUrl),
    className: inline ? 'app-deep-link app-deep-link-inline' : 'app-deep-link',
    text: `${platformDraftLabel(platform)} ↗`,
  };
  if (!isMobileDevice()) {
    attrs.target = '_blank';
    attrs.rel = 'noopener noreferrer';
  }
  return el('a', attrs);
}

function detectDraftLinkInText(rawUrl, precedingText = '') {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const pathname = url.pathname;

  const ebayMatch = EBAY_HOST_RE.exec(host);
  if (ebayMatch) {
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
    if (editMatch) {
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

function linkifiedText(text) {
  const frag = document.createDocumentFragment();
  const re = /(https?:\/\/[^\s)<>]+)/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    const preceding = text.slice(Math.max(0, start - 64), start);
    if (start > last) frag.append(document.createTextNode(text.slice(last, start)));
    const url = match[0];
    const detected = detectDraftLinkInText(url, preceding);
    if (detected) {
      frag.append(renderDraftAppLink(detected.platform, detected.appUrl, detected.webFallbackUrl, { inline: true }));
    } else {
      frag.append(el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: url }));
    }
    last = start + url.length;
  }
  if (last < text.length) frag.append(document.createTextNode(text.slice(last)));
  return frag;
}

function showToast(message, kind = 'info', durationMs = 3600) {
  const toast = el('div', { className: `toast ${kind}`, text: message });
  toastContainer.append(toast);
  setTimeout(() => {
    toast.remove();
  }, durationMs);
}

async function copyText(text) {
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

function formatWeight(weight) {
  if (!weight || typeof weight !== 'object') return '';
  const lbs = Number(weight.lbs) || 0;
  const oz = Number(weight.oz) || 0;
  if (lbs > 0 && oz > 0) return `${lbs} lb ${oz} oz`;
  if (lbs > 0) return `${lbs} lb`;
  return oz > 0 ? `${oz} oz` : '';
}

function formatDimensions(dims) {
  if (!dims || typeof dims !== 'object') return '';
  const l = Number(dims.length);
  const w = Number(dims.width);
  const h = Number(dims.height);
  if (!(l > 0 && w > 0 && h > 0)) return '';
  return `${l} x ${w} x ${h} in`;
}

function formatPackageSummary(weight, dims) {
  const parts = [];
  const wText = formatWeight(weight);
  const dText = formatDimensions(dims);
  if (wText) parts.push(wText);
  if (dText) parts.push(dText);
  return parts.join(' · ');
}

function shippingTierForWeight(lbsRaw, ozRaw) {
  const lbsText = String(lbsRaw ?? '').trim();
  const ozText = String(ozRaw ?? '').trim();
  if (!lbsText && !ozText) return null;
  const lbs = lbsText ? Number(lbsText) : 0;
  const oz = ozText ? Number(ozText) : 0;
  if (!Number.isFinite(lbs) || !Number.isFinite(oz) || lbs < 0 || oz < 0) return null;
  const totalOz = lbs * 16 + oz;
  if (totalOz <= 0 || totalOz > 150 * 16) return null;
  if (totalOz < 16) return 'small';
  if (totalOz <= 80) return 'medium';
  return 'heavy';
}

function readShippingInputs({ weightLbs, weightOz, dimL, dimW, dimH }) {
  const lbsText = String(weightLbs.value ?? '').trim();
  const ozText = String(weightOz.value ?? '').trim();
  let weight = null;
  if (lbsText || ozText) {
    const lbs = lbsText ? Number(lbsText) : 0;
    const oz = ozText ? Number(ozText) : 0;
    if (!Number.isFinite(lbs) || !Number.isFinite(oz) || lbs < 0 || oz < 0) {
      return { error: 'Weight values must be non-negative numbers.' };
    }
    const totalOz = Math.round((lbs * 16 + oz) * 100) / 100;
    if (totalOz <= 0 || totalOz > 150 * 16) {
      return { error: 'Weight must be greater than 0 (up to 150 lb).' };
    }
    let wholeLbs = Math.floor(totalOz / 16);
    let remOz = Math.round((totalOz - wholeLbs * 16) * 100) / 100;
    if (remOz >= 16) {
      wholeLbs += 1;
      remOz = 0;
    }
    weight = { lbs: wholeLbs, oz: remOz };
  }

  const lText = String(dimL.value ?? '').trim();
  const wText = String(dimW.value ?? '').trim();
  const hText = String(dimH.value ?? '').trim();
  let dimensions = null;
  if (lText || wText || hText) {
    if (!lText || !wText || !hText) {
      return { error: 'Enter length, width, and height (in inches), or leave all three blank.' };
    }
    const length = Number(lText);
    const width = Number(wText);
    const height = Number(hText);
    if (
      !Number.isFinite(length) || !Number.isFinite(width) || !Number.isFinite(height) ||
      length <= 0 || width <= 0 || height <= 0 ||
      length > 200 || width > 200 || height > 200
    ) {
      return { error: 'Dimensions must be positive numbers up to 200 inches.' };
    }
    dimensions = {
      length: Math.round(length * 100) / 100,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100,
    };
  }

  return { weight, dimensions };
}

function readQuantityInput(input) {
  const raw = String(input?.value ?? '').trim();
  if (!raw) return { quantity: null };
  if (!/^\d+$/.test(raw)) return { error: 'Quantity must be a whole number of at least 1.' };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 9999) {
    return { error: 'Quantity must be a whole number between 1 and 9999.' };
  }
  return { quantity: parsed };
}

function renderShippingInputs({
  weightLbs = '',
  weightOz = '',
  dimL = '',
  dimW = '',
  dimH = '',
  onInput = null,
  helperText = 'Auto-picks the cheapest shipping option on each site',
} = {}) {
  const inputs = {
    weightLbs: el('input', {
      type: 'number',
      min: '0',
      step: 'any',
      inputmode: 'decimal',
      placeholder: '0',
      value: weightLbs,
    }),
    weightOz: el('input', {
      type: 'number',
      min: '0',
      step: 'any',
      inputmode: 'decimal',
      placeholder: '0',
      value: weightOz,
    }),
    dimL: el('input', {
      type: 'number',
      min: '0',
      step: 'any',
      inputmode: 'decimal',
      placeholder: 'L',
      value: dimL,
    }),
    dimW: el('input', {
      type: 'number',
      min: '0',
      step: 'any',
      inputmode: 'decimal',
      placeholder: 'W',
      value: dimW,
    }),
    dimH: el('input', {
      type: 'number',
      min: '0',
      step: 'any',
      inputmode: 'decimal',
      placeholder: 'H',
      value: dimH,
    }),
  };

  if (onInput) {
    for (const key of Object.keys(inputs)) {
      inputs[key].addEventListener('input', () => onInput(inputs, key));
    }
  }

  const node = el('div', { className: 'shipping-fields-group' }, [
    el('div', { className: 'shipping-fields-header' }, [
      el('strong', { text: 'Package weight & dimensions (optional)' }),
      helperText ? el('span', { className: 'muted', text: helperText }) : null,
    ]),
    el('div', { className: 'grid-2' }, [
      el('label', { className: 'field' }, [el('span', { text: 'Weight (lbs)' }), inputs.weightLbs]),
      el('label', { className: 'field' }, [el('span', { text: 'Weight (oz)' }), inputs.weightOz]),
    ]),
    el('div', { className: 'grid-3' }, [
      el('label', { className: 'field' }, [el('span', { text: 'Length (in)' }), inputs.dimL]),
      el('label', { className: 'field' }, [el('span', { text: 'Width (in)' }), inputs.dimW]),
      el('label', { className: 'field' }, [el('span', { text: 'Height (in)' }), inputs.dimH]),
    ]),
  ]);

  return { node, inputs };
}

function formatPrice(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
}

function formatDraftPrices(draft, platforms) {
  if (!draft) return '';
  const own = [];
  for (const platform of platforms || []) {
    const p = draft.platformPrices?.[platform];
    if (typeof p === 'number') own.push(`${platformName(platform)}: ${formatPrice(p)}`);
  }
  return own.length > 0 ? `${formatPrice(draft.price)} (${own.join(', ')})` : formatPrice(draft.price);
}

function platformName(id) {
  const found = state.config?.allPlatforms?.find((p) => p.id === id);
  return found ? found.name : id;
}

function platformSpec(id) {
  return state.config?.allPlatforms?.find((p) => p.id === id) || null;
}

function orderedAllPlatforms(preferred = []) {
  const out = [];
  const push = (id) => {
    if (id && !out.includes(id)) out.push(id);
  };
  for (const id of preferred) push(id);
  for (const id of state.config?.platforms || []) push(id);
  for (const p of state.config?.allPlatforms || []) push(p.id);
  return out;
}

function formatSiteList(ids) {
  const names = ids.map((id) => platformName(id));
  if (names.length <= 1) return names[0] || '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

function detectSourcePlatformFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (/https?:\/\/[^\s]*ebay\.[a-z.]+\/[^\s]*\/itm\//.test(lower)) return 'ebay';
  if (/https?:\/\/[^\s]*mercari\.com\/[^\s]*\/item\/m\d+/.test(lower)) return 'mercari';
  if (/https?:\/\/[^\s]*etsy\.com\/[^\s]*\/listing\/\d+/.test(lower)) return 'etsy';
  return null;
}

function isListingUpdating(listing) {
  return listing.trackedPlatforms.some((p) => ['queued', 'updating'].includes(listing.platforms[p]?.update?.status));
}

function renderSiteChecklist({ platforms, selected, disabledIds = new Set(), disabledLabel = 'Unavailable', onChange, metaForPlatform }) {
  const selectable = platforms.filter((id) => !disabledIds.has(id));
  const selectedCount = selectable.filter((id) => selected.has(id)).length;
  const allChecked = selectable.length > 0 && selectedCount === selectable.length;
  const someChecked = selectedCount > 0 && selectedCount < selectable.length;

  const selectAllCheckbox = el('input', {
    type: 'checkbox',
    className: 'site-checkbox',
    checked: allChecked,
    indeterminate: someChecked,
    disabled: selectable.length === 0,
    onChange: (event) => {
      if (event.target.checked) {
        for (const id of selectable) selected.add(id);
      } else {
        for (const id of selectable) selected.delete(id);
      }
      onChange();
    },
  });

  const selectAllRow = el('div', { className: 'select-all-row' }, [
    el('label', { className: `check-label${selectable.length === 0 ? ' disabled' : ''}` }, [
      selectAllCheckbox,
      el('span', { text: 'Select all' }),
    ]),
    el('span', {
      className: 'muted',
      text: `${selectedCount} of ${selectable.length} selected`,
    }),
  ]);

  const rows = platforms.map((id) => {
    const isDisabled = disabledIds.has(id);
    const isChecked = !isDisabled && selected.has(id);
    const meta = metaForPlatform ? metaForPlatform(id, isDisabled) : null;
    const checkbox = el('input', {
      type: 'checkbox',
      className: 'site-checkbox',
      checked: isChecked,
      disabled: isDisabled,
      onChange: (event) => {
        if (event.target.checked) selected.add(id);
        else selected.delete(id);
        onChange();
      },
    });
    return el(
      'label',
      { className: `site-check-item${isChecked ? ' selected' : ''}${isDisabled ? ' disabled-site' : ''}` },
      [
        el('span', { className: 'site-check-main' }, [
          checkbox,
          el('strong', { text: platformName(id) }),
          isDisabled ? el('span', { className: 'pill pill-muted', text: disabledLabel }) : null,
        ]),
        meta ? el('span', { className: 'muted', text: meta }) : null,
      ],
    );
  });

  return el('div', { className: 'site-checklist' }, [selectAllRow, ...rows]);
}

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatDateTime(iso) {
  try {
    const d = new Date(iso);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function statusPillClass(status) {
  switch (status) {
    case 'published':
    case 'listed':
      return 'pill-ok';
    case 'draft':
    case 'draft completed':
    case 'drafts completed':
    case 'review':
      return 'pill-accent';
    case 'drafting':
    case 'importing':
    case 'publishing':
    case 'queued':
    case 'updating':
      return 'pill-accent pulsing';
    case 'needs_human':
      return 'pill-warn';
    case 'error':
      return 'pill-danger';
    case 'sold':
      return 'pill-purple';
    default:
      return 'pill-muted';
  }
}

function platformStatusLabel(status) {
  const map = {
    pending: 'Not listed',
    queued: 'Queued',
    publishing: 'Publishing…',
    draft: 'Draft',
    published: 'Live',
    needs_human: 'Needs You',
    error: 'Failed',
    sold: 'Sold',
    delisted: 'Delisted',
  };
  return map[status] || status;
}

function stageLabel(stage) {
  const map = {
    drafting: 'Drafting…',
    importing: 'Importing…',
    review: 'Review',
    publishing: 'Publishing…',
    'draft completed': 'Draft Completed',
    'drafts completed': 'Drafts Completed',
    listed: 'Listed',
    sold: 'Sold',
    delisted: 'Delisted',
    cancelled: 'Cancelled',
    error: 'Error',
  };
  return map[stage] || stage;
}

function tokenizeSearchQuery(query) {
  return String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function listingSearchText(listing) {
  const parts = [
    listing.id,
    listing.note,
    listing.status,
    listing.stage,
    stageLabel(listing.stage),
  ];

  if (listing.importFrom) {
    parts.push(listing.importFrom.url, listing.importFrom.platform, platformName(listing.importFrom.platform));
  }

  if (listing.comp) {
    parts.push(listing.comp.title, listing.comp.brand, listing.comp.categoryHint);
  }

  if (listing.storage?.description) {
    parts.push(listing.storage.description);
  }

  if (listing.draft) {
    const { draft } = listing;
    parts.push(
      draft.title,
      draft.description,
      draft.brand,
      draft.categoryHint,
      draft.condition,
      draft.shippingTier,
      draft.weight ? formatWeight(draft.weight) : '',
      draft.dimensions ? formatDimensions(draft.dimensions) : '',
      draft.flaws,
      String(draft.price),
      formatPrice(draft.price),
    );
    if (draft.platformPrices) {
      for (const price of Object.values(draft.platformPrices)) {
        if (typeof price === 'number' && Number.isFinite(price)) {
          parts.push(String(price), formatPrice(price));
        }
      }
    }
  }

  for (const platform of listing.trackedPlatforms || []) {
    const pState = listing.platforms?.[platform];
    const status = pState?.status || 'pending';
    parts.push(
      platform,
      platformName(platform),
      status,
      platformStatusLabel(status),
      pState?.url,
      pState?.platformItemId,
      pState?.detail,
    );
  }

  return parts.filter(Boolean).join(' ').toLowerCase();
}

function matchesListingSearch(listing, query) {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  const haystack = listingSearchText(listing);
  return tokens.every((token) => haystack.includes(token));
}

function route() {
  const hash = location.hash || '#/';
  const newMatch = /^#\/new(?:\?(.*))?$/.exec(hash);
  if (newMatch) {
    const params = new URLSearchParams(newMatch[1] || '');
    const templateId = params.get('template') || null;
    return { name: 'new', templateId };
  }
  const detail = /^#\/listing\/([^/]+)$/.exec(hash);
  if (detail) return { name: 'detail', id: decodeURIComponent(detail[1]) };
  return { name: 'home' };
}

function navigate(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

// ---- API & SSE ----------------------------------------------------------------------------------

function isNetworkError(error) {
  if (!navigator.onLine) return true;
  if (!error) return false;
  if (error.isNetworkError) return true;
  if (error.name === 'TypeError') return true;
  const msg = String(error.message || '');
  return /failed to fetch|load failed|networkerror|network request failed/i.test(msg);
}

function networkHelpMessage({ short = false } = {}) {
  if (!navigator.onLine) {
    return short
      ? 'No internet connection. Reconnect to continue.'
      : 'No internet connection detected. Reconnect and try again.';
  }
  return short
    ? "Can't reach Crosslister. Check your connection and try again."
    : 'Could not reach Crosslister. Check your internet connection or try again in a moment.';
}

function setNetworkBanner(visible) {
  state.networkUnreachable = Boolean(visible);
  if (networkBannerText) {
    networkBannerText.textContent = networkHelpMessage({ short: true });
  }
  networkBanner?.classList.toggle('hidden', !visible);
}

function showOfflineView() {
  state.bootFailed = true;
  if (offlineMessage) offlineMessage.textContent = networkHelpMessage();
  offlineView?.classList.remove('hidden');
  loginView?.classList.add('hidden');
  appView?.classList.add('hidden');
}

function hideOfflineView() {
  state.bootFailed = false;
  offlineView?.classList.add('hidden');
}

async function retryConnection() {
  if (btnRetryConnection) {
    btnRetryConnection.disabled = true;
    btnRetryConnection.textContent = 'Checking…';
  }
  try {
    const auth = await api('/api/auth/status');
    state.authRequired = auth.authRequired;
    if (auth.authRequired && !auth.authenticated) {
      handleUnauthorized();
      return;
    }
    setNetworkBanner(false);
    if (!state.authenticated) {
      await startAuthenticatedSession();
    } else {
      const snapshot = await api('/api/state');
      applySnapshot(snapshot);
      connectSse({ afterRev: snapshot.stateRev });
    }
  } catch (error) {
    if (isNetworkError(error)) {
      if (state.authenticated) setNetworkBanner(true);
      else showOfflineView();
    } else {
      showToast(error.message || 'Could not reach server.', 'error', 5000);
    }
  } finally {
    if (btnRetryConnection) {
      btnRetryConnection.disabled = false;
      btnRetryConnection.textContent = 'Retry';
    }
  }
}

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...options,
    });
  } catch (cause) {
    if (state.authenticated) setNetworkBanner(true);
    const err = new Error(networkHelpMessage());
    err.isNetworkError = true;
    err.cause = cause;
    throw err;
  }
  setNetworkBanner(false);
  let data = null;
  try {
    data = await res.json();
  } catch {
    // non-json
  }
  if (res.status === 401 && path !== '/api/auth/login') {
    handleUnauthorized();
    throw new Error(data?.error || 'Session expired. Please sign in.');
  }
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (HTTP ${res.status})`);
  }
  return data;
}

function handleUnauthorized() {
  if (activeCameraClose) activeCameraClose(false, true);
  closeSse();
  hideOfflineView();
  setNetworkBanner(false);
  state.authenticated = false;
  state.authRequired = true;
  loginView.classList.remove('hidden');
  appView.classList.add('hidden');
  loginPassword.focus();
}

function setSseDot(status) {
  state.sseState = status;
  sseDot.className = `sse-dot ${status === 'connected' ? 'connected' : status === 'offline' ? 'offline' : ''}`;
  sseDot.title = status === 'connected' ? 'Live updates connected' : status === 'offline' ? 'Disconnected — reconnecting…' : 'Connecting…';
}

function connectSse({ afterRev } = {}) {
  closeSse();
  setSseDot('connecting');
  const query = typeof afterRev === 'number' && Number.isFinite(afterRev) ? `?afterRev=${afterRev}` : '';
  const es = new EventSource(`/api/events${query}`);
  state.eventSource = es;

  es.addEventListener('open', () => {
    setSseDot('connected');
    setNetworkBanner(false);
  });

  es.addEventListener('ready', () => {
    setSseDot('connected');
    setNetworkBanner(false);
  });

  es.addEventListener('state', (event) => {
    setSseDot('connected');
    setNetworkBanner(false);
    applySnapshot(JSON.parse(event.data));
  });

  es.addEventListener('ui_version', (event) => {
    const payload = JSON.parse(event.data);
    checkUiVersion(payload?.uiVersion);
  });

  es.addEventListener('listings', (event) => {
    const payload = JSON.parse(event.data);
    if (Array.isArray(payload.alerts)) applyAlerts(payload.alerts);
    applyListings(payload.listings || []);
  });

  es.addEventListener('activity', (event) => {
    const entry = JSON.parse(event.data);
    if (!state.activity.some((existing) => existing.id === entry.id)) {
      state.activity.push(entry);
      if (state.activity.length > 300) state.activity = state.activity.slice(-300);
    }
    // Surface global sale / error alerts as a live toast
    if (entry.role === 'bot' && !entry.listingId && /sold|delist|needs you|stopped/i.test(entry.text)) {
      showToast(entry.text.split('\n')[0], 'ok', 5000);
    }
    const r = route();
    if (r.name === 'detail' && (!entry.listingId || entry.listingId === r.id)) {
      updateActivityDom(r.id);
    }
  });

  es.addEventListener('activity_sync', (event) => {
    const payload = JSON.parse(event.data);
    state.activity = Array.isArray(payload.activity) ? payload.activity : [];
    const r = route();
    if (r.name === 'detail') {
      updateActivityDom(r.id);
    }
  });

  es.addEventListener('queue', (event) => {
    const payload = JSON.parse(event.data);
    state.queueSize = Number(payload.queueSize) || 0;
    const queuePill = document.getElementById('queue-pill');
    if (queuePill) {
      queuePill.textContent = `Browser jobs: ${state.queueSize}`;
      queuePill.classList.toggle('hidden', state.queueSize === 0);
    } else if (route().name === 'home') {
      render();
    }
  });

  es.addEventListener('error', () => {
    setSseDot('offline');
    // Check if the session expired or the server is unreachable
    void fetch('/api/auth/status', { credentials: 'same-origin' })
      .then((res) => res.json())
      .then((status) => {
        setNetworkBanner(false);
        if (status.authRequired && !status.authenticated) handleUnauthorized();
      })
      .catch(() => {
        if (state.authenticated) setNetworkBanner(true);
      });
  });
}

function closeSse() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function checkUiVersion(serverVersion) {
  if (typeof serverVersion !== 'string' || !serverVersion) return;
  if (!state.clientUiVersion) {
    state.clientUiVersion = serverVersion;
    return;
  }
  const mismatch = serverVersion !== state.clientUiVersion;
  if (mismatch === state.updateAvailable) return;
  state.updateAvailable = mismatch;
  updateBanner?.classList.toggle('hidden', !mismatch);
}

function applyAlerts(nextAlerts) {
  state.alerts = Array.isArray(nextAlerts) ? nextAlerts : [];
  if (!alertBanner || !alertBannerInner) return;
  alertBannerInner.textContent = '';
  if (state.alerts.length === 0) {
    alertBanner.classList.add('hidden');
    return;
  }
  const list = document.createElement('div');
  list.className = 'alert-banner-list';
  for (const alert of state.alerts) {
    const item = document.createElement('div');
    item.className = 'alert-banner-item';
    const copy = document.createElement('div');
    copy.className = 'alert-banner-copy';
    const title = document.createElement('span');
    title.className = 'alert-banner-title';
    title.textContent = alert.title || 'Action required';
    copy.appendChild(title);
    if (alert.detail) {
      const detail = document.createElement('span');
      detail.className = 'alert-banner-detail';
      detail.textContent = alert.detail;
      copy.appendChild(detail);
    }
    item.appendChild(copy);
    if (alert.kind === 'platform') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-secondary btn-sm';
      const syncOnly = Array.isArray(alert.scopes) && alert.scopes.length === 1 && alert.scopes[0] === 'status sync';
      btn.textContent = syncOnly ? 'Refresh Status' : 'Check Sales';
      btn.addEventListener('click', () => void (syncOnly ? triggerStatusRefresh(btn) : triggerCheckSales(btn)));
      item.appendChild(btn);
    }
    list.appendChild(item);
  }
  alertBannerInner.appendChild(list);
  alertBanner.classList.remove('hidden');
}

function applySnapshot(snapshot) {
  checkUiVersion(snapshot.uiVersion);
  state.config = snapshot.config;
  state.queueSize = snapshot.queueSize || 0;
  state.activity = snapshot.activity || [];
  btnLogout.classList.toggle('hidden', !snapshot.config?.authEnabled);
  applyAlerts(snapshot.alerts || []);
  applyListings(snapshot.listings || []);
}

function applyListings(nextListings) {
  if (state.photoDragging || state.reorderingListingIds.size > 0) {
    state.pendingListingsAfterDrag = nextListings;
    return;
  }

  const r = route();
  const prevListings = state.listings;
  const prev = r.name === 'detail' ? prevListings.find((l) => l.id === r.id) : null;
  state.listings = nextListings;
  const next = r.name === 'detail' ? nextListings.find((l) => l.id === r.id) : null;

  if (r.name === 'detail' && !next) {
    state.draftDirty = false;
    state.draftListingId = null;
    state.storageDirty = false;
    state.storageListingId = null;
    clearStorageStagedFile();
  }

  const editingDraft = r.name === 'detail' && state.draftDirty && state.draftListingId === r.id;
  const editingStorage = r.name === 'detail' && state.storageDirty && state.storageListingId === r.id;
  const editingTemplate = r.name === 'new' && state.createTab === 'template' && Boolean(state.templateSourceId);
  if (editingTemplate) {
    return;
  }
  if (editingDraft || editingStorage) {
    // Do not clobber forms while user is typing or staging a photo
    if (editingDraft && prev && next && JSON.stringify(prev.draft) !== JSON.stringify(next.draft)) {
      state.draftServerChanged = true;
      const banner = document.getElementById('draft-stale-banner');
      if (banner) banner.classList.remove('hidden');
    }
    if (prev && next && JSON.stringify(prev.photos) !== JSON.stringify(next.photos)) {
      refreshPhotosCardInPlace(next);
    }
    if (prev && next && JSON.stringify(prev.storage ?? null) !== JSON.stringify(next.storage ?? null)) {
      if (editingStorage) {
        const banner = document.getElementById('storage-stale-banner');
        if (banner) banner.classList.remove('hidden');
      } else {
        refreshStorageCardInPlace(next);
      }
    }
    return;
  }

  // Avoid tearing down the DOM & re-decoding photos/videos on no-op SSE reconnects
  if (state.hasRendered) {
    if (r.name === 'detail' && prev && next && JSON.stringify(prev) === JSON.stringify(next)) {
      return;
    }
    if (r.name === 'home' && JSON.stringify(prevListings) === JSON.stringify(nextListings)) {
      return;
    }
    if (r.name === 'new' && JSON.stringify(prevListings) === JSON.stringify(nextListings)) {
      return;
    }
  }

  const activeHandle = document.activeElement?.classList?.contains('photo-drag-handle')
    ? document.activeElement
    : null;
  const focusedPhotoKey = activeHandle?.closest?.('.photo-tile')?.dataset?.photoKey || null;
  render();
  if (focusedPhotoKey) {
    focusPhotoDragHandle(mainContent, focusedPhotoKey);
  }
}

// ---- Modals & Lightbox --------------------------------------------------------------------------

function openModal(title, contentNode) {
  modalTitle.textContent = title;
  modalBody.replaceChildren(contentNode);
  modalBackdrop.classList.remove('hidden');
}

function closeModal() {
  modalBackdrop.classList.add('hidden');
  modalBody.replaceChildren();
}

modalClose.addEventListener('click', closeModal);
modalBackdrop.addEventListener('click', (event) => {
  if (event.target === modalBackdrop) closeModal();
});

/**
 * Decide which slide a horizontal swipe/drag should land on. Pure so it can be unit-tested.
 * dx < 0 (finger/cursor moved left) advances, dx > 0 retreats; clamped to [0, total - 1].
 */
function resolveLightboxSwipe(dx, elapsedMs, stageWidth, currentIndex, total) {
  if (total <= 1 || !Number.isFinite(dx) || dx === 0) return currentIndex;
  const effectiveWidth = stageWidth > 0 ? stageWidth : 320;
  const distanceThreshold = Math.min(60, Math.max(36, effectiveWidth * 0.2));
  const velocity = elapsedMs > 0 ? Math.abs(dx) / elapsedMs : 0;
  const triggered = Math.abs(dx) >= distanceThreshold || (Math.abs(dx) >= 24 && velocity >= 0.35);
  if (!triggered) return currentIndex;
  if (dx < 0) return Math.min(total - 1, currentIndex + 1);
  return Math.max(0, currentIndex - 1);
}

const LIGHTBOX_DRAG_SLOP_PX = 8;
const LIGHTBOX_EDGE_DAMPING = 0.25;
const LIGHTBOX_ZOOM_MIN = 1;
const LIGHTBOX_ZOOM_MAX = 4;
const LIGHTBOX_ZOOM_STEP = 0.5;
const LIGHTBOX_DOUBLE_TAP_SCALE = 2.5;
const LIGHTBOX_DOUBLE_TAP_MS = 300;
const LIGHTBOX_DOUBLE_TAP_DIST_PX = 28;

/**
 * Clamp zoom scale and pan offsets so the scaled image stays bounded within the stage.
 * Pure so it can be unit-tested.
 */
function clampLightboxZoomPan(scale, tx, ty, imgWidth, imgHeight, stageWidth, stageHeight) {
  const safeScale = Number.isFinite(scale) ? Math.min(LIGHTBOX_ZOOM_MAX, Math.max(LIGHTBOX_ZOOM_MIN, scale)) : 1;
  if (safeScale <= 1.001) {
    return { scale: 1, x: 0, y: 0 };
  }
  const scaledW = (Number.isFinite(imgWidth) ? imgWidth : 0) * safeScale;
  const scaledH = (Number.isFinite(imgHeight) ? imgHeight : 0) * safeScale;
  const viewW = Number.isFinite(stageWidth) ? stageWidth : 0;
  const viewH = Number.isFinite(stageHeight) ? stageHeight : 0;
  const maxX = Math.max(0, (scaledW - viewW) / 2);
  const maxY = Math.max(0, (scaledH - viewH) / 2);
  const x = Number.isFinite(tx) ? Math.min(maxX, Math.max(-maxX, tx)) || 0 : 0;
  const y = Number.isFinite(ty) ? Math.min(maxY, Math.max(-maxY, ty)) || 0 : 0;
  return { scale: safeScale, x, y };
}

const lightboxState = {
  items: [],
  index: 0,
  open: false,
  suppressBackdropClick: false,
  suppressTimer: null,
  drag: null,
  pinch: null,
  lastTap: null,
  lastTouchZoomAt: 0,
  zoom: { scale: 1, x: 0, y: 0 },
  pointerCleanup: null,
  keydownAttached: false,
  returnFocus: null,
};

function getActiveLightboxImage() {
  const slide = lightboxTrack.children[lightboxState.index];
  return slide ? slide.querySelector('img') : null;
}

function getLightboxImageCenter(img) {
  if (!img) {
    const stageRect = lightboxStage.getBoundingClientRect();
    return { cx: stageRect.left + stageRect.width / 2, cy: stageRect.top + stageRect.height / 2 };
  }
  const rect = img.getBoundingClientRect();
  return {
    cx: rect.left + rect.width / 2 - lightboxState.zoom.x,
    cy: rect.top + rect.height / 2 - lightboxState.zoom.y,
  };
}

function updateLightboxZoomUi() {
  const { scale } = lightboxState.zoom;
  const isZoomed = scale > 1.001;
  lightboxStage.classList.toggle('is-zoomed', isZoomed);
  if (lightboxZoomReset) {
    lightboxZoomReset.textContent = `${Math.round(scale * 100)}%`;
    lightboxZoomReset.disabled = !isZoomed;
    lightboxZoomReset.setAttribute(
      'aria-label',
      isZoomed ? `Reset zoom (${Math.round(scale * 100)}%)` : 'Zoom level 100%',
    );
  }
  if (lightboxZoomOut) lightboxZoomOut.disabled = scale <= LIGHTBOX_ZOOM_MIN + 0.001;
  if (lightboxZoomIn) lightboxZoomIn.disabled = scale >= LIGHTBOX_ZOOM_MAX - 0.001;
}

function applyLightboxZoom(scale, tx, ty, { interactive = false } = {}) {
  const img = getActiveLightboxImage();
  const clamped = clampLightboxZoomPan(
    scale,
    tx,
    ty,
    img?.offsetWidth || 0,
    img?.offsetHeight || 0,
    lightboxStage.clientWidth,
    lightboxStage.clientHeight,
  );
  lightboxState.zoom = clamped;
  lightboxStage.classList.toggle('is-zoom-interacting', interactive);
  if (img) {
    img.style.transform =
      clamped.scale <= 1.001
        ? ''
        : `translate3d(${clamped.x.toFixed(2)}px, ${clamped.y.toFixed(2)}px, 0) scale(${clamped.scale.toFixed(4)})`;
  }
  updateLightboxZoomUi();
}

function resetLightboxZoom({ immediate = false } = {}) {
  if (immediate) lightboxStage.classList.add('is-zoom-interacting');
  lightboxState.zoom = { scale: 1, x: 0, y: 0 };
  lightboxState.pinch = null;
  lightboxState.lastTap = null;
  lightboxStage.classList.remove('is-panning');
  Array.from(lightboxTrack.querySelectorAll('img')).forEach((img) => {
    img.style.transform = '';
  });
  updateLightboxZoomUi();
  if (immediate) {
    void lightboxStage.offsetWidth;
    lightboxStage.classList.remove('is-zoom-interacting');
  }
}

function setLightboxZoomAtPoint(nextScale, clientX, clientY, { interactive = false } = {}) {
  const img = getActiveLightboxImage();
  const { scale, x, y } = lightboxState.zoom;
  const clampedScale = Math.min(LIGHTBOX_ZOOM_MAX, Math.max(LIGHTBOX_ZOOM_MIN, nextScale));
  if (clampedScale <= 1.001) {
    applyLightboxZoom(1, 0, 0, { interactive });
    return;
  }
  const hasPoint = Number.isFinite(clientX) && Number.isFinite(clientY);
  let ox = 0;
  let oy = 0;
  if (hasPoint) {
    const { cx, cy } = getLightboxImageCenter(img);
    ox = clientX - cx;
    oy = clientY - cy;
  }
  const u = (ox - x) / scale;
  const v = (oy - y) / scale;
  applyLightboxZoom(clampedScale, ox - u * clampedScale, oy - v * clampedScale, { interactive });
}

function stepLightboxZoom(delta) {
  if (!lightboxState.open) return;
  const target = lightboxState.zoom.scale + delta;
  setLightboxZoomAtPoint(Math.round(target * 100) / 100, undefined, undefined, { interactive: false });
}

function toggleLightboxZoomAtPoint(clientX, clientY) {
  if (!lightboxState.open) return;
  if (lightboxState.zoom.scale > 1.05) {
    applyLightboxZoom(1, 0, 0, { interactive: false });
  } else {
    setLightboxZoomAtPoint(LIGHTBOX_DOUBLE_TAP_SCALE, clientX, clientY, { interactive: false });
  }
}

function getTouchPairMetrics(touches) {
  const a = touches[0];
  const b = touches[1];
  const dx = b.clientX - a.clientX;
  const dy = b.clientY - a.clientY;
  return {
    distance: Math.hypot(dx, dy),
    midX: (a.clientX + b.clientX) / 2,
    midY: (a.clientY + b.clientY) / 2,
  };
}

function setLightboxTrackOffset(offsetPx = 0) {
  const base = -lightboxState.index * 100;
  lightboxTrack.style.transform = offsetPx
    ? `translate3d(calc(${base}% + ${offsetPx}px), 0, 0)`
    : `translate3d(${base}%, 0, 0)`;
}

function shouldLoadLightboxSlide(slideIndex, currentIndex, radius = 1) {
  return Math.abs(slideIndex - currentIndex) <= radius;
}

function attachLightboxImageLoadState(img) {
  if (!img) return;
  if (img.getAttribute('src') && img.complete && img.naturalWidth > 0) {
    img.classList.add('is-loaded');
    return;
  }
  const reveal = () => {
    img.classList.add('is-loaded');
  };
  img.addEventListener('load', reveal, { once: true });
  img.addEventListener('error', reveal, { once: true });
}

function renderLightboxSlides() {
  lightboxTrack.replaceChildren(
    ...lightboxState.items.map((item, slideIndex) => {
      const shouldLoad = shouldLoadLightboxSlide(slideIndex, lightboxState.index);
      const img = el('img', {
        className: 'lightbox-img',
        src: shouldLoad ? item.url : undefined,
        dataset: { src: item.url },
        alt: item.alt || item.caption || 'Listing photo',
        draggable: 'false',
        decoding: 'sync',
      });
      if (shouldLoad) attachLightboxImageLoadState(img);
      return el('div', { className: 'lightbox-slide' }, [img]);
    }),
  );
}

function updateLightboxUi() {
  const total = lightboxState.items.length;
  if (!total) return;
  lightboxState.index = Math.min(total - 1, Math.max(0, lightboxState.index));
  const index = lightboxState.index;
  const current = lightboxState.items[index];
  const multiple = total > 1;

  setLightboxTrackOffset(0);
  lightboxCounter.textContent = multiple ? `${index + 1} / ${total}` : '';
  lightboxCounter.classList.toggle('hidden', !multiple);
  lightboxPrev.classList.toggle('hidden', !multiple);
  lightboxNext.classList.toggle('hidden', !multiple);
  lightboxPrev.disabled = index === 0;
  lightboxNext.disabled = index === total - 1;
  lightboxCaption.textContent = current.caption || '';
  if (lightboxCrop) {
    lightboxCrop.classList.toggle('hidden', typeof current.onCrop !== 'function');
  }
  Array.from(lightboxTrack.children).forEach((slide, slideIndex) => {
    slide.setAttribute('aria-hidden', slideIndex === index ? 'false' : 'true');
    if (shouldLoadLightboxSlide(slideIndex, index)) {
      const img = slide.querySelector('img');
      if (img && img.dataset.src && !img.getAttribute('src')) {
        attachLightboxImageLoadState(img);
        img.src = img.dataset.src;
        if (img.complete && img.naturalWidth > 0) img.classList.add('is-loaded');
      }
    }
  });
}

function goToLightboxIndex(nextIndex) {
  if (!lightboxState.open || !lightboxState.items.length) return;
  const target = Number.isFinite(nextIndex) ? Math.trunc(nextIndex) : lightboxState.index;
  const clampedTarget = Math.min(lightboxState.items.length - 1, Math.max(0, target));
  if (clampedTarget !== lightboxState.index) resetLightboxZoom({ immediate: true });
  lightboxState.index = clampedTarget;
  updateLightboxUi();
}

function stepLightbox(delta) {
  goToLightboxIndex(lightboxState.index + delta);
}

function clearLightboxClickSuppression() {
  if (lightboxState.suppressTimer) clearTimeout(lightboxState.suppressTimer);
  lightboxState.suppressTimer = null;
  lightboxState.suppressBackdropClick = false;
}

// After a horizontal drag, swallow the click the browser may synthesize on release so lifting the
// finger/mouse never closes the lightbox. Cleared by a short timer, by the next gesture start, or
// when the click is consumed, so a later genuine backdrop tap always closes.
function armLightboxClickSuppression() {
  clearLightboxClickSuppression();
  lightboxState.suppressBackdropClick = true;
  lightboxState.suppressTimer = setTimeout(() => {
    lightboxState.suppressTimer = null;
    lightboxState.suppressBackdropClick = false;
  }, 400);
}

function detachLightboxPointerListeners() {
  const cleanup = lightboxState.pointerCleanup;
  lightboxState.pointerCleanup = null;
  if (cleanup) cleanup();
}

function isLightboxControlTarget(target) {
  return Boolean(target?.closest?.('.lightbox-nav, button'));
}

function beginLightboxDrag(kind, x, y, pointerId = null) {
  clearLightboxClickSuppression();
  const mode = lightboxState.zoom.scale > 1.001 ? 'pan' : 'swipe';
  lightboxState.drag = {
    kind,
    mode,
    pointerId,
    startX: x,
    startY: y,
    startZoomX: lightboxState.zoom.x,
    startZoomY: lightboxState.zoom.y,
    startTime: performance.now(),
    dx: 0,
    dy: 0,
    axis: null,
    moved: false,
  };
  if (mode === 'pan') lightboxStage.classList.add('is-panning');
}

// Returns true when the gesture is actively panning or locked horizontal (caller should preventDefault).
function moveLightboxDrag(x, y) {
  const drag = lightboxState.drag;
  if (!drag) return false;
  drag.dx = x - drag.startX;
  drag.dy = y - drag.startY;
  if (Math.abs(drag.dx) > LIGHTBOX_DRAG_SLOP_PX || Math.abs(drag.dy) > LIGHTBOX_DRAG_SLOP_PX) {
    drag.moved = true;
  }

  if (drag.mode === 'pan') {
    applyLightboxZoom(lightboxState.zoom.scale, drag.startZoomX + drag.dx, drag.startZoomY + drag.dy, {
      interactive: true,
    });
    return true;
  }

  if (!drag.axis) {
    if (Math.abs(drag.dx) <= LIGHTBOX_DRAG_SLOP_PX && Math.abs(drag.dy) <= LIGHTBOX_DRAG_SLOP_PX) return false;
    drag.axis = Math.abs(drag.dx) > Math.abs(drag.dy) ? 'x' : 'y';
  }
  if (drag.axis !== 'x') return false;

  const total = lightboxState.items.length;
  const index = lightboxState.index;
  const pastStart = drag.dx > 0 && index === 0;
  const pastEnd = drag.dx < 0 && index === total - 1;
  const effectiveDx = total <= 1 || pastStart || pastEnd ? drag.dx * LIGHTBOX_EDGE_DAMPING : drag.dx;
  lightboxTrack.classList.add('is-dragging');
  setLightboxTrackOffset(effectiveDx);
  return true;
}

function endLightboxDrag(cancelled = false) {
  const drag = lightboxState.drag;
  lightboxState.drag = null;
  lightboxTrack.classList.remove('is-dragging');
  lightboxStage.classList.remove('is-panning');
  lightboxStage.classList.remove('is-zoom-interacting');
  if (!drag) return;
  if (drag.mode === 'pan') {
    if (drag.moved) armLightboxClickSuppression();
    return;
  }
  if (drag.axis === 'x') armLightboxClickSuppression();
  if (!lightboxState.open) return;
  let nextIndex = lightboxState.index;
  if (!cancelled && drag.axis === 'x') {
    nextIndex = resolveLightboxSwipe(
      drag.dx,
      performance.now() - drag.startTime,
      lightboxStage.clientWidth,
      lightboxState.index,
      lightboxState.items.length,
    );
  }
  // Always re-apply the resting transform so an aborted/short drag animates back into place.
  goToLightboxIndex(nextIndex);
}

function onLightboxKeydown(event) {
  if (!lightboxState.open || event.defaultPrevented || activeCropClose) return;
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeLightbox();
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    stepLightbox(-1);
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    stepLightbox(1);
  } else if (event.key === '+' || event.key === '=') {
    event.preventDefault();
    stepLightboxZoom(LIGHTBOX_ZOOM_STEP);
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault();
    stepLightboxZoom(-LIGHTBOX_ZOOM_STEP);
  } else if (event.key === '0') {
    event.preventDefault();
    applyLightboxZoom(1, 0, 0, { interactive: false });
  }
}

function normalizeLightboxItems(itemsOrUrl, startIndexOrCaption) {
  if (Array.isArray(itemsOrUrl)) {
    const items = itemsOrUrl
      .filter((item) => item && item.url)
      .map((item) => ({
        url: String(item.url),
        caption: item.caption ? String(item.caption) : '',
        alt: item.alt ? String(item.alt) : '',
        ...(typeof item.onCrop === 'function' ? { onCrop: item.onCrop } : {}),
      }));
    const requested = Number(startIndexOrCaption);
    return { items, startIndex: Number.isFinite(requested) ? Math.trunc(requested) : 0 };
  }
  if (!itemsOrUrl) return { items: [], startIndex: 0 };
  return {
    items: [
      {
        url: String(itemsOrUrl),
        caption: String(startIndexOrCaption || ''),
        alt: String(startIndexOrCaption || 'Listing photo'),
      },
    ],
    startIndex: 0,
  };
}

/**
 * Open the full-size photo lightbox.
 *   openLightbox([{ url, caption, alt? }, ...], startIndex)  -> swipeable gallery
 *   openLightbox(url, caption)                               -> legacy single photo
 */
function openLightbox(itemsOrUrl, startIndexOrCaption = 0) {
  const { items, startIndex } = normalizeLightboxItems(itemsOrUrl, startIndexOrCaption);
  if (!items.length) return;

  detachLightboxPointerListeners();
  lightboxState.drag = null;
  clearLightboxClickSuppression();
  if (!lightboxState.open) {
    const active = document.activeElement;
    lightboxState.returnFocus = active && active !== document.body && !lightbox.contains(active) ? active : null;
  }

  lightboxState.items = items;
  lightboxState.index = Math.min(items.length - 1, Math.max(0, startIndex));
  lightboxState.open = true;
  renderLightboxSlides();
  resetLightboxZoom({ immediate: true });

  // Jump straight to the starting slide without animating across the gallery: disable the
  // transition, position the track, un-hide, flush layout, then re-enable transitions.
  lightboxTrack.classList.add('is-dragging');
  lightboxTrack.style.transform = `translate3d(${-lightboxState.index * 100}%, 0, 0)`;
  updateLightboxUi();
  lightbox.classList.remove('hidden');
  document.body.classList.add('lightbox-open');
  void lightboxTrack.offsetWidth;
  lightboxTrack.classList.remove('is-dragging');

  if (!lightboxState.keydownAttached) {
    document.addEventListener('keydown', onLightboxKeydown);
    lightboxState.keydownAttached = true;
  }
  // Move focus into the dialog so arrow keys don't also drive whatever was focused underneath.
  try {
    lightboxClose.focus({ preventScroll: true });
  } catch {
    lightboxClose.focus();
  }
}

function closeLightbox() {
  detachLightboxPointerListeners();
  lightboxState.drag = null;
  clearLightboxClickSuppression();
  resetLightboxZoom({ immediate: true });
  if (lightboxState.keydownAttached) {
    document.removeEventListener('keydown', onLightboxKeydown);
    lightboxState.keydownAttached = false;
  }
  lightbox.classList.add('hidden');
  document.body.classList.remove('lightbox-open');
  lightboxTrack.classList.remove('is-dragging');
  lightboxTrack.style.transform = '';
  lightboxTrack.replaceChildren();
  lightboxCounter.textContent = '';
  lightboxCaption.textContent = '';
  if (lightboxCrop) lightboxCrop.classList.add('hidden');

  const wasOpen = lightboxState.open;
  const returnFocus = lightboxState.returnFocus;
  lightboxState.items = [];
  lightboxState.index = 0;
  lightboxState.open = false;
  lightboxState.suppressBackdropClick = false;
  lightboxState.returnFocus = null;
  if (wasOpen && returnFocus?.isConnected && typeof returnFocus.focus === 'function') {
    try {
      returnFocus.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

lightboxClose.addEventListener('click', closeLightbox);
lightboxPrev.addEventListener('click', () => stepLightbox(-1));
lightboxNext.addEventListener('click', () => stepLightbox(1));
lightboxZoomOut?.addEventListener('click', () => stepLightboxZoom(-LIGHTBOX_ZOOM_STEP));
lightboxZoomReset?.addEventListener('click', () => applyLightboxZoom(1, 0, 0, { interactive: false }));
lightboxZoomIn?.addEventListener('click', () => stepLightboxZoom(LIGHTBOX_ZOOM_STEP));
lightboxCrop?.addEventListener('click', () => {
  if (!lightboxState.open) return;
  const current = lightboxState.items[lightboxState.index];
  if (typeof current?.onCrop === 'function') {
    current.onCrop(lightboxState.index);
  }
});

// A new gesture anywhere in the lightbox starts fresh, so a stale suppression never eats a real tap.
lightbox.addEventListener('pointerdown', () => {
  if (lightboxState.suppressBackdropClick && !lightboxState.drag) clearLightboxClickSuppression();
});

lightbox.addEventListener('click', (event) => {
  if (!lightboxState.open) return;
  if (lightboxState.suppressBackdropClick) {
    clearLightboxClickSuppression();
    return;
  }
  const target = event.target;
  const isBackdrop =
    target === lightbox ||
    target === lightboxStage ||
    target === lightboxTrack ||
    target?.classList?.contains('lightbox-slide') ||
    target?.classList?.contains('lightbox-topbar');
  if (isBackdrop) closeLightbox();
});

// Touch swipe, pinch-to-zoom, pan when zoomed, and double-tap zoom.
lightboxStage.addEventListener(
  'touchstart',
  (event) => {
    if (!lightboxState.open) return;
    if (event.touches.length === 2) {
      if (lightboxState.drag?.kind === 'touch') endLightboxDrag(true);
      const { distance, midX, midY } = getTouchPairMetrics(event.touches);
      const img = getActiveLightboxImage();
      const { cx, cy } = getLightboxImageCenter(img);
      const { scale, x, y } = lightboxState.zoom;
      const ox = midX - cx;
      const oy = midY - cy;
      lightboxState.pinch = {
        startDistance: Math.max(1, distance),
        startScale: scale,
        anchorU: (ox - x) / scale,
        anchorV: (oy - y) / scale,
      };
      lightboxState.lastTap = null;
      return;
    }
    if (event.touches.length !== 1) {
      if (lightboxState.drag?.kind === 'touch') endLightboxDrag(true);
      lightboxState.pinch = null;
      return;
    }
    if (isLightboxControlTarget(event.target)) return;
    const touch = event.touches[0];
    beginLightboxDrag('touch', touch.clientX, touch.clientY);
  },
  { passive: true },
);

lightboxStage.addEventListener(
  'touchmove',
  (event) => {
    if (!lightboxState.open) return;
    if (event.touches.length === 2 && lightboxState.pinch) {
      if (event.cancelable) event.preventDefault();
      const { distance, midX, midY } = getTouchPairMetrics(event.touches);
      const pinch = lightboxState.pinch;
      const nextScale = Math.min(
        LIGHTBOX_ZOOM_MAX,
        Math.max(LIGHTBOX_ZOOM_MIN, pinch.startScale * (distance / pinch.startDistance)),
      );
      const img = getActiveLightboxImage();
      const { cx, cy } = getLightboxImageCenter(img);
      const ox = midX - cx;
      const oy = midY - cy;
      applyLightboxZoom(nextScale, ox - pinch.anchorU * nextScale, oy - pinch.anchorV * nextScale, {
        interactive: true,
      });
      return;
    }
    const drag = lightboxState.drag;
    if (!drag || drag.kind !== 'touch') return;
    if (event.touches.length > 1) {
      endLightboxDrag(true);
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    if (moveLightboxDrag(touch.clientX, touch.clientY) && event.cancelable) event.preventDefault();
  },
  { passive: false },
);

lightboxStage.addEventListener('touchend', (event) => {
  if (lightboxState.pinch && event.touches.length < 2) {
    lightboxState.pinch = null;
    lightboxStage.classList.remove('is-zoom-interacting');
    armLightboxClickSuppression();
    if (event.touches.length === 1 && lightboxState.zoom.scale > 1.001) {
      const remaining = event.touches[0];
      beginLightboxDrag('touch', remaining.clientX, remaining.clientY);
    }
    return;
  }
  const drag = lightboxState.drag;
  if (drag?.kind !== 'touch') return;
  if (event.touches.length > 0) return;
  const touch = event.changedTouches?.[0];
  if (touch) moveLightboxDrag(touch.clientX, touch.clientY);
  const wasTap = !drag.moved && touch && event.target?.closest?.('.lightbox-img');
  endLightboxDrag(false);
  if (wasTap) {
    const now = performance.now();
    const prev = lightboxState.lastTap;
    if (
      prev &&
      now - prev.time <= LIGHTBOX_DOUBLE_TAP_MS &&
      Math.hypot(touch.clientX - prev.x, touch.clientY - prev.y) <= LIGHTBOX_DOUBLE_TAP_DIST_PX
    ) {
      lightboxState.lastTap = null;
      lightboxState.lastTouchZoomAt = now;
      armLightboxClickSuppression();
      toggleLightboxZoomAtPoint(touch.clientX, touch.clientY);
    } else {
      lightboxState.lastTap = { time: now, x: touch.clientX, y: touch.clientY };
    }
  }
});

lightboxStage.addEventListener('touchcancel', () => {
  lightboxState.pinch = null;
  lightboxStage.classList.remove('is-zoom-interacting');
  if (lightboxState.drag?.kind !== 'touch') return;
  endLightboxDrag(true);
});

// Mouse wheel / trackpad pinch zoom around the cursor.
lightboxStage.addEventListener(
  'wheel',
  (event) => {
    if (!lightboxState.open) return;
    if (isLightboxControlTarget(event.target)) return;
    event.preventDefault();
    const intensity = event.ctrlKey ? 0.01 : 0.002;
    const factor = Math.exp(-event.deltaY * intensity);
    const nextScale = lightboxState.zoom.scale * factor;
    setLightboxZoomAtPoint(nextScale, event.clientX, event.clientY, { interactive: true });
  },
  { passive: false },
);

// Double-click toggles zoom around the clicked point.
lightboxStage.addEventListener('dblclick', (event) => {
  if (!lightboxState.open) return;
  if (isLightboxControlTarget(event.target)) return;
  if (!event.target?.closest?.('.lightbox-img')) return;
  if (performance.now() - lightboxState.lastTouchZoomAt < 500) return;
  event.preventDefault();
  toggleLightboxZoomAtPoint(event.clientX, event.clientY);
});

// Mouse / pen drag. Window listeners are attached per gesture and always removed on release,
// cancel, or closeLightbox().
lightboxStage.addEventListener('pointerdown', (event) => {
  if (!lightboxState.open || event.pointerType === 'touch' || event.button !== 0) return;
  if (isLightboxControlTarget(event.target)) return;
  if (event.pointerType === 'mouse') event.preventDefault();

  detachLightboxPointerListeners();
  const pointerId = event.pointerId;
  beginLightboxDrag('pointer', event.clientX, event.clientY, pointerId);

  const onMove = (moveEvent) => {
    if (moveEvent.pointerId !== pointerId || lightboxState.drag?.kind !== 'pointer') return;
    if (moveLightboxDrag(moveEvent.clientX, moveEvent.clientY)) moveEvent.preventDefault();
  };
  const onUp = (upEvent) => {
    if (upEvent.pointerId !== pointerId) return;
    detachLightboxPointerListeners();
    if (lightboxState.drag?.kind === 'pointer') {
      moveLightboxDrag(upEvent.clientX, upEvent.clientY);
      endLightboxDrag(false);
    }
  };
  const onCancel = (cancelEvent) => {
    if (cancelEvent.pointerId !== pointerId) return;
    detachLightboxPointerListeners();
    if (lightboxState.drag?.kind === 'pointer') endLightboxDrag(true);
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onCancel);
  lightboxState.pointerCleanup = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
  };
});

// ---- Photo Cropper ------------------------------------------------------------------------------

const CROP_ASPECT_PRESETS = [
  { label: 'Free', ratio: null },
  { label: '1:1', ratio: 1 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '3:4', ratio: 3 / 4 },
  { label: '4:5', ratio: 4 / 5 },
  { label: '16:9', ratio: 16 / 9 },
];

function isCroppablePhotoName(name) {
  if (!name || typeof name !== 'string') return false;
  return !/\.gif$/i.test(name.trim());
}

function createPhotoCropButton({ label, disabled = false, onClick }) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'photo-crop-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2.2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return el(
    'button',
    {
      type: 'button',
      className: 'photo-crop-btn',
      title: 'Crop photo',
      ariaLabel: label || 'Crop photo',
      disabled,
      onClick: (event) => {
        event.stopPropagation();
        onClick(event);
      },
    },
    [svg],
  );
}

function clamp01(value) {
  return Math.min(1, Math.max(0, value));
}

function updateLightboxSlideImage(index, nextUrl, nextCaption) {
  if (!lightboxState.open || index < 0 || index >= lightboxState.items.length) return;
  const item = lightboxState.items[index];
  item.url = nextUrl;
  if (typeof nextCaption === 'string') item.caption = nextCaption;
  const slide = lightboxTrack.children[index];
  const img = slide?.querySelector('img');
  if (img) {
    img.dataset.src = nextUrl;
    img.classList.remove('is-loaded');
    attachLightboxImageLoadState(img);
    img.src = nextUrl;
    if (img.complete && img.naturalWidth > 0) img.classList.add('is-loaded');
  }
  if (index === lightboxState.index && typeof nextCaption === 'string') {
    lightboxCaption.textContent = nextCaption;
  }
}

function fitAspectBox(normW, normH, aspectRatio, naturalWidth, naturalHeight) {
  const natRatio = naturalWidth / naturalHeight;
  const targetNormRatio = aspectRatio / natRatio;
  let w = normW;
  let h = w / targetNormRatio;
  if (h > normH) {
    h = normH;
    w = h * targetNormRatio;
  }
  if (w > 1) {
    w = 1;
    h = w / targetNormRatio;
  }
  if (h > 1) {
    h = 1;
    w = h * targetNormRatio;
  }
  return { w: clamp01(w), h: clamp01(h) };
}

function openPhotoCropper({ src, filename, mimeType, title = 'Crop Photo', onSave }) {
  if (!cropOverlay || !src || typeof onSave !== 'function') return;
  if (activeCropClose) activeCropClose();

  const returnFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : null;
  let closed = false;
  let saving = false;
  let activeRatio = null;
  let naturalWidth = 0;
  let naturalHeight = 0;
  let displayW = 0;
  let displayH = 0;
  let crop = { x: 0, y: 0, w: 1, h: 1 };
  let drag = null;

  const dimsEl = el('span', { className: 'crop-dims', text: 'Loading…' });
  const stageEl = el('div', { className: 'crop-stage' });
  const frameEl = el('div', { className: 'crop-frame hidden' });
  const imgEl = el('img', {
    className: 'crop-image',
    src,
    alt: filename || 'Photo to crop',
    draggable: false,
  });
  const cropBoxEl = el('div', { className: 'crop-box' });
  const gridEl = el('div', { className: 'crop-grid' });
  const handleDirs = ['nw', 'ne', 'sw', 'se', 'n', 's', 'w', 'e'];
  const handles = handleDirs.map((dir) =>
    el('button', {
      type: 'button',
      className: `crop-handle crop-handle-${dir}`,
      dataset: { dir },
      ariaLabel: `Resize crop ${dir}`,
    }),
  );
  cropBoxEl.append(gridEl, ...handles);
  frameEl.append(imgEl, cropBoxEl);

  const loadingEl = el('p', { className: 'crop-loading', text: 'Loading photo…' });
  stageEl.append(loadingEl, frameEl);

  const aspectBtns = [];
  const aspectRow = el('div', { className: 'crop-aspect-row', role: 'group', ariaLabel: 'Aspect ratio' });

  const cancelBtn = el('button', { type: 'button', className: 'btn btn-secondary btn-sm', text: 'Cancel' });
  const saveBtn = el('button', { type: 'button', className: 'btn btn-primary btn-sm', text: 'Save Crop', disabled: true });

  const setSaving = (nextSaving) => {
    saving = nextSaving;
    cancelBtn.disabled = nextSaving;
    saveBtn.disabled = nextSaving || !naturalWidth;
    saveBtn.textContent = nextSaving ? 'Saving…' : 'Save Crop';
    for (const btn of aspectBtns) btn.disabled = nextSaving || !naturalWidth;
  };

  const renderCropBox = () => {
    if (!naturalWidth || !naturalHeight || !displayW || !displayH) return;
    cropBoxEl.style.left = `${crop.x * displayW}px`;
    cropBoxEl.style.top = `${crop.y * displayH}px`;
    cropBoxEl.style.width = `${crop.w * displayW}px`;
    cropBoxEl.style.height = `${crop.h * displayH}px`;
    const pxW = Math.max(1, Math.round(crop.w * naturalWidth));
    const pxH = Math.max(1, Math.round(crop.h * naturalHeight));
    dimsEl.textContent = `${pxW} × ${pxH} px`;
  };

  const layoutFrame = () => {
    if (!naturalWidth || !naturalHeight || closed) return;
    const availW = Math.max(120, stageEl.clientWidth - 40);
    const availH = Math.max(120, stageEl.clientHeight - 40);
    const scale = Math.min(availW / naturalWidth, availH / naturalHeight, 1);
    displayW = Math.max(1, Math.round(naturalWidth * scale));
    displayH = Math.max(1, Math.round(naturalHeight * scale));
    imgEl.style.width = `${displayW}px`;
    imgEl.style.height = `${displayH}px`;
    frameEl.style.width = `${displayW}px`;
    frameEl.style.height = `${displayH}px`;
    renderCropBox();
  };

  const applyAspectPreset = (ratio) => {
    const prevRatio = activeRatio;
    activeRatio = ratio;
    for (const btn of aspectBtns) {
      const btnRatio = btn.dataset.ratio === '' ? null : Number(btn.dataset.ratio);
      btn.classList.toggle('active', btnRatio === ratio);
    }
    if (!naturalWidth || !naturalHeight) return;
    if (ratio === null) {
      if (prevRatio !== null) {
        crop = { x: 0, y: 0, w: 1, h: 1 };
      }
      renderCropBox();
      return;
    }
    const cx = crop.x + crop.w / 2;
    const cy = crop.y + crop.h / 2;
    const fitted = fitAspectBox(crop.w, crop.h, ratio, naturalWidth, naturalHeight);
    const nextW = fitted.w;
    const nextH = fitted.h;
    crop = {
      x: Math.min(1 - nextW, Math.max(0, cx - nextW / 2)),
      y: Math.min(1 - nextH, Math.max(0, cy - nextH / 2)),
      w: nextW,
      h: nextH,
    };
    renderCropBox();
  };

  for (const preset of CROP_ASPECT_PRESETS) {
    const btn = el('button', {
      type: 'button',
      className: `crop-aspect-btn${preset.ratio === null ? ' active' : ''}`,
      text: preset.label,
      dataset: { ratio: preset.ratio === null ? '' : String(preset.ratio) },
      disabled: true,
      onClick: () => applyAspectPreset(preset.ratio),
    });
    aspectBtns.push(btn);
    aspectRow.append(btn);
  }

  const onPointerMove = (event) => {
    if (!drag || event.pointerId !== drag.pointerId || !displayW || !displayH) return;
    event.preventDefault();
    const dx = (event.clientX - drag.startX) / displayW;
    const dy = (event.clientY - drag.startY) / displayH;
    const start = drag.startCrop;
    const minW = Math.min(1, Math.max(16 / naturalWidth, 32 / displayW));
    const minH = Math.min(1, Math.max(16 / naturalHeight, 32 / displayH));

    if (drag.mode === 'move') {
      crop = {
        x: Math.min(1 - start.w, Math.max(0, start.x + dx)),
        y: Math.min(1 - start.h, Math.max(0, start.y + dy)),
        w: start.w,
        h: start.h,
      };
      renderCropBox();
      return;
    }

    let left = start.x;
    let right = start.x + start.w;
    let top = start.y;
    let bottom = start.y + start.h;
    const dir = drag.mode;

    if (dir.includes('w')) left = Math.min(right - minW, Math.max(0, start.x + dx));
    if (dir.includes('e')) right = Math.max(left + minW, Math.min(1, start.x + start.w + dx));
    if (dir.includes('n')) top = Math.min(bottom - minH, Math.max(0, start.y + dy));
    if (dir.includes('s')) bottom = Math.max(top + minH, Math.min(1, start.y + start.h + dy));

    let nextW = right - left;
    let nextH = bottom - top;

    if (activeRatio !== null) {
      const targetNormRatio = activeRatio / (naturalWidth / naturalHeight);
      const isVerticalEdge = dir === 'n' || dir === 's';
      const isHorizontalEdge = dir === 'w' || dir === 'e';
      if (isVerticalEdge) {
        nextW = nextH * targetNormRatio;
        const cx = (start.x + start.x + start.w) / 2;
        if (nextW > 1) {
          nextW = 1;
          nextH = nextW / targetNormRatio;
        }
        left = Math.min(1 - nextW, Math.max(0, cx - nextW / 2));
        right = left + nextW;
        if (dir.includes('n')) top = bottom - nextH;
        else bottom = top + nextH;
      } else if (isHorizontalEdge) {
        nextH = nextW / targetNormRatio;
        const cy = (start.y + start.y + start.h) / 2;
        if (nextH > 1) {
          nextH = 1;
          nextW = nextH * targetNormRatio;
        }
        top = Math.min(1 - nextH, Math.max(0, cy - nextH / 2));
        bottom = top + nextH;
        if (dir.includes('w')) left = right - nextW;
        else right = left + nextW;
      } else {
        nextH = nextW / targetNormRatio;
        if (dir.includes('n')) {
          if (bottom - nextH < 0) {
            nextH = bottom;
            nextW = nextH * targetNormRatio;
          }
          top = bottom - nextH;
        } else {
          if (top + nextH > 1) {
            nextH = 1 - top;
            nextW = nextH * targetNormRatio;
          }
          bottom = top + nextH;
        }
        if (dir.includes('w')) {
          left = Math.max(0, right - nextW);
        } else {
          right = Math.min(1, left + nextW);
        }
      }
      if (right - left < minW || bottom - top < minH) {
        renderCropBox();
        return;
      }
    }

    crop = {
      x: clamp01(left),
      y: clamp01(top),
      w: Math.min(1 - clamp01(left), Math.max(minW, right - left)),
      h: Math.min(1 - clamp01(top), Math.max(minH, bottom - top)),
    };
    renderCropBox();
  };

  const endDrag = () => {
    if (!drag) return;
    drag = null;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
  };

  const startDrag = (event, mode) => {
    if (saving || !naturalWidth || event.button > 0) return;
    event.preventDefault();
    event.stopPropagation();
    drag = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      startCrop: { ...crop },
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
  };

  cropBoxEl.addEventListener('pointerdown', (event) => {
    const handle = event.target?.closest?.('.crop-handle');
    startDrag(event, handle ? handle.dataset.dir : 'move');
  });

  const onKeydown = (event) => {
    if (event.key === 'Escape' && !saving) {
      event.preventDefault();
      close();
    }
  };

  const onResize = () => layoutFrame();

  const close = () => {
    if (closed) return;
    closed = true;
    endDrag();
    window.removeEventListener('resize', onResize);
    document.removeEventListener('keydown', onKeydown);
    cropOverlay.classList.add('hidden');
    cropOverlay.replaceChildren();
    document.body.classList.remove('crop-open');
    if (activeCropClose === close) activeCropClose = null;
    if (returnFocus && typeof returnFocus.focus === 'function') {
      try {
        returnFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  };

  cancelBtn.addEventListener('click', () => {
    if (!saving) close();
  });

  saveBtn.addEventListener('click', async () => {
    if (saving || !naturalWidth || !naturalHeight) return;
    const sx = Math.max(0, Math.min(naturalWidth - 1, Math.round(crop.x * naturalWidth)));
    const sy = Math.max(0, Math.min(naturalHeight - 1, Math.round(crop.y * naturalHeight)));
    const sw = Math.max(1, Math.min(naturalWidth - sx, Math.round(crop.w * naturalWidth)));
    const sh = Math.max(1, Math.min(naturalHeight - sy, Math.round(crop.h * naturalHeight)));

    setSaving(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not initialize canvas.');
      ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, sw, sh);

      const isPng = mimeType === 'image/png' || /\.png$/i.test(filename || '');
      const outType = isPng ? 'image/png' : 'image/jpeg';
      const outExt = isPng ? 'png' : 'jpg';
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob(
          (result) => (result ? resolve(result) : reject(new Error('Could not encode cropped image.'))),
          outType,
          isPng ? undefined : 0.92,
        );
      });
      const baseName = (filename || 'photo').replace(/\.[^.]*$/, '');
      const outName = `${baseName || 'photo'}.${outExt}`;
      const file = new File([blob], outName, { type: outType, lastModified: Date.now() });
      const ok = await onSave(file);
      if (ok !== false) close();
    } catch (error) {
      showToast(error?.message || 'Could not crop photo.', 'error');
    } finally {
      if (!closed) setSaving(false);
    }
  });

  activeCropClose = close;
  cropOverlay.replaceChildren(
    el('div', { className: 'crop-topbar' }, [
      el('div', { className: 'crop-title-group' }, [
        el('h2', { className: 'crop-title', text: title }),
        dimsEl,
      ]),
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-sm',
        text: 'Close',
        onClick: () => {
          if (!saving) close();
        },
      }),
    ]),
    stageEl,
    el('div', { className: 'crop-controls' }, [
      aspectRow,
      el('div', { className: 'crop-actions' }, [cancelBtn, saveBtn]),
    ]),
  );
  cropOverlay.classList.remove('hidden');
  document.body.classList.add('crop-open');
  document.addEventListener('keydown', onKeydown);
  window.addEventListener('resize', onResize);

  const onReady = () => {
    if (closed) return;
    naturalWidth = imgEl.naturalWidth;
    naturalHeight = imgEl.naturalHeight;
    if (!naturalWidth || !naturalHeight) {
      loadingEl.className = 'crop-error';
      loadingEl.textContent = 'Could not load photo dimensions.';
      return;
    }
    loadingEl.classList.add('hidden');
    frameEl.classList.remove('hidden');
    saveBtn.disabled = false;
    for (const btn of aspectBtns) btn.disabled = false;
    layoutFrame();
    try {
      saveBtn.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  };

  imgEl.addEventListener('load', onReady, { once: true });
  imgEl.addEventListener(
    'error',
    () => {
      if (closed) return;
      loadingEl.className = 'crop-error';
      loadingEl.textContent = 'Could not load photo for cropping.';
    },
    { once: true },
  );
  if (imgEl.complete && imgEl.naturalWidth > 0) onReady();
}

function cropListingPhoto(listingId, photo, lightboxIndex = null) {
  if (!isCroppablePhotoName(photo.filename)) {
    showToast('GIF images cannot be cropped.', 'error');
    return;
  }
  openPhotoCropper({
    src: photo.url,
    filename: photo.filename,
    title: `Crop photo ${photo.index}`,
    onSave: async (file) => {
      const fd = new FormData();
      fd.append('photo', file, file.name);
      const res = await api(`/api/listings/${encodeURIComponent(listingId)}/photos/${encodeURIComponent(photo.filename)}`, {
        method: 'PUT',
        body: fd,
      });
      const updated = res.listing;
      if (updated) {
        const merged = state.listings.map((item) => (item.id === updated.id ? updated : item));
        applyListings(merged);
        const r = route();
        if (r.name === 'detail' && r.id === listingId) {
          refreshPhotosCardInPlace(updated);
        }
        if (lightboxIndex !== null) {
          const nextPhoto = updated.photos[photo.index - 1];
          if (nextPhoto) {
            updateLightboxSlideImage(lightboxIndex, nextPhoto.url, `${nextPhoto.index}. ${nextPhoto.filename}`);
            if (lightboxState.items[lightboxIndex]) {
              lightboxState.items[lightboxIndex].onCrop = (idx) => cropListingPhoto(listingId, nextPhoto, idx);
            }
          }
        }
      }
      showToast('Photo cropped.', 'success');
      return true;
    },
  });
}

function cropLocalPhoto(item, rerender, label, lightboxIndex = null) {
  if (!isCroppablePhotoName(item.file?.name)) {
    showToast('GIF images cannot be cropped.', 'error');
    return;
  }
  openPhotoCropper({
    src: item.previewUrl,
    filename: item.file.name,
    mimeType: item.file.type,
    title: label ? `Crop ${label}` : 'Crop Photo',
    onSave: async (file) => {
      const prevUrl = item.previewUrl;
      item.file = file;
      item.previewUrl = URL.createObjectURL(file);
      if (lightboxIndex !== null) {
        updateLightboxSlideImage(lightboxIndex, item.previewUrl, `${label || file.name}`);
      }
      if (prevUrl) URL.revokeObjectURL(prevUrl);
      rerender();
      showToast('Photo cropped.', 'success');
      return true;
    },
  });
}

// ---- Multi-Shot In-App Camera -------------------------------------------------------------------

function svgIcon(kind, className = '') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);

  const add = (tag, attrs) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  };

  if (kind === 'camera') {
    add('path', { d: 'M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z' });
    add('circle', { cx: '12', cy: '13', r: '3' });
  } else if (kind === 'library') {
    add('rect', { x: '3', y: '3', width: '18', height: '18', rx: '2', ry: '2' });
    add('circle', { cx: '8.5', cy: '8.5', r: '1.5' });
    add('polyline', { points: '21 15 16 10 5 21' });
  } else if (kind === 'flip') {
    add('path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' });
    add('path', { d: 'M3 3v5h5' });
    add('path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' });
    add('path', { d: 'M16 16h5v5' });
  } else if (kind === 'flash') {
    add('polygon', { points: '13 2 3 14 12 14 11 22 21 10 12 10 13 2' });
  } else if (kind === 'trash') {
    add('polyline', { points: '3 6 5 6 21 6' });
    add('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' });
    add('path', { d: 'M10 11v6' });
    add('path', { d: 'M14 11v6' });
    add('path', { d: 'M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2' });
  } else if (kind === 'search') {
    add('circle', { cx: '11', cy: '11', r: '7' });
    add('line', { x1: '21', y1: '21', x2: '16.65', y2: '16.65' });
  } else if (kind === 'copy') {
    add('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' });
    add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
  } else if (kind === 'check') {
    add('polyline', { points: '20 6 9 17 4 12' });
  } else if (kind === 'grip') {
    for (const cy of ['6', '12', '18']) {
      for (const cx of ['9', '15']) {
        add('circle', { cx, cy, r: '1.5', fill: 'currentColor', stroke: 'none' });
      }
    }
  } else if (kind === 'aspect-portrait') {
    add('rect', { x: '6', y: '3', width: '12', height: '18', rx: '2', ry: '2' });
  } else if (kind === 'aspect-square') {
    add('rect', { x: '4', y: '4', width: '16', height: '16', rx: '2', ry: '2' });
  } else if (kind === 'pin') {
    add('path', { d: 'M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z' });
    add('circle', { cx: '12', cy: '10', r: '3' });
  } else if (kind === 'video') {
    add('polygon', { points: '23 7 16 12 23 17 23 7' });
    add('rect', { x: '1', y: '5', width: '15', height: '14', rx: '2', ry: '2' });
  }
  return svg;
}

function maxPhotosLimit() {
  return Math.max(...(state.config?.allPlatforms?.map((p) => p.maxPhotos) || [24]));
}

function maxVideosLimit() {
  return state.config?.maxVideosPerListing || 5;
}

function isVideoFile(file) {
  if (!file) return false;
  if (typeof file.type === 'string' && file.type.toLowerCase().startsWith('video/')) return true;
  return /\.(mp4|mov|webm|3gp|3g2|m4v)$/i.test(file.name || '');
}

function canUseLiveCamera() {
  return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function');
}

function canRecordLiveVideo() {
  return canUseLiveCamera() && typeof MediaRecorder === 'function';
}

function pickVideoRecorderMimeType() {
  if (typeof MediaRecorder !== 'function' || typeof MediaRecorder.isTypeSupported !== 'function') return '';
  const candidates = [
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ];
  for (const candidate of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {
      // ignore unsupported query
    }
  }
  return '';
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function computeCameraCrop(videoWidth, videoHeight, aspect) {
  if (aspect === 'square') {
    const side = Math.min(videoWidth, videoHeight);
    return {
      sx: Math.floor((videoWidth - side) / 2),
      sy: Math.floor((videoHeight - side) / 2),
      sw: side,
      sh: side,
      width: side,
      height: side,
    };
  }
  return {
    sx: 0,
    sy: 0,
    sw: videoWidth,
    sh: videoHeight,
    width: videoWidth,
    height: videoHeight,
  };
}

function openMultiShotCamera({
  existingCount = 0,
  existingVideoCount = 0,
  maxPhotos = maxPhotosLimit(),
  maxVideos = maxVideosLimit(),
  allowVideo = false,
  initialMode = 'photo',
  onDone,
}) {
  const startMode = allowVideo && initialMode === 'video' ? 'video' : 'photo';
  if (startMode === 'photo' && existingCount >= maxPhotos && (!allowVideo || existingVideoCount >= maxVideos)) {
    showToast(`Maximum ${maxPhotos} photos already reached.`, 'error');
    return;
  }
  if (startMode === 'video' && existingVideoCount >= maxVideos) {
    showToast(`Maximum ${maxVideos} videos already reached.`, 'error');
    return;
  }
  if (activeCameraClose) activeCameraClose(false, true);

  const session = {
    stream: null,
    streamHasAudio: false,
    streamAttemptId: 0,
    facingMode: 'environment',
    torchOn: false,
    torchSupported: false,
    hasMultipleCameras: false,
    liveActive: false,
    liveReady: false,
    wasLiveBeforeHide: false,
    capturing: false,
    pendingCapture: null,
    recording: false,
    recorder: null,
    recordChunks: [],
    recordStartMs: 0,
    recordTimer: null,
    pendingRecording: null,
    closed: false,
    shotCounter: 0,
    videoCounter: 0,
    mode: startMode, // 'photo' | 'video'
    aspect: state.cameraAspect === 'square' ? 'square' : 'portrait',
    shots: [], // { file, previewUrl, kind: 'photo' | 'video', durationSec?: number }
  };
  let fallbackCamLabel = null;
  let fallbackVidLabel = null;

  const video = el('video', { className: 'camera-video' });
  video.autoplay = true;
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('muted', '');

  const flashEl = el('div', { className: 'camera-flash' });
  const statusEl = el('div', { className: 'camera-status' });
  const shotPreviewEl = el('div', { className: 'camera-shot-preview hidden' });

  const counterEl = el('span', { className: 'camera-counter' });
  const recTimerEl = el('span', { className: 'camera-rec-badge hidden' }, [
    el('span', { className: 'camera-rec-dot' }),
    el('span', { className: 'camera-rec-time', text: '0:00' }),
  ]);
  const recTimeText = recTimerEl.querySelector('.camera-rec-time');

  const torchBtn = el('button', {
    type: 'button',
    className: 'camera-pill-btn hidden',
    'aria-label': 'Toggle flash',
    onClick: () => void toggleTorch(),
  }, [svgIcon('flash', 'picker-icon'), el('span', { text: 'Flash' })]);
  torchBtn.querySelector('svg').style.width = '16px';
  torchBtn.querySelector('svg').style.height = '16px';

  const flipBtn = el('button', {
    type: 'button',
    className: 'camera-pill-btn hidden',
    'aria-label': 'Switch camera',
    onClick: () => {
      if (session.recording) return;
      session.facingMode = session.facingMode === 'environment' ? 'user' : 'environment';
      void startStream();
    },
  }, [svgIcon('flip', 'picker-icon'), el('span', { text: 'Flip' })]);
  flipBtn.querySelector('svg').style.width = '16px';
  flipBtn.querySelector('svg').style.height = '16px';

  const topbar = el('div', { className: 'camera-topbar' }, [
    el('div', { className: 'camera-topbar-group' }, [counterEl, recTimerEl]),
    el('div', { className: 'camera-topbar-group' }, [torchBtn, flipBtn]),
  ]);

  const frame = el('div', { className: 'camera-frame' }, [video, flashEl]);
  const stage = el('div', { className: 'camera-stage' }, [frame, statusEl, topbar, shotPreviewEl]);

  const tray = el('div', { className: 'camera-tray' });

  const photoModeBtn = el(
    'button',
    {
      type: 'button',
      role: 'radio',
      className: 'camera-aspect-btn',
      'aria-checked': String(session.mode === 'photo'),
      onClick: () => void setMode('photo'),
    },
    [svgIcon('camera', 'camera-aspect-icon'), el('span', { text: 'Photo' })],
  );

  const videoModeBtn = el(
    'button',
    {
      type: 'button',
      role: 'radio',
      className: 'camera-aspect-btn',
      'aria-checked': String(session.mode === 'video'),
      onClick: () => void setMode('video'),
    },
    [svgIcon('video', 'camera-aspect-icon'), el('span', { text: 'Video' })],
  );

  const modeToggle = el('div', { className: 'camera-aspect-toggle', role: 'radiogroup', 'aria-label': 'Capture mode' }, [
    photoModeBtn,
    videoModeBtn,
  ]);

  const portraitAspectBtn = el(
    'button',
    {
      type: 'button',
      role: 'radio',
      className: 'camera-aspect-btn',
      'aria-checked': 'true',
      title: 'Rectangular portrait',
      onClick: () => setAspect('portrait'),
    },
    [svgIcon('aspect-portrait', 'camera-aspect-icon'), el('span', { text: 'Portrait' })],
  );

  const squareAspectBtn = el(
    'button',
    {
      type: 'button',
      role: 'radio',
      className: 'camera-aspect-btn',
      'aria-checked': 'false',
      title: 'Square (1:1)',
      onClick: () => setAspect('square'),
    },
    [svgIcon('aspect-square', 'camera-aspect-icon'), el('span', { text: 'Square' })],
  );

  const aspectToggle = el('div', { className: 'camera-aspect-toggle', role: 'radiogroup', 'aria-label': 'Photo shape' }, [
    portraitAspectBtn,
    squareAspectBtn,
  ]);

  const aspectBar = el('div', { className: 'camera-aspect-bar hidden' }, [
    allowVideo ? modeToggle : null,
    aspectToggle,
  ]);

  const cancelBtn = el('button', {
    type: 'button',
    className: 'camera-cancel-btn',
    text: 'Cancel',
    onClick: () => void close(false, false),
  });

  const shutterBtn = el('button', {
    type: 'button',
    className: 'camera-shutter',
    'aria-label': session.mode === 'video' ? 'Record video' : 'Take photo',
    disabled: true,
    onClick: () => {
      if (session.mode === 'video') {
        if (session.recording) stopRecording();
        else void startRecording();
      } else {
        void captureShot();
      }
    },
  }, [el('span', { className: 'camera-shutter-inner' })]);

  const doneBtn = el('button', {
    type: 'button',
    className: 'camera-done-btn',
    text: 'Done',
    disabled: true,
    onClick: () => void close(true, true),
  });

  const controls = el('div', { className: 'camera-controls' }, [
    el('div', { className: 'camera-controls-left' }, [cancelBtn]),
    shutterBtn,
    el('div', { className: 'camera-controls-right' }, [doneBtn]),
  ]);

  const bottom = el('div', { className: 'camera-bottom' }, [tray, aspectBar, controls]);

  cameraOverlay.replaceChildren(stage, bottom);
  cameraOverlay.classList.remove('hidden');
  document.body.classList.add('camera-open');

  const photoShotsCount = () => session.shots.filter((s) => s.kind === 'photo').length;
  const videoShotsCount = () => session.shots.filter((s) => s.kind === 'video').length;
  const remainingSlots = () => Math.max(0, maxPhotos - existingCount - photoShotsCount());
  const remainingVideoSlots = () => Math.max(0, maxVideos - existingVideoCount - videoShotsCount());

  function addCapturedFiles(fileList, forcedKind = null, durationSec = undefined) {
    const files = Array.from(fileList || []);
    let added = 0;
    for (const file of files) {
      const kind = forcedKind || (isVideoFile(file) ? 'video' : 'photo');
      if (kind === 'video') {
        if (!allowVideo) continue;
        if (remainingVideoSlots() <= 0) {
          showToast(`Maximum ${maxVideos} videos reached.`, 'error');
          break;
        }
      } else if (remainingSlots() <= 0) {
        showToast(`Maximum ${maxPhotos} photos reached.`, 'error');
        break;
      }
      session.shots.push({ file, previewUrl: URL.createObjectURL(file), kind, durationSec });
      added += 1;
    }
    if (added > 0) {
      refreshUi();
      requestAnimationFrame(() => {
        tray.scrollLeft = tray.scrollWidth;
      });
    }
  }

  function removeShot(index) {
    const [removed] = session.shots.splice(index, 1);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    shotPreviewEl.classList.add('hidden');
    shotPreviewEl.replaceChildren();
    refreshUi();
  }

  function openShotPreview(index) {
    const shot = session.shots[index];
    if (!shot) return;
    let mediaEl;
    if (shot.kind === 'video') {
      mediaEl = el('video', {
        src: shot.previewUrl,
        controls: true,
        playsInline: true,
        autoplay: true,
      });
      mediaEl.setAttribute('playsinline', '');
    } else {
      mediaEl = el('img', { src: shot.previewUrl, alt: `Photo ${index + 1}` });
    }
    shotPreviewEl.replaceChildren(
      mediaEl,
      el('div', { className: 'camera-shot-preview-bar' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-danger',
          style: 'flex:1',
          text: shot.kind === 'video' ? 'Delete Video' : 'Delete Photo',
          onClick: () => removeShot(index),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          style: 'flex:1',
          text: 'Keep',
          onClick: () => {
            shotPreviewEl.classList.add('hidden');
            shotPreviewEl.replaceChildren();
          },
        }),
      ]),
    );
    shotPreviewEl.classList.remove('hidden');
  }

  async function setMode(nextMode) {
    if (!allowVideo || session.recording) return;
    const normalized = nextMode === 'video' ? 'video' : 'photo';
    if (session.mode === normalized) return;
    if (normalized === 'video' && !canRecordLiveVideo()) {
      showStatus({
        title: 'Live Video Recording Unavailable',
        message: 'This browser does not support in-app video recording. Use your device camera or choose a video from your library below.',
        showFallbacks: true,
        showRetry: false,
      });
      session.mode = normalized;
      refreshUi();
      return;
    }
    session.mode = normalized;
    refreshUi();
    // Upgrade stream to include microphone audio when switching into video mode.
    if (normalized === 'video' && session.liveActive && !session.streamHasAudio) {
      await startStream();
    }
  }

  function setAspect(nextAspect) {
    const normalized = nextAspect === 'square' ? 'square' : 'portrait';
    session.aspect = normalized;
    state.cameraAspect = normalized;
    saveCameraAspect(normalized);
    refreshUi();
  }

  function refreshUi() {
    const pCount = photoShotsCount();
    const vCount = videoShotsCount();
    const count = session.shots.length;
    const isVideoMode = allowVideo && session.mode === 'video';
    const isSquare = !isVideoMode && session.aspect === 'square';

    if (isVideoMode) {
      const totalV = existingVideoCount + vCount;
      counterEl.textContent = vCount > 0 ? `${vCount} video${vCount === 1 ? '' : 's'} · ${totalV}/${maxVideos}` : `${totalV}/${maxVideos} videos`;
    } else {
      const totalNow = existingCount + pCount;
      counterEl.textContent = pCount > 0 ? `${pCount} taken · ${totalNow}/${maxPhotos}` : `${totalNow}/${maxPhotos} photos`;
    }

    recTimerEl.classList.toggle('hidden', !session.recording);
    stage.classList.toggle('square', isSquare);
    aspectBar.classList.toggle('hidden', !session.liveActive);
    aspectToggle.classList.toggle('hidden', isVideoMode);

    if (allowVideo) {
      photoModeBtn.classList.toggle('active', !isVideoMode);
      photoModeBtn.setAttribute('aria-checked', String(!isVideoMode));
      photoModeBtn.disabled = session.recording;
      videoModeBtn.classList.toggle('active', isVideoMode);
      videoModeBtn.setAttribute('aria-checked', String(isVideoMode));
      videoModeBtn.disabled = session.recording;
    }

    portraitAspectBtn.classList.toggle('active', !isSquare);
    portraitAspectBtn.setAttribute('aria-checked', String(!isSquare));
    squareAspectBtn.classList.toggle('active', isSquare);
    squareAspectBtn.setAttribute('aria-checked', String(isSquare));

    doneBtn.disabled = count === 0 || session.recording;
    doneBtn.textContent = count > 0 ? `Done (${count})` : 'Done';

    shutterBtn.classList.toggle('hidden', !session.liveActive);
    shutterBtn.classList.toggle('video', isVideoMode);
    shutterBtn.classList.toggle('recording', session.recording);
    shutterBtn.setAttribute(
      'aria-label',
      session.recording ? 'Stop recording' : isVideoMode ? 'Record video' : 'Take photo',
    );
    shutterBtn.disabled =
      !session.liveReady ||
      (!session.recording && (isVideoMode ? remainingVideoSlots() <= 0 || !canRecordLiveVideo() : remainingSlots() <= 0));

    torchBtn.classList.toggle('hidden', !session.liveActive || !session.torchSupported);
    torchBtn.classList.toggle('active', session.torchOn);
    flipBtn.classList.toggle('hidden', !session.liveActive || !session.hasMultipleCameras || session.recording);
    if (fallbackCamLabel) {
      fallbackCamLabel.textContent = pCount > 0 ? 'Take Another Photo' : 'Open Device Camera';
    }
    if (fallbackVidLabel) {
      fallbackVidLabel.textContent = vCount > 0 ? 'Record Another Video' : 'Record Video';
    }

    if (count === 0) {
      tray.replaceChildren(
        el('div', {
          className: 'camera-tray-hint',
          text: session.liveActive
            ? isVideoMode
              ? 'Tap the red button to record a video clip'
              : 'Tap the shutter to snap multiple photos in a row'
            : allowVideo
              ? 'Captured photos and videos will appear here'
              : 'Captured photos will appear here',
        }),
      );
      return;
    }

    const tiles = session.shots.map((shot, index) => {
      let thumbMedia;
      if (shot.kind === 'video') {
        thumbMedia = el('video', {
          src: shot.previewUrl,
          muted: true,
          playsInline: true,
          preload: 'metadata',
          onClick: () => openShotPreview(index),
        });
        thumbMedia.setAttribute('muted', '');
        thumbMedia.setAttribute('playsinline', '');
      } else {
        thumbMedia = el('img', {
          src: shot.previewUrl,
          alt: `Shot ${index + 1}`,
          onClick: () => openShotPreview(index),
        });
      }
      const badgeText =
        shot.kind === 'video'
          ? `▶ ${shot.durationSec ? formatDuration(shot.durationSec) : 'VID'}`
          : String(index + 1);
      return el('div', { className: `camera-thumb${shot.kind === 'video' ? ' camera-thumb-video' : ''}` }, [
        thumbMedia,
        el('span', { className: 'camera-thumb-num', text: badgeText }),
        el('button', {
          type: 'button',
          className: 'camera-thumb-del',
          'aria-label': `Remove ${shot.kind} ${index + 1}`,
          text: '×',
          onClick: (event) => {
            event.stopPropagation();
            removeShot(index);
          },
        }),
      ]);
    });
    tray.replaceChildren(...tiles);
  }

  function showStatus({ title, message, showFallbacks = false, showRetry = false }) {
    const actions = [];
    fallbackCamLabel = null;
    fallbackVidLabel = null;
    if (showFallbacks) {
      fallbackCamLabel = el('span', {
        text: photoShotsCount() > 0 ? 'Take Another Photo' : 'Open Device Camera',
      });
      const nativeCamInput = el('input', {
        type: 'file',
        accept: 'image/*',
        capture: 'environment',
        onChange: (event) => {
          addCapturedFiles(event.target.files, 'photo');
          event.target.value = '';
        },
      });
      const nativeLibInput = el('input', {
        type: 'file',
        accept: allowVideo ? 'image/*,video/*' : 'image/*',
        multiple: true,
        onChange: (event) => {
          addCapturedFiles(event.target.files);
          event.target.value = '';
        },
      });
      if (allowVideo) {
        fallbackVidLabel = el('span', {
          text: videoShotsCount() > 0 ? 'Record Another Video' : 'Record Video',
        });
        const nativeVideoInput = el('input', {
          type: 'file',
          accept: 'video/*',
          capture: 'environment',
          onChange: (event) => {
            addCapturedFiles(event.target.files, 'video');
            event.target.value = '';
          },
        });
        actions.push(
          el('label', { className: 'btn btn-primary btn-block file-btn' }, [nativeVideoInput, fallbackVidLabel]),
          el('label', { className: 'btn btn-secondary btn-block file-btn' }, [nativeCamInput, fallbackCamLabel]),
          el('label', { className: 'btn btn-secondary btn-block file-btn' }, [
            nativeLibInput,
            el('span', { text: 'Choose from Library' }),
          ]),
        );
      } else {
        actions.push(
          el('label', { className: 'btn btn-primary btn-block file-btn' }, [nativeCamInput, fallbackCamLabel]),
          el('label', { className: 'btn btn-secondary btn-block file-btn' }, [
            nativeLibInput,
            el('span', { text: 'Choose from Photo Library' }),
          ]),
        );
      }
    }
    if (showRetry) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-ghost btn-block',
          style: 'color:#e2e8f0',
          text: 'Retry Live Camera',
          onClick: () => void startStream(),
        }),
      );
    }
    statusEl.replaceChildren(
      el('h3', { text: title }),
      el('p', { text: message }),
      actions.length > 0 ? el('div', { className: 'camera-status-actions' }, actions) : null,
    );
    statusEl.classList.remove('hidden');
  }

  function stopStream() {
    if (session.recordTimer) {
      clearInterval(session.recordTimer);
      session.recordTimer = null;
    }
    if (session.recorder && session.recorder.state !== 'inactive') {
      try {
        session.recorder.stop();
      } catch {
        // ignore
      }
    }
    session.recording = false;
    session.recorder = null;
    if (session.stream) {
      for (const track of session.stream.getTracks()) track.stop();
      session.stream = null;
    }
    video.srcObject = null;
    session.streamHasAudio = false;
    session.liveReady = false;
    session.torchOn = false;
    session.torchSupported = false;
  }

  async function toggleTorch() {
    const track = session.stream?.getVideoTracks?.()[0];
    if (!track || !session.torchSupported) return;
    const next = !session.torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] });
      session.torchOn = next;
      refreshUi();
    } catch {
      session.torchSupported = false;
      refreshUi();
    }
  }

  async function requestStreamWithFallback(wantAudio) {
    const videoAttempts = [
      {
        facingMode: { ideal: session.facingMode },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      { facingMode: session.facingMode },
      true,
    ];
    const audioAttempts = wantAudio ? [true, false] : [false];
    let lastError = null;
    for (const audio of audioAttempts) {
      for (const videoConstraint of videoAttempts) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio });
          return { stream, hasAudio: audio && stream.getAudioTracks().length > 0 };
        } catch (error) {
          lastError = error;
          if (!audio && error && (error.name === 'NotAllowedError' || error.name === 'SecurityError' || error.name === 'NotFoundError')) {
            throw error;
          }
          if (audio && error && (error.name === 'NotAllowedError' || error.name === 'NotFoundError')) {
            // Microphone denied or absent; fall back to video-only stream.
            break;
          }
        }
      }
    }
    throw lastError || new Error('Could not access camera.');
  }

  async function startStream() {
    const attemptId = ++session.streamAttemptId;
    stopStream();
    session.liveActive = false;
    refreshUi();

    if (!canUseLiveCamera()) {
      showStatus({
        title: 'Live Camera Needs HTTPS',
        message:
          'Browsers only allow the continuous live camera over HTTPS (such as a Cloudflare Tunnel or Tailscale HTTPS) or localhost. You can still use your device camera or pick from your library below.',
        showFallbacks: true,
        showRetry: false,
      });
      return;
    }

    if (session.mode === 'video' && !canRecordLiveVideo()) {
      showStatus({
        title: 'Live Video Recording Unavailable',
        message: 'This browser does not support in-app video recording. Use your device camera or choose a video from your library below.',
        showFallbacks: true,
        showRetry: false,
      });
      return;
    }

    showStatus({
      title: 'Starting camera…',
      message:
        session.mode === 'video'
          ? 'Point at your item and tap the red button to start recording.'
          : 'Point at your item and tap the shutter as many times as you need.',
    });

    try {
      const { stream, hasAudio } = await requestStreamWithFallback(session.mode === 'video');
      if (session.closed || attemptId !== session.streamAttemptId) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      session.stream = stream;
      session.streamHasAudio = hasAudio;
      session.liveActive = true;
      video.srcObject = stream;

      const track = stream.getVideoTracks()[0];
      const caps = typeof track?.getCapabilities === 'function' ? track.getCapabilities() : null;
      session.torchSupported = Boolean(caps && caps.torch);

      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (session.closed || attemptId !== session.streamAttemptId) return;
        session.hasMultipleCameras = devices.filter((d) => d.kind === 'videoinput').length > 1;
      } catch {
        // ignore
      }

      const markReady = () => {
        if (session.closed || attemptId !== session.streamAttemptId || !session.stream) return;
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          session.liveReady = true;
          statusEl.classList.add('hidden');
          video.removeEventListener('loadedmetadata', markReady);
          video.removeEventListener('playing', markReady);
          video.removeEventListener('resize', markReady);
          refreshUi();
        }
      };
      video.addEventListener('loadedmetadata', markReady);
      video.addEventListener('playing', markReady);
      video.addEventListener('resize', markReady);
      await video.play().catch(() => {});
      markReady();
      refreshUi();
    } catch (error) {
      if (session.closed || attemptId !== session.streamAttemptId) return;
      stopStream();
      session.liveActive = false;
      const name = error?.name || '';
      let title = 'Camera Unavailable';
      let message = error?.message || 'Could not open the live camera.';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        title = 'Camera Permission Needed';
        message = 'Allow camera access in your browser settings, or use your device camera below.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        title = 'No Camera Found';
        message = 'No camera was detected on this device. Choose from your library instead.';
      }
      showStatus({ title, message, showFallbacks: true, showRetry: true });
      refreshUi();
    }
  }

  async function startRecording() {
    if (session.closed || !session.liveReady || session.recording || !session.stream) return;
    if (!canRecordLiveVideo()) {
      showToast('Live video recording is not supported in this browser.', 'error');
      return;
    }
    if (remainingVideoSlots() <= 0) {
      showToast(`Maximum ${maxVideos} videos reached.`, 'error');
      return;
    }
    const mimeType = pickVideoRecorderMimeType();
    let recorder;
    try {
      recorder = new MediaRecorder(session.stream, mimeType ? { mimeType } : undefined);
    } catch {
      try {
        recorder = new MediaRecorder(session.stream);
      } catch (error) {
        showToast(`Could not start video recording: ${error?.message || 'unsupported format'}`, 'error');
        return;
      }
    }

    session.recordChunks = [];
    session.recorder = recorder;
    session.recording = true;
    session.recordStartMs = Date.now();
    recTimeText.textContent = '0:00';
    session.recordTimer = setInterval(() => {
      const elapsedSec = (Date.now() - session.recordStartMs) / 1000;
      recTimeText.textContent = formatDuration(elapsedSec);
    }, 250);

    let resolvePending;
    session.pendingRecording = new Promise((resolve) => {
      resolvePending = resolve;
    });

    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) session.recordChunks.push(event.data);
    };
    recorder.onerror = () => {
      showToast('Video recording failed. Try again.', 'error');
    };
    recorder.onstop = () => {
      if (session.recordTimer) {
        clearInterval(session.recordTimer);
        session.recordTimer = null;
      }
      const durationSec = Math.max(1, Math.round((Date.now() - session.recordStartMs) / 1000));
      const chunks = session.recordChunks;
      session.recordChunks = [];
      session.recording = false;
      session.recorder = null;
      if (!session.closed && chunks.length > 0) {
        const rawType = (recorder.mimeType || mimeType || 'video/mp4').split(';')[0].trim().toLowerCase();
        const ext = rawType === 'video/webm' ? 'webm' : rawType === 'video/quicktime' ? 'mov' : 'mp4';
        const blob = new Blob(chunks, { type: rawType || 'video/mp4' });
        if (blob.size > 0) {
          session.videoCounter += 1;
          const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
          const filename = `video-${stamp}-${String(session.videoCounter).padStart(2, '0')}.${ext}`;
          const file = new File([blob], filename, { type: rawType || 'video/mp4', lastModified: Date.now() });
          addCapturedFiles([file], 'video', durationSec);
        }
      }
      refreshUi();
      session.pendingRecording = null;
      resolvePending();
    };

    try {
      navigator.vibrate?.(20);
    } catch {
      // ignore
    }
    recorder.start(500);
    refreshUi();
  }

  function stopRecording() {
    if (!session.recording || !session.recorder) return;
    if (session.recorder.state !== 'inactive') {
      try {
        session.recorder.stop();
      } catch {
        // ignore
      }
    }
  }

  async function captureShot() {
    if (session.closed || !session.liveReady || session.capturing) return;
    if (remainingSlots() <= 0) {
      showToast(`Maximum ${maxPhotos} photos reached.`, 'error');
      return;
    }
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) return;

    session.capturing = true;
    flashEl.classList.add('active');
    requestAnimationFrame(() => {
      setTimeout(() => flashEl.classList.remove('active'), 40);
    });
    try {
      navigator.vibrate?.(15);
    } catch {
      // ignore
    }

    const crop = computeCameraCrop(width, height, session.aspect);
    const canvas = document.createElement('canvas');
    canvas.width = crop.width;
    canvas.height = crop.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.width, crop.height);

    const captureWork = new Promise((resolve) => {
      canvas.toBlob(
        (blob) => {
          resolve(blob);
        },
        'image/jpeg',
        0.92,
      );
    });
    session.pendingCapture = captureWork;

    try {
      const blob = await captureWork;
      if (session.closed) return;
      if (!blob) {
        showToast('Could not capture photo. Try again.', 'error');
        return;
      }
      session.shotCounter += 1;
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
      const filename = `camera-${stamp}-${String(session.shotCounter).padStart(2, '0')}.jpg`;
      const file = new File([blob], filename, { type: 'image/jpeg', lastModified: Date.now() });
      addCapturedFiles([file], 'photo');
    } finally {
      session.pendingCapture = null;
      session.capturing = false;
    }
  }

  const onKeyDown = (event) => {
    if (session.closed) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (!shotPreviewEl.classList.contains('hidden')) {
        shotPreviewEl.classList.add('hidden');
        shotPreviewEl.replaceChildren();
      } else {
        void close(false, false);
      }
    } else if (event.code === 'Space' && shotPreviewEl.classList.contains('hidden') && session.liveReady) {
      event.preventDefault();
      if (session.mode === 'video') {
        if (session.recording) stopRecording();
        else void startRecording();
      } else {
        void captureShot();
      }
    }
  };

  const onVisibilityChange = () => {
    if (session.closed) return;
    if (document.visibilityState === 'hidden') {
      session.wasLiveBeforeHide = session.liveActive;
      stopStream();
    } else if (document.visibilityState === 'visible' && session.wasLiveBeforeHide) {
      session.wasLiveBeforeHide = false;
      void startStream();
    }
  };

  let closing = false;
  async function close(commit, force = false) {
    if (session.closed || closing) return;
    if (session.recording) {
      stopRecording();
      if (session.pendingRecording) await session.pendingRecording;
    }
    if (!commit && !force && session.shots.length > 0) {
      const n = session.shots.length;
      if (!window.confirm(`Discard ${n} item${n === 1 ? '' : 's'} captured?`)) return;
    }
    closing = true;
    doneBtn.disabled = true;
    if (commit && session.pendingCapture) {
      await session.pendingCapture;
    }
    session.closed = true;
    activeCameraClose = null;
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    stopStream();
    cameraOverlay.classList.add('hidden');
    cameraOverlay.replaceChildren();
    document.body.classList.remove('camera-open');

    const files = commit ? session.shots.map((s) => s.file) : [];
    for (const shot of session.shots) URL.revokeObjectURL(shot.previewUrl);
    session.shots.length = 0;

    if (commit && files.length > 0 && typeof onDone === 'function') {
      onDone(files);
    }
  }

  activeCameraClose = (commit, force) => void close(commit, force);
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('visibilitychange', onVisibilityChange);

  refreshUi();
  void startStream();
}

// ---- Rendering ----------------------------------------------------------------------------------

function render() {
  if (!state.authenticated || !state.config) return;
  const r = route();
  if (r.name === 'new') {
    state.draftDirty = false;
    state.draftListingId = null;
    if (r.templateId) {
      state.createTab = 'template';
      if (state.templateSourceId !== r.templateId) {
        const source = state.listings.find((l) => l.id === r.templateId && l.draft);
        if (source) selectTemplateListing(source);
      }
    }
    renderCreateView();
  } else if (r.name === 'detail') {
    renderDetailView(r.id);
  } else {
    state.draftDirty = false;
    state.draftListingId = null;
    renderHomeView();
  }
  state.hasRendered = true;
}

function getHomeListingGroups() {
  const open = [];
  const sold = [];
  const otherClosed = [];
  const closed = [];
  for (const listing of state.listings) {
    if (listing.open) {
      open.push(listing);
    } else {
      closed.push(listing);
      if (listing.status === 'sold') sold.push(listing);
      else otherClosed.push(listing);
    }
  }
  return { open, sold, otherClosed, closed };
}

function populateHomeListRegion(container, searchInput, clearBtn) {
  const { open: openListings, sold: soldListings, otherClosed: otherClosedListings, closed: closedListings } =
    getHomeListingGroups();
  const baseItems =
    state.homeTab === 'open'
      ? openListings
      : state.showDelistedCancelled
        ? closedListings
        : soldListings;
  const trimmedQuery = state.searchQuery.trim();
  const items = trimmedQuery ? baseItems.filter((l) => matchesListingSearch(l, trimmedQuery)) : baseItems;

  const clearSearch = () => {
    state.searchQuery = '';
    if (searchInput) searchInput.value = '';
    if (clearBtn) clearBtn.classList.add('hidden');
    populateHomeListRegion(container, searchInput, clearBtn);
    if (searchInput) searchInput.focus();
  };

  if (trimmedQuery) {
    const scopeLabel =
      state.homeTab === 'open'
        ? 'open listing'
        : state.showDelistedCancelled
          ? 'closed listing'
          : 'sold listing';
    const plural = baseItems.length === 1 ? '' : 's';

    const openMatches =
      state.homeTab === 'open' ? items : openListings.filter((l) => matchesListingSearch(l, trimmedQuery));
    const soldMatches = soldListings.filter((l) => matchesListingSearch(l, trimmedQuery));
    const otherClosedMatches = otherClosedListings.filter((l) => matchesListingSearch(l, trimmedQuery));
    const totalClosedMatches = soldMatches.length + otherClosedMatches.length;

    if (items.length === 0) {
      const actions = [];
      if (state.homeTab === 'open' && totalClosedMatches > 0) {
        const label =
          soldMatches.length > 0
            ? `Show ${totalClosedMatches} match${totalClosedMatches === 1 ? '' : 'es'} in Sold`
            : `Show ${otherClosedMatches.length} delisted/cancelled match${otherClosedMatches.length === 1 ? '' : 'es'}`;
        actions.push(
          el('button', {
            type: 'button',
            className: 'btn btn-primary btn-sm',
            text: label,
            onClick: () => {
              state.homeTab = 'sold';
              if (otherClosedMatches.length > 0) state.showDelistedCancelled = true;
              renderHomeView();
            },
          }),
        );
      } else if (state.homeTab === 'sold') {
        if (!state.showDelistedCancelled && otherClosedMatches.length > 0) {
          actions.push(
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              text: `Include ${otherClosedMatches.length} delisted/cancelled match${otherClosedMatches.length === 1 ? '' : 'es'}`,
              onClick: () => {
                state.showDelistedCancelled = true;
                renderHomeView();
              },
            }),
          );
        }
        if (openMatches.length > 0) {
          actions.push(
            el('button', {
              type: 'button',
              className: actions.length === 0 ? 'btn btn-primary btn-sm' : 'btn btn-secondary btn-sm',
              text: `Show ${openMatches.length} match${openMatches.length === 1 ? '' : 'es'} in Open`,
              onClick: () => {
                state.homeTab = 'open';
                renderHomeView();
              },
            }),
          );
        }
      }
      actions.push(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          text: 'Clear search',
          onClick: clearSearch,
        }),
      );
      container.replaceChildren(
        el('div', { className: 'card empty-state stack' }, [
          el('p', {
            text: `No ${scopeLabel}s match "${trimmedQuery}".`,
          }),
          el('div', { className: 'row', style: 'justify-content:center;flex-wrap:wrap' }, actions),
        ]),
      );
      return;
    }

    let extraAction = null;
    if (state.homeTab === 'open' && totalClosedMatches > 0) {
      extraAction = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs search-meta-action',
        text: `+ ${totalClosedMatches} in Sold`,
        onClick: () => {
          state.homeTab = 'sold';
          if (otherClosedMatches.length > 0) state.showDelistedCancelled = true;
          renderHomeView();
        },
      });
    } else if (state.homeTab === 'sold' && !state.showDelistedCancelled && otherClosedMatches.length > 0) {
      extraAction = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs search-meta-action',
        text: `+ ${otherClosedMatches.length} delisted/cancelled`,
        onClick: () => {
          state.showDelistedCancelled = true;
          renderHomeView();
        },
      });
    } else if (state.homeTab === 'sold' && openMatches.length > 0) {
      extraAction = el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs search-meta-action',
        text: `+ ${openMatches.length} in Open`,
        onClick: () => {
          state.homeTab = 'open';
          renderHomeView();
        },
      });
    }

    const meta = el('div', { className: 'search-meta' }, [
      el('span', {
        className: 'muted',
        text: `Showing ${items.length} of ${baseItems.length} ${scopeLabel}${plural} for "${trimmedQuery}"`,
      }),
      extraAction,
    ]);

    const list = el('div', { className: 'stack-sm' });
    for (const listing of items) list.append(renderListingCard(listing));
    container.replaceChildren(meta, list);
    return;
  }

  if (items.length === 0) {
    if (state.homeTab === 'open') {
      container.replaceChildren(
        el('div', { className: 'card empty-state stack' }, [
          el('p', {
            text: 'No open listings right now. Snap photos or paste an existing listing link to start.',
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            text: '+ New Listing',
            onClick: () => navigate('#/new'),
          }),
        ]),
      );
      return;
    }

    const emptyNodes = [
      el('p', {
        text: state.showDelistedCancelled
          ? 'No sold, delisted, or cancelled listings yet.'
          : 'No sold listings yet.',
      }),
    ];
    if (!state.showDelistedCancelled && otherClosedListings.length > 0) {
      emptyNodes.push(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          text: `Show ${otherClosedListings.length} delisted / cancelled`,
          onClick: () => {
            state.showDelistedCancelled = true;
            renderHomeView();
          },
        }),
      );
    }
    container.replaceChildren(el('div', { className: 'card empty-state stack' }, emptyNodes));
    return;
  }

  const list = el('div', { className: 'stack-sm' });
  for (const listing of items) list.append(renderListingCard(listing));
  container.replaceChildren(list);
}

function renderHomeView() {
  const prevActive = document.activeElement;
  const wasSearchFocused = Boolean(prevActive && prevActive.id === 'listing-search-input');
  const prevSelectionStart = wasSearchFocused ? prevActive.selectionStart : null;
  const prevSelectionEnd = wasSearchFocused ? prevActive.selectionEnd : null;

  const { open: openListings, sold: soldListings, otherClosed: otherClosedListings } = getHomeListingGroups();
  const summary = el('div', { className: 'summary-bar' }, [
    el('span', { className: 'pill pill-accent', text: `${openListings.length} Open` }),
    el('span', { className: 'pill pill-ok', text: `${soldListings.length} Sold` }),
    el('span', {
      id: 'queue-pill',
      className: `pill pill-warn pulsing${state.queueSize === 0 ? ' hidden' : ''}`,
      text: `Browser jobs: ${state.queueSize}`,
    }),
    el('span', { className: 'pill pill-muted', text: `Mode: ${state.config.publishMode}` }),
    state.config.dryRun ? el('span', { className: 'pill pill-warn', text: 'Delist Dry Run' }) : null,
    state.config.gmailEnabled ? el('span', { className: 'pill pill-ok', text: 'Gmail Watch' }) : null,
  ]);

  const tabs = el('div', { className: 'segmented' }, [
    el('button', {
      type: 'button',
      className: `seg-btn${state.homeTab === 'open' ? ' active' : ''}`,
      text: `Open (${openListings.length})`,
      onClick: () => {
        state.homeTab = 'open';
        renderHomeView();
      },
    }),
    el('button', {
      type: 'button',
      className: `seg-btn${state.homeTab === 'sold' ? ' active' : ''}`,
      text: `Sold (${soldListings.length})`,
      onClick: () => {
        state.homeTab = 'sold';
        renderHomeView();
      },
    }),
  ]);

  const nodes = [summary, tabs];
  if (state.homeTab === 'sold') {
    const toggleCheckbox = el('input', {
      type: 'checkbox',
      className: 'site-checkbox',
      checked: state.showDelistedCancelled,
      onChange: () => {
        state.showDelistedCancelled = toggleCheckbox.checked;
        renderHomeView();
      },
    });
    const filterBar = el('div', { className: 'sold-filter-bar' }, [
      el('label', { className: 'check-label sold-filter-label' }, [
        toggleCheckbox,
        el('span', { text: `Include delisted & cancelled (${otherClosedListings.length})` }),
      ]),
    ]);
    nodes.push(filterBar);
  }
  let searchInput = null;

  {
    const listRegion = el('div', { id: 'home-list-region', className: 'stack-sm' });
    const clearBtn = el('button', {
      id: 'listing-search-clear',
      type: 'button',
      className: `search-clear${state.searchQuery ? '' : ' hidden'}`,
      'aria-label': 'Clear search',
      title: 'Clear search',
      text: '×',
      onClick: () => {
        state.searchQuery = '';
        searchInput.value = '';
        clearBtn.classList.add('hidden');
        populateHomeListRegion(listRegion, searchInput, clearBtn);
        searchInput.focus();
      },
    });
    searchInput = el('input', {
      id: 'listing-search-input',
      type: 'search',
      className: 'search-input',
      value: state.searchQuery,
      placeholder: 'Search by keyword (title, brand, storage, site…)',
      autocomplete: 'off',
      spellcheck: 'false',
      'aria-label': 'Search listings by keyword',
      onInput: () => {
        state.searchQuery = searchInput.value;
        clearBtn.classList.toggle('hidden', !state.searchQuery);
        populateHomeListRegion(listRegion, searchInput, clearBtn);
      },
      onKeydown: (event) => {
        if (event.key === 'Escape' && state.searchQuery) {
          event.preventDefault();
          state.searchQuery = '';
          searchInput.value = '';
          clearBtn.classList.add('hidden');
          populateHomeListRegion(listRegion, searchInput, clearBtn);
        }
      },
    });
    const searchBar = el('div', { className: 'search-bar' }, [
      svgIcon('search', 'search-icon'),
      searchInput,
      clearBtn,
    ]);

    populateHomeListRegion(listRegion, searchInput, clearBtn);
    nodes.push(searchBar, listRegion);
  }

  mainContent.replaceChildren(...nodes);

  if (wasSearchFocused && searchInput) {
    searchInput.focus();
    if (typeof prevSelectionStart === 'number' && typeof prevSelectionEnd === 'number') {
      try {
        searchInput.setSelectionRange(prevSelectionStart, prevSelectionEnd);
      } catch {
        // ignore if input type does not support setSelectionRange
      }
    }
  }
}

function isListingDeletable(listing) {
  return listing.status !== 'drafting' && listing.status !== 'publishing' && !isListingUpdating(listing);
}

function renderListingCard(listing) {
  const cover = listing.photos[0];
  const thumb = cover
    ? el('img', {
        src: cover.thumbUrl || cover.url,
        alt: '',
        className: 'listing-thumb',
        width: 72,
        height: 72,
        loading: 'lazy',
        decoding: 'sync',
      })
    : el('div', { className: 'listing-thumb', text: listing.importFrom ? 'Link' : 'No photo' });

  const title = listing.draft?.title || listing.importFrom?.url || listing.note || 'Untitled item';
  const priceText = listing.draft ? formatDraftPrices(listing.draft, listing.trackedPlatforms) : '';
  const storageText = listing.storage?.description
    ? listing.storage.description
    : listing.storage?.photo
      ? 'Storage photo saved'
      : '';

  const badges = el('div', { className: 'row' }, [
    el('span', { className: `pill ${statusPillClass(listing.stage)}`, text: stageLabel(listing.stage) }),
    ...listing.trackedPlatforms.map((platform) => {
      const pState = listing.platforms[platform];
      const status = pState?.status || 'pending';
      let label = `${platformName(platform)}: ${platformStatusLabel(status)}`;
      if (pState?.update) label += ' (updating)';
      if (pState?.delist) label += ' (delist owed)';
      return el('span', { className: `pill ${statusPillClass(status)}`, text: label });
    }),
  ]);

  const deletable = isListingDeletable(listing);
  const deleteBtn = deletable
    ? el(
        'button',
        {
          type: 'button',
          className: 'listing-card-delete',
          'aria-label': `Delete ${title}`,
          title: 'Delete from list',
          onClick: (event) => {
            event.stopPropagation();
            openDeleteListingModal(listing);
          },
        },
        [svgIcon('trash', 'listing-delete-icon')],
      )
    : null;

  return el('div', { className: 'listing-card' }, [
    el(
      'button',
      {
        type: 'button',
        className: 'listing-card-main',
        onClick: () => navigate(`#/listing/${encodeURIComponent(listing.id)}`),
      },
      [
        thumb,
        el('div', { className: 'listing-body' }, [
          el('div', { className: 'listing-title', text: title }),
          el('div', { className: 'listing-meta' }, [
            priceText ? el('span', { className: 'price-text', text: priceText }) : null,
            el('span', {
              className: 'muted',
              text: `${listing.photos.length} photo${listing.photos.length === 1 ? '' : 's'}${
                listing.videos?.length ? ` · ${listing.videos.length} video${listing.videos.length === 1 ? '' : 's'}` : ''
              }`,
            }),
          ]),
          storageText
            ? el('div', { className: 'listing-storage' }, [
                svgIcon('pin', 'listing-storage-icon'),
                el('span', { className: 'listing-storage-text', text: storageText }),
              ])
            : null,
          badges,
        ]),
      ],
    ),
    deleteBtn,
  ]);
}

// ---- Create Listing View ------------------------------------------------------------------------

function clearCreateFiles(list) {
  for (const item of list) URL.revokeObjectURL(item.previewUrl);
  list.length = 0;
}

function addFilesToSelection(fileList, targetArray) {
  const max = maxPhotosLimit();
  for (const file of Array.from(fileList || [])) {
    if (targetArray.length >= max) {
      showToast(`Maximum ${max} photos per upload.`, 'error');
      break;
    }
    targetArray.push({ id: `local-${++nextLocalFileId}`, file, previewUrl: URL.createObjectURL(file) });
  }
}

function addVideosToSelection(fileList, targetArray) {
  const max = maxVideosLimit();
  for (const file of Array.from(fileList || [])) {
    if (targetArray.length >= max) {
      showToast(`Maximum ${max} videos per listing.`, 'error');
      break;
    }
    targetArray.push({ id: `local-vid-${++nextLocalFileId}`, file, previewUrl: URL.createObjectURL(file) });
  }
}

function addCapturedMediaToCreate(files) {
  const photos = [];
  const videos = [];
  for (const file of Array.from(files || [])) {
    if (isVideoFile(file)) videos.push(file);
    else photos.push(file);
  }
  if (photos.length > 0) addFilesToSelection(photos, state.createFiles);
  if (videos.length > 0) addVideosToSelection(videos, state.createVideos);
}

function reorderLocalFiles(targetArray, nextOrder) {
  if (!Array.isArray(nextOrder) || nextOrder.length !== targetArray.length) return;
  const byId = new Map(targetArray.map((item) => [item.id, item]));
  const reordered = [];
  for (const id of nextOrder) {
    const item = byId.get(id);
    if (!item) return;
    reordered.push(item);
  }
  targetArray.splice(0, targetArray.length, ...reordered);
}

function focusPhotoDragHandle(container, key) {
  if (!container || !key) return;
  for (const tile of container.querySelectorAll('.photo-tile')) {
    if (tile.dataset.photoKey === key) {
      const handle = tile.querySelector('.photo-drag-handle');
      if (handle && !handle.disabled) handle.focus();
      return;
    }
  }
}

function syncGridBadges(gridEl, showCoverBadge) {
  const tiles = Array.from(gridEl.querySelectorAll('.photo-tile'));
  tiles.forEach((tile, index) => {
    const badge = tile.querySelector('.photo-badge');
    if (!badge) return;
    if (showCoverBadge && index === 0) {
      badge.className = 'photo-badge cover';
      badge.textContent = '1 Cover';
    } else {
      badge.className = 'photo-badge';
      badge.textContent = String(index + 1);
    }
  });
}

function createPhotoDragHandle({ label, disabled = false }) {
  return el(
    'button',
    {
      type: 'button',
      className: 'photo-drag-handle',
      'aria-label': label,
      title: 'Drag to reorder (or use arrow keys)',
      disabled,
      onClick: (event) => {
        event.preventDefault();
        event.stopPropagation();
      },
    },
    [svgIcon('grip', 'photo-drag-icon')],
  );
}

function renderPhotoReorderBar({ active, showCoverBadge = true, saving = false, onToggle }) {
  let hintText;
  if (saving) {
    hintText = 'Saving photo order…';
  } else if (active) {
    hintText = showCoverBadge ? 'Drag photos to reorder · First photo is the cover' : 'Drag photos to reorder';
  } else {
    hintText = showCoverBadge ? 'First photo is the cover' : 'Tap a photo to preview';
  }

  return el('div', { className: 'photo-reorder-bar' }, [
    el('p', { className: 'photo-reorder-hint', text: hintText }),
    el(
      'button',
      {
        type: 'button',
        className: `btn ${active ? 'btn-primary' : 'btn-secondary'} btn-xs photo-reorder-toggle${active ? ' active' : ''}`,
        'aria-pressed': String(active),
        title: active ? 'Finish reordering photos' : 'Enable drag-and-drop photo reordering',
        disabled: saving,
        onClick: onToggle,
      },
      [
        active ? null : svgIcon('grip', 'photo-reorder-toggle-icon'),
        el('span', { text: active ? 'Done' : 'Reorder' }),
      ],
    ),
  ]);
}

function attachPhotoGridReorder(gridEl, { showCoverBadge = true, onReorder }) {
  let suppressClickUntil = 0;

  gridEl.addEventListener(
    'click',
    (event) => {
      if (Date.now() < suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );

  gridEl.addEventListener('keydown', (event) => {
    const handle = event.target?.closest?.('.photo-drag-handle');
    if (!handle || handle.disabled) return;
    const tile = handle.closest('.photo-tile');
    if (!tile || !gridEl.contains(tile)) return;
    const tiles = Array.from(gridEl.querySelectorAll('.photo-tile'));
    const fromIndex = tiles.indexOf(tile);
    if (fromIndex === -1 || tiles.length < 2) return;

    let toIndex = fromIndex;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') toIndex = Math.max(0, fromIndex - 1);
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') toIndex = Math.min(tiles.length - 1, fromIndex + 1);
    else if (event.key === 'Home') toIndex = 0;
    else if (event.key === 'End') toIndex = tiles.length - 1;
    else return;

    if (toIndex === fromIndex) return;
    event.preventDefault();
    const keys = tiles.map((t) => t.dataset.photoKey);
    const [moved] = keys.splice(fromIndex, 1);
    keys.splice(toIndex, 0, moved);
    onReorder(keys, { source: 'keyboard', focusKey: moved });
  });

  gridEl.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (state.photoDragging) return;
    const tile = event.target?.closest?.('.photo-tile');
    if (!tile || !gridEl.contains(tile)) return;
    const tiles = Array.from(gridEl.querySelectorAll('.photo-tile'));
    if (tiles.length < 2) return;

    const handle = event.target?.closest?.('.photo-drag-handle');
    if (handle) {
      if (handle.disabled) return;
    } else {
      const inWrap = event.target?.closest?.('.photo-tile-img-wrap');
      if (!inWrap || event.target?.closest?.('button')) return;
    }

    const pointerId = event.pointerId;
    const isTouch = event.pointerType === 'touch';
    const captureTarget = handle || tile;
    const startX = event.clientX;
    const startY = event.clientY;
    let lastX = startX;
    let lastY = startY;
    let active = false;
    let finished = false;
    let pressTimer = null;
    let scrollRaf = null;
    let ghost = null;
    let offsetX = 0;
    let offsetY = 0;
    let ghostOriginLeft = 0;
    let ghostOriginTop = 0;
    let originalOrder = [];

    const readOrder = () => Array.from(gridEl.querySelectorAll('.photo-tile')).map((t) => t.dataset.photoKey);

    const restoreOrder = () => {
      const byKey = new Map(Array.from(gridEl.querySelectorAll('.photo-tile')).map((t) => [t.dataset.photoKey, t]));
      for (const key of originalOrder) {
        const node = byKey.get(key);
        if (node) gridEl.append(node);
      }
      syncGridBadges(gridEl, showCoverBadge);
    };

    const flushPendingListings = () => {
      if (!state.photoDragging && state.reorderingListingIds.size === 0 && state.pendingListingsAfterDrag) {
        const pending = state.pendingListingsAfterDrag;
        state.pendingListingsAfterDrag = null;
        applyListings(pending);
      }
    };

    const updateGhostPosition = () => {
      if (!ghost) return;
      const dx = lastX - offsetX - ghostOriginLeft;
      const dy = lastY - offsetY - ghostOriginTop;
      ghost.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.04)`;
    };

    const findTargetTile = () => {
      const gridRect = gridEl.getBoundingClientRect();
      if (
        lastX < gridRect.left - 48 ||
        lastX > gridRect.right + 48 ||
        lastY < gridRect.top - 48 ||
        lastY > gridRect.bottom + 48
      ) {
        return null;
      }
      const relX = lastX - gridRect.left;
      const relY = lastY - gridRect.top;
      const currentTiles = Array.from(gridEl.querySelectorAll('.photo-tile'));
      for (const candidate of currentTiles) {
        const left = candidate.offsetLeft;
        const top = candidate.offsetTop;
        const right = left + candidate.offsetWidth;
        const bottom = top + candidate.offsetHeight;
        if (relX >= left && relX <= right && relY >= top && relY <= bottom) {
          return candidate;
        }
      }
      const clampedX = Math.max(0, Math.min(gridRect.width, relX));
      const clampedY = Math.max(0, Math.min(gridRect.height, relY));
      let best = null;
      let bestDist = Infinity;
      for (const candidate of currentTiles) {
        const cx = candidate.offsetLeft + candidate.offsetWidth / 2;
        const cy = candidate.offsetTop + candidate.offsetHeight / 2;
        const dist = (clampedX - cx) ** 2 + (clampedY - cy) ** 2;
        if (dist < bestDist) {
          bestDist = dist;
          best = candidate;
        }
      }
      return best;
    };

    const swapIfNeeded = () => {
      const targetTile = findTargetTile();
      if (!targetTile || targetTile === tile) return;
      const currentTiles = Array.from(gridEl.querySelectorAll('.photo-tile'));
      const fromIdx = currentTiles.indexOf(tile);
      const toIdx = currentTiles.indexOf(targetTile);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

      const siblings = currentTiles.filter((candidate) => candidate !== tile);
      const firstRects = new Map(siblings.map((candidate) => [candidate, candidate.getBoundingClientRect()]));

      if (fromIdx < toIdx) targetTile.after(tile);
      else targetTile.before(tile);

      syncGridBadges(gridEl, showCoverBadge);

      const movedSiblings = [];
      for (const sibling of siblings) {
        const first = firstRects.get(sibling);
        const last = sibling.getBoundingClientRect();
        const dx = first.left - last.left;
        const dy = first.top - last.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
        sibling.style.transition = 'none';
        sibling.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        movedSiblings.push(sibling);
      }
      if (movedSiblings.length > 0) {
        void gridEl.offsetWidth;
        for (const sibling of movedSiblings) {
          sibling.style.transition = 'transform 160ms ease';
          sibling.style.transform = '';
          const clear = () => {
            sibling.style.transition = '';
          };
          setTimeout(clear, 190);
        }
      }
    };

    const autoScrollStep = () => {
      if (!active || finished) return;
      const threshold = 72;
      const vh = window.innerHeight || document.documentElement.clientHeight;
      let delta = 0;
      if (lastY < threshold) {
        delta = -Math.ceil(((threshold - lastY) / threshold) * 14);
      } else if (lastY > vh - threshold) {
        delta = Math.ceil(((lastY - (vh - threshold)) / threshold) * 14);
      }
      if (delta !== 0) {
        window.scrollBy(0, delta);
        swapIfNeeded();
      }
      scrollRaf = requestAnimationFrame(autoScrollStep);
    };

    const onTouchMove = (touchEvent) => {
      if (active) touchEvent.preventDefault();
    };

    const onDragKeyDown = (keyEvent) => {
      if (keyEvent.key === 'Escape' && active) {
        keyEvent.preventDefault();
        finish(true);
      }
    };

    const cleanupListeners = () => {
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
      if (scrollRaf !== null) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = null;
      }
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('keydown', onDragKeyDown);
      try {
        if (captureTarget.hasPointerCapture?.(pointerId)) {
          captureTarget.releasePointerCapture(pointerId);
        }
      } catch {
        // ignore
      }
    };

    const finish = (cancelled) => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      if (!active) return;
      active = false;
      if (ghost) {
        ghost.remove();
        ghost = null;
      }
      tile.classList.remove('is-dragging-placeholder');
      document.body.classList.remove('photo-reordering');

      if (cancelled) {
        restoreOrder();
        state.photoDragging = false;
        flushPendingListings();
        return;
      }

      suppressClickUntil = Date.now() + 350;
      const nextOrder = readOrder();
      const changed =
        nextOrder.length === originalOrder.length && nextOrder.some((key, index) => key !== originalOrder[index]);
      state.photoDragging = false;
      if (changed) {
        onReorder(nextOrder, { source: 'drag' });
      } else {
        flushPendingListings();
      }
    };

    const activateDrag = () => {
      if (active || finished || !tile.isConnected) return;
      active = true;
      if (pressTimer) {
        clearTimeout(pressTimer);
        pressTimer = null;
      }
      originalOrder = readOrder();
      const rect = tile.getBoundingClientRect();
      offsetX = lastX - rect.left;
      offsetY = lastY - rect.top;
      ghostOriginLeft = rect.left;
      ghostOriginTop = rect.top;

      ghost = tile.cloneNode(true);
      ghost.className = 'photo-tile photo-drag-ghost';
      ghost.setAttribute('aria-hidden', 'true');
      ghost.style.width = `${rect.width}px`;
      ghost.style.height = `${rect.height}px`;
      ghost.style.left = `${rect.left}px`;
      ghost.style.top = `${rect.top}px`;
      ghost.style.transform = 'translate3d(0, 0, 0) scale(1.04)';
      document.body.append(ghost);

      tile.classList.add('is-dragging-placeholder');
      document.body.classList.add('photo-reordering');
      state.photoDragging = true;

      try {
        captureTarget.setPointerCapture?.(pointerId);
      } catch {
        // ignore
      }
      window.addEventListener('touchmove', onTouchMove, { passive: false });
      window.addEventListener('keydown', onDragKeyDown);
      updateGhostPosition();
      scrollRaf = requestAnimationFrame(autoScrollStep);
    };

    const onPointerMove = (moveEvent) => {
      if (moveEvent.pointerId !== pointerId || finished) return;
      lastX = moveEvent.clientX;
      lastY = moveEvent.clientY;
      const dist = Math.hypot(lastX - startX, lastY - startY);

      if (!active) {
        if (handle) {
          if (dist >= 4) activateDrag();
        } else if (isTouch) {
          if (dist > 10) finish(true);
        } else if (dist >= 6) {
          activateDrag();
        }
        return;
      }

      moveEvent.preventDefault();
      updateGhostPosition();
      swapIfNeeded();
    };

    const onPointerUp = (upEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      finish(false);
    };

    const onPointerCancel = (cancelEvent) => {
      if (cancelEvent.pointerId !== pointerId) return;
      finish(true);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);

    if (!handle && isTouch) {
      pressTimer = setTimeout(() => {
        pressTimer = null;
        if (!finished && !active) {
          try {
            navigator.vibrate?.(12);
          } catch {
            // ignore
          }
          activateDrag();
        }
      }, 180);
    }
  });
}

function renderCreateView() {
  const header = el('div', { className: 'row-between' }, [
    el('button', { type: 'button', className: 'btn btn-secondary btn-sm', text: '← Back', onClick: () => navigate('#/') }),
    el('strong', { text: 'New Listing' }),
    el('span', { style: 'width:64px' }),
  ]);

  const switchCreateTab = (tab) => {
    state.createTab = tab;
    state.photoReorderEnabled = false;
    if (tab !== 'template' && location.hash.startsWith('#/new?')) {
      history.replaceState(null, '', '#/new');
    }
    renderCreateView();
  };

  const switcher = el('div', { className: 'segmented' }, [
    el('button', {
      type: 'button',
      className: `seg-btn${state.createTab === 'photos' ? ' active' : ''}`,
      text: 'From Photos',
      onClick: () => switchCreateTab('photos'),
    }),
    el('button', {
      type: 'button',
      className: `seg-btn${state.createTab === 'link' ? ' active' : ''}`,
      text: 'From Link',
      onClick: () => switchCreateTab('link'),
    }),
    el('button', {
      type: 'button',
      className: `seg-btn${state.createTab === 'template' ? ' active' : ''}`,
      text: 'From Template',
      onClick: () => switchCreateTab('template'),
    }),
  ]);

  const formCard =
    state.createTab === 'photos'
      ? renderCreatePhotosForm()
      : state.createTab === 'link'
        ? renderCreateLinkForm()
        : renderCreateTemplateForm();
  mainContent.replaceChildren(header, switcher, formCard);
}

function ensureCreatePhotoPlatforms() {
  if (!state.createPhotoPlatforms) {
    state.createPhotoPlatforms = new Set(state.config?.platforms || orderedAllPlatforms());
  }
  return state.createPhotoPlatforms;
}

function renderCreatePhotosForm() {
  const allSites = orderedAllPlatforms();
  const selectedSites = ensureCreatePhotoPlatforms();

  const fileInput = el('input', {
    type: 'file',
    accept: 'image/*',
    multiple: true,
    onChange: (event) => {
      addFilesToSelection(event.target.files, state.createFiles);
      event.target.value = '';
      renderCreateView();
    },
  });

  const takePhotosBtn = el(
    'button',
    {
      type: 'button',
      className: 'picker-tile primary',
      onClick: () =>
        openMultiShotCamera({
          existingCount: state.createFiles.length,
          existingVideoCount: state.createVideos.length,
          maxPhotos: maxPhotosLimit(),
          maxVideos: maxVideosLimit(),
          allowVideo: true,
          initialMode: 'photo',
          onDone: (files) => {
            addCapturedMediaToCreate(files);
            renderCreateView();
          },
        }),
    },
    [
      svgIcon('camera', 'picker-icon'),
      el('strong', { text: state.createFiles.length ? 'Take More Photos' : 'Take Photos' }),
      el('span', { className: 'muted', text: 'Snap multiple in a row · video ok' }),
    ],
  );

  const libraryPicker = el('label', { className: 'picker-tile' }, [
    fileInput,
    svgIcon('library', 'picker-icon'),
    el('strong', { text: state.createFiles.length ? 'Add from Library' : 'Photo Library' }),
    el('span', { className: 'muted', text: 'Pick multiple · HEIC ok' }),
  ]);

  const videoFileInput = el('input', {
    type: 'file',
    accept: 'video/*',
    multiple: true,
    className: 'hidden',
    onChange: (event) => {
      addVideosToSelection(event.target.files, state.createVideos);
      event.target.value = '';
      renderCreateView();
    },
  });

  const videoRetentionDays = state.config?.pruneLiveVideosDays ?? 3;
  const videoPreviews = el('div', { className: 'video-grid' });
  state.createVideos.forEach((item, index) => {
    const vidEl = el('video', {
      src: item.previewUrl,
      controls: true,
      playsInline: true,
      preload: 'metadata',
    });
    vidEl.setAttribute('playsinline', '');
    videoPreviews.append(
      el('div', { className: 'video-tile' }, [
        el('div', { className: 'video-tile-media' }, [vidEl]),
        el('div', { className: 'video-tile-footer' }, [
          el('span', { className: 'video-tile-name', text: item.file.name, title: item.file.name }),
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-xs',
            text: 'Remove',
            onClick: () => {
              const [removed] = state.createVideos.splice(index, 1);
              URL.revokeObjectURL(removed.previewUrl);
              renderCreateView();
            },
          }),
        ]),
      ]),
    );
  });

  const videoBlock = el('div', { className: 'video-section stack-sm' }, [
    el('span', {
      className: 'muted',
      text:
        state.createVideos.length > 0
          ? `Videos (${state.createVideos.length} of ${maxVideosLimit()})`
          : 'Optional: add videos',
    }),
    el('div', { className: 'video-actions-grid' }, [
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          disabled: state.createVideos.length >= maxVideosLimit(),
          onClick: () =>
            openMultiShotCamera({
              existingCount: state.createFiles.length,
              existingVideoCount: state.createVideos.length,
              maxPhotos: maxPhotosLimit(),
              maxVideos: maxVideosLimit(),
              allowVideo: true,
              initialMode: 'video',
              onDone: (files) => {
                addCapturedMediaToCreate(files);
                renderCreateView();
              },
            }),
        },
        [svgIcon('video', 'btn-inline-icon'), el('span', { text: 'Record Video' })],
      ),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: '+ Video Library',
        disabled: state.createVideos.length >= maxVideosLimit(),
        onClick: () => videoFileInput.click(),
      }),
    ]),
    videoFileInput,
    videoRetentionDays > 0
      ? el('span', {
          className: 'muted',
          style: 'font-size:12px',
          text: `Videos are automatically removed from this computer ${videoRetentionDays} day${videoRetentionDays === 1 ? '' : 's'} after going live.`,
        })
      : null,
    state.createVideos.length > 0 ? videoPreviews : null,
  ]);

  const pickerBlock = el('div', { className: 'stack-sm' }, [
    el('div', { className: 'photo-picker-grid' }, [takePhotosBtn, libraryPicker]),
    state.createFiles.length > 0
      ? el('span', {
          className: 'muted',
          text: `${state.createFiles.length} of ${maxPhotosLimit()} photo${state.createFiles.length === 1 ? '' : 's'} selected`,
        })
      : null,
  ]);

  const showReorderControls = state.createFiles.length > 1;
  if (!showReorderControls && state.photoReorderEnabled) state.photoReorderEnabled = false;
  const canReorder = showReorderControls && state.photoReorderEnabled;
  const previews = el('div', { className: 'photo-grid' });
  state.createFiles.forEach((item, index) => {
    previews.append(
      el('div', { className: canReorder ? 'photo-tile photo-tile-draggable' : 'photo-tile', dataset: { photoKey: item.id } }, [
        el('div', { className: 'photo-tile-img-wrap' }, [
          el('img', {
            src: item.previewUrl,
            alt: item.file.name,
            decoding: 'sync',
            draggable: false,
            onClick: () =>
              openLightbox(
                state.createFiles.map((f, i) => ({
                  url: f.previewUrl,
                  caption: `${i + 1}. ${f.file.name}`,
                  alt: f.file.name,
                  ...(isCroppablePhotoName(f.file.name)
                    ? { onCrop: (idx) => cropLocalPhoto(f, renderCreateView, `${i + 1}. ${f.file.name}`, idx) }
                    : {}),
                })),
                Math.max(0, state.createFiles.indexOf(item)),
              ),
          }),
          el('span', { className: `photo-badge${index === 0 ? ' cover' : ''}`, text: index === 0 ? '1 Cover' : String(index + 1) }),
          canReorder ? createPhotoDragHandle({ label: `Reorder photo ${index + 1}` }) : null,
          !canReorder && isCroppablePhotoName(item.file.name)
            ? createPhotoCropButton({
                label: `Crop photo ${index + 1}`,
                onClick: () => cropLocalPhoto(item, renderCreateView, `${index + 1}. ${item.file.name}`),
              })
            : null,
        ]),
        el('div', { className: 'photo-tile-actions' }, [
          index > 0
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-xs',
                text: 'Cover',
                onClick: () => {
                  const [picked] = state.createFiles.splice(index, 1);
                  state.createFiles.unshift(picked);
                  renderCreateView();
                },
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-xs',
            text: 'Remove',
            onClick: () => {
              const [removed] = state.createFiles.splice(index, 1);
              URL.revokeObjectURL(removed.previewUrl);
              renderCreateView();
            },
          }),
        ]),
      ]),
    );
  });
  if (canReorder) {
    attachPhotoGridReorder(previews, {
      showCoverBadge: true,
      onReorder: (keys, opts) => {
        reorderLocalFiles(state.createFiles, keys);
        renderCreateView();
        if (opts?.focusKey) focusPhotoDragHandle(mainContent, opts.focusKey);
      },
    });
  }

  const noteInput = el('textarea', {
    id: 'create-note',
    placeholder: 'Optional note: e.g. $45, Patagonia Medium, slight scuff on back, heavy',
    onInput: () => {
      state.createPhotoNote = noteInput.value;
    },
  });
  noteInput.value = state.createPhotoNote;

  const photoQuantityInput = el('input', {
    id: 'create-photo-quantity',
    type: 'number',
    min: '1',
    max: '9999',
    step: '1',
    inputmode: 'numeric',
    placeholder: '1',
    value: state.createPhotoQuantity,
    onInput: () => {
      state.createPhotoQuantity = photoQuantityInput.value;
    },
  });
  const showPhotoQuantity = selectedSites.has('ebay');
  const photoQuantityField = showPhotoQuantity
    ? el('label', { className: 'field' }, [
        el('span', { text: 'Quantity (eBay only)' }),
        photoQuantityInput,
      ])
    : null;

  const shippingInputs = renderShippingInputs({
    weightLbs: state.createPhotoWeightLbs,
    weightOz: state.createPhotoWeightOz,
    dimL: state.createPhotoDimL,
    dimW: state.createPhotoDimW,
    dimH: state.createPhotoDimH,
    onInput: (inputs) => {
      state.createPhotoWeightLbs = inputs.weightLbs.value;
      state.createPhotoWeightOz = inputs.weightOz.value;
      state.createPhotoDimL = inputs.dimL.value;
      state.createPhotoDimW = inputs.dimW.value;
      state.createPhotoDimH = inputs.dimH.value;
    },
  });

  const chosenList = allSites.filter((id) => selectedSites.has(id));
  const submitLabel = () => {
    const photosPart = `${state.createFiles.length} photo${state.createFiles.length === 1 ? '' : 's'}`;
    const videosPart =
      state.createVideos.length > 0
        ? ` · ${state.createVideos.length} video${state.createVideos.length === 1 ? '' : 's'}`
        : '';
    if (chosenList.length === 0) return 'Select at least one site';
    const sitesPart = chosenList.length === 1 ? platformName(chosenList[0]) : `${chosenList.length} sites`;
    return `Create Draft (${photosPart}${videosPart} · ${sitesPart})`;
  };

  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-block',
    text: submitLabel(),
    disabled: state.createFiles.length === 0 || chosenList.length === 0,
  });

  const checklist = renderSiteChecklist({
    platforms: allSites,
    selected: selectedSites,
    onChange: () => renderCreateView(),
    metaForPlatform: (id) => {
      const spec = platformSpec(id);
      return spec ? `Up to ${spec.maxPhotos} photos` : null;
    },
  });

  const form = el(
    'form',
    {
      className: 'card stack',
      onSubmit: async (event) => {
        event.preventDefault();
        if (state.createFiles.length === 0) return showToast('Pick at least one photo.', 'error');
        const platformsToUse = allSites.filter((id) => selectedSites.has(id));
        if (platformsToUse.length === 0) return showToast('Select at least one site to list on.', 'error');
        const shipping = readShippingInputs(shippingInputs.inputs);
        if (shipping.error) return showToast(shipping.error, 'error');
        const quantityResult = platformsToUse.includes('ebay') ? readQuantityInput(photoQuantityInput) : { quantity: null };
        if (quantityResult.error) return showToast(quantityResult.error, 'error');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Uploading…';
        try {
          const fd = new FormData();
          fd.append('note', noteInput.value.trim());
          fd.append('platforms', platformsToUse.join(','));
          if (quantityResult.quantity && quantityResult.quantity > 1) {
            fd.append('quantity', String(quantityResult.quantity));
          }
          if (shipping.weight) {
            fd.append('weightLbs', String(shipping.weight.lbs));
            fd.append('weightOz', String(shipping.weight.oz));
          }
          if (shipping.dimensions) {
            fd.append('dimLength', String(shipping.dimensions.length));
            fd.append('dimWidth', String(shipping.dimensions.width));
            fd.append('dimHeight', String(shipping.dimensions.height));
          }
          for (const item of state.createFiles) fd.append('photos', item.file, item.file.name);
          for (const item of state.createVideos) fd.append('videos', item.file, item.file.name);
          const res = await api('/api/listings', { method: 'POST', body: fd });
          clearCreateFiles(state.createFiles);
          clearCreateFiles(state.createVideos);
          state.photoReorderEnabled = false;
          state.createPhotoNote = '';
          state.createPhotoQuantity = '';
          state.createPhotoWeightLbs = '';
          state.createPhotoWeightOz = '';
          state.createPhotoDimL = '';
          state.createPhotoDimW = '';
          state.createPhotoDimH = '';
          state.createPhotoPlatforms = null;
          showToast('Photos uploaded. Drafting started!', 'ok');
          navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
        } catch (error) {
          showToast(error.message, 'error');
          submitBtn.disabled = false;
          submitBtn.textContent = submitLabel();
        }
      },
    },
    [
      pickerBlock,
      state.createFiles.length > 0
        ? el('div', { className: 'stack-sm' }, [
            showReorderControls
              ? renderPhotoReorderBar({
                  active: canReorder,
                  showCoverBadge: true,
                  onToggle: () => {
                    state.photoReorderEnabled = !state.photoReorderEnabled;
                    renderCreateView();
                  },
                })
              : null,
            previews,
          ])
        : null,
      videoBlock,
      el('div', { className: 'stack-sm' }, [
        el('span', { className: 'muted', text: 'Sites to list on (you can change these before publishing)' }),
        checklist,
      ]),
      el('label', { className: 'field' }, [el('span', { text: 'Optional note' }), noteInput]),
      photoQuantityField,
      shippingInputs.node,
      submitBtn,
    ],
  );

  return form;
}

function ensureCreateLinkTargets(detectedSource) {
  if (!state.createLinkTargets) {
    const defaults = (state.config?.platforms || orderedAllPlatforms()).filter((id) => id !== detectedSource);
    state.createLinkTargets = new Set(defaults);
  } else if (detectedSource) {
    state.createLinkTargets.delete(detectedSource);
  }
  return state.createLinkTargets;
}

function renderCreateLinkForm() {
  const allSites = orderedAllPlatforms();
  let detectedSource = detectSourcePlatformFromText(state.createLinkText);
  const selectedTargets = ensureCreateLinkTargets(detectedSource);

  const checklistSlot = el('div', { className: 'stack-sm' });
  const linkQuantityInput = el('input', {
    id: 'create-link-quantity',
    type: 'number',
    min: '1',
    max: '9999',
    step: '1',
    inputmode: 'numeric',
    placeholder: '1',
    value: state.createLinkQuantity,
    onInput: () => {
      state.createLinkQuantity = linkQuantityInput.value;
    },
  });
  const linkQuantityField = el('label', { className: 'field' }, [
    el('span', { text: 'Quantity (eBay only)' }),
    linkQuantityInput,
  ]);
  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-block',
  });

  const refreshLinkTargetsUi = () => {
    const disabledIds = detectedSource ? new Set([detectedSource]) : new Set();
    if (detectedSource) selectedTargets.delete(detectedSource);
    const chosen = allSites.filter((id) => !disabledIds.has(id) && selectedTargets.has(id));
    const checklist = renderSiteChecklist({
      platforms: allSites,
      selected: selectedTargets,
      disabledIds,
      disabledLabel: 'Source site',
      onChange: () => {
        state.createLinkTargetsTouched = true;
        refreshLinkTargetsUi();
      },
      metaForPlatform: (id, isDisabled) => {
        if (isDisabled) return 'Imported from here';
        const spec = platformSpec(id);
        return spec ? `Up to ${spec.maxPhotos} photos` : null;
      },
    });
    checklistSlot.replaceChildren(
      el('span', {
        className: 'muted',
        text: detectedSource
          ? `Sites to copy this ${platformName(detectedSource)} listing to`
          : 'Sites to cross-list to',
      }),
      checklist,
    );
    const sitesText =
      chosen.length === 0
        ? 'Select at least one site'
        : chosen.length === 1
          ? platformName(chosen[0])
          : `${chosen.length} sites`;
    submitBtn.disabled = chosen.length === 0;
    submitBtn.textContent =
      chosen.length === 0
        ? 'Select at least one target site'
        : state.createLinkReview
          ? `Import & Review (${sitesText})`
          : `Import & Cross-list to ${sitesText}`;
    linkQuantityField.classList.toggle('hidden', !chosen.includes('ebay'));
  };

  const linkInput = el('textarea', {
    id: 'import-text',
    required: true,
    placeholder: 'Paste an eBay, Mercari, or Etsy listing URL (you can also add edits like "price 40, shipping heavy")',
    onInput: () => {
      state.createLinkText = linkInput.value;
      const nextSource = detectSourcePlatformFromText(state.createLinkText);
      if (nextSource !== detectedSource) {
        detectedSource = nextSource;
        if (!state.createLinkTargetsTouched) {
          selectedTargets.clear();
          for (const id of state.config?.platforms || allSites) {
            if (id !== detectedSource) selectedTargets.add(id);
          }
        }
        refreshLinkTargetsUi();
      }
    },
  });
  linkInput.value = state.createLinkText;

  const effectiveMode = state.createLinkMode === 'default' ? state.config.publishMode : state.createLinkMode;
  const modeChips = el('div', { className: 'chip-row' }, [
    ...['draft', 'live'].map((mode) => {
      const isDefault = state.config.publishMode === mode;
      return el('button', {
        type: 'button',
        className: `chip${effectiveMode === mode ? ' selected' : ''}`,
        text: `${mode === 'live' ? 'Publish Live' : 'Save as Draft'}${isDefault ? ' (Default)' : ''}`,
        onClick: () => {
          state.createLinkMode = mode;
          renderCreateView();
        },
      });
    }),
  ]);

  const reviewCheck = el('label', { className: 'inline-check' }, [
    el('input', {
      type: 'checkbox',
      className: 'site-checkbox',
      checked: state.createLinkReview,
      onChange: (event) => {
        state.createLinkReview = event.target.checked;
        refreshLinkTargetsUi();
      },
    }),
    el('span', { className: 'inline-check-text' }, [
      el('strong', { text: 'Review details before listing' }),
      el('span', { className: 'muted', text: 'Import the title, price, and photos first without publishing right away.' }),
    ]),
  ]);

  const extraFileInput = el('input', {
    type: 'file',
    accept: 'image/*',
    multiple: true,
    onChange: (event) => {
      addFilesToSelection(event.target.files, state.createLinkFiles);
      event.target.value = '';
      renderCreateView();
    },
  });

  const showReorderExtra = state.createLinkFiles.length > 1;
  if (!showReorderExtra && state.photoReorderEnabled) state.photoReorderEnabled = false;
  const canReorderExtra = showReorderExtra && state.photoReorderEnabled;
  const extraPreviews = el('div', { className: 'photo-grid' });
  state.createLinkFiles.forEach((item, index) => {
    extraPreviews.append(
      el('div', { className: canReorderExtra ? 'photo-tile photo-tile-draggable' : 'photo-tile', dataset: { photoKey: item.id } }, [
        el('div', { className: 'photo-tile-img-wrap' }, [
          el('img', {
            src: item.previewUrl,
            alt: item.file.name,
            decoding: 'sync',
            draggable: false,
            onClick: () =>
              openLightbox(
                state.createLinkFiles.map((f, i) => ({
                  url: f.previewUrl,
                  caption: `Extra photo ${i + 1}`,
                  alt: f.file.name,
                  ...(isCroppablePhotoName(f.file.name)
                    ? { onCrop: (idx) => cropLocalPhoto(f, renderCreateView, `Extra photo ${i + 1}`, idx) }
                    : {}),
                })),
                Math.max(0, state.createLinkFiles.indexOf(item)),
              ),
          }),
          el('span', { className: 'photo-badge', text: String(index + 1) }),
          canReorderExtra ? createPhotoDragHandle({ label: `Reorder extra photo ${index + 1}` }) : null,
          !canReorderExtra && isCroppablePhotoName(item.file.name)
            ? createPhotoCropButton({
                label: `Crop extra photo ${index + 1}`,
                onClick: () => cropLocalPhoto(item, renderCreateView, `Extra photo ${index + 1}`),
              })
            : null,
        ]),
        el('div', { className: 'photo-tile-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-xs',
            text: 'Remove',
            onClick: () => {
              const [removed] = state.createLinkFiles.splice(index, 1);
              URL.revokeObjectURL(removed.previewUrl);
              renderCreateView();
            },
          }),
        ]),
      ]),
    );
  });
  if (canReorderExtra) {
    attachPhotoGridReorder(extraPreviews, {
      showCoverBadge: false,
      onReorder: (keys, opts) => {
        reorderLocalFiles(state.createLinkFiles, keys);
        renderCreateView();
        if (opts?.focusKey) focusPhotoDragHandle(mainContent, opts.focusKey);
      },
    });
  }

  const extraPhotosBlock = el('div', { className: 'stack-sm' }, [
    el('span', {
      className: 'muted',
      text: state.createLinkFiles.length
        ? `Extra photos (${state.createLinkFiles.length} attached)`
        : 'Optional: attach extra photos',
    }),
    el('div', { className: 'photo-picker-row' }, [
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-secondary',
          onClick: () =>
            openMultiShotCamera({
              existingCount: state.createLinkFiles.length,
              maxPhotos: maxPhotosLimit(),
              onDone: (files) => {
                addFilesToSelection(files, state.createLinkFiles);
                renderCreateView();
              },
            }),
        },
        [svgIcon('camera', 'picker-icon'), el('span', { text: 'Take Photos' })],
      ),
      el('label', { className: 'btn btn-secondary file-btn' }, [
        extraFileInput,
        svgIcon('library', 'picker-icon'),
        el('span', { text: 'Photo Library' }),
      ]),
    ]),
    showReorderExtra
      ? renderPhotoReorderBar({
          active: canReorderExtra,
          showCoverBadge: false,
          onToggle: () => {
            state.photoReorderEnabled = !state.photoReorderEnabled;
            renderCreateView();
          },
        })
      : null,
    state.createLinkFiles.length > 0 ? extraPreviews : null,
  ]);
  for (const icon of extraPhotosBlock.querySelectorAll('.picker-icon')) {
    icon.style.width = '18px';
    icon.style.height = '18px';
  }

  const linkShippingInputs = renderShippingInputs({
    weightLbs: state.createLinkWeightLbs,
    weightOz: state.createLinkWeightOz,
    dimL: state.createLinkDimL,
    dimW: state.createLinkDimW,
    dimH: state.createLinkDimH,
    onInput: (inputs) => {
      state.createLinkWeightLbs = inputs.weightLbs.value;
      state.createLinkWeightOz = inputs.weightOz.value;
      state.createLinkDimL = inputs.dimL.value;
      state.createLinkDimW = inputs.dimW.value;
      state.createLinkDimH = inputs.dimH.value;
    },
  });

  refreshLinkTargetsUi();

  return el(
    'form',
    {
      className: 'card stack',
      onSubmit: async (event) => {
        event.preventDefault();
        const raw = linkInput.value.trim();
        if (!raw) return showToast('Paste a listing URL first.', 'error');
        const disabledIds = detectedSource ? new Set([detectedSource]) : new Set();
        const targets = allSites.filter((id) => !disabledIds.has(id) && selectedTargets.has(id));
        if (targets.length === 0) return showToast('Select at least one target site.', 'error');
        const shipping = readShippingInputs(linkShippingInputs.inputs);
        if (shipping.error) return showToast(shipping.error, 'error');
        const quantityResult = targets.includes('ebay') ? readQuantityInput(linkQuantityInput) : { quantity: null };
        if (quantityResult.error) return showToast(quantityResult.error, 'error');

        submitBtn.disabled = true;
        submitBtn.textContent = 'Starting import…';
        try {
          let res;
          if (state.createLinkFiles.length > 0) {
            const fd = new FormData();
            fd.append('text', raw);
            fd.append('targets', targets.join(','));
            fd.append('mode', effectiveMode);
            fd.append('review', String(state.createLinkReview));
            if (quantityResult.quantity && quantityResult.quantity > 1) {
              fd.append('quantity', String(quantityResult.quantity));
            }
            if (shipping.weight) {
              fd.append('weightLbs', String(shipping.weight.lbs));
              fd.append('weightOz', String(shipping.weight.oz));
            }
            if (shipping.dimensions) {
              fd.append('dimLength', String(shipping.dimensions.length));
              fd.append('dimWidth', String(shipping.dimensions.width));
              fd.append('dimHeight', String(shipping.dimensions.height));
            }
            for (const item of state.createLinkFiles) fd.append('photos', item.file, item.file.name);
            res = await api('/api/listings/import', { method: 'POST', body: fd });
          } else {
            res = await api('/api/listings/import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                text: raw,
                targets,
                mode: effectiveMode,
                review: state.createLinkReview,
                ...(quantityResult.quantity && quantityResult.quantity > 1 ? { quantity: quantityResult.quantity } : {}),
                ...(shipping.weight ? { weight: shipping.weight } : {}),
                ...(shipping.dimensions ? { dimensions: shipping.dimensions } : {}),
              }),
            });
          }
          clearCreateFiles(state.createLinkFiles);
          state.photoReorderEnabled = false;
          state.createLinkText = '';
          state.createLinkQuantity = '';
          state.createLinkWeightLbs = '';
          state.createLinkWeightOz = '';
          state.createLinkDimL = '';
          state.createLinkDimW = '';
          state.createLinkDimH = '';
          state.createLinkTargets = null;
          state.createLinkTargetsTouched = false;
          state.createLinkMode = 'default';
          state.createLinkReview = false;
          showToast(res.duplicate ? 'Already tracking this item — opened existing listing.' : 'Import queued!', 'ok');
          navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
        } catch (error) {
          showToast(error.message, 'error');
          refreshLinkTargetsUi();
        }
      },
    },
    [
      el('label', { className: 'field' }, [el('span', { text: 'Listing link & optional edits' }), linkInput]),
      checklistSlot,
      el('div', { className: 'stack-sm' }, [
        el('span', { className: 'muted', text: 'How to list on target sites' }),
        modeChips,
        reviewCheck,
      ]),
      linkQuantityField,
      linkShippingInputs.node,
      extraPhotosBlock,
      submitBtn,
    ],
  );
}

function selectTemplateListing(listing) {
  if (!listing || !listing.draft) return;
  clearCreateFiles(state.templateNewFiles);
  clearCreateFiles(state.templateNewVideos);
  const draft = listing.draft;
  const descText = (draft.description || '').trim();
  const flawsText = (draft.flaws || '').trim();
  const mergedDesc =
    descText && flawsText && !descText.toLowerCase().includes(flawsText.toLowerCase())
      ? `${descText}\n\n${flawsText}`
      : descText || flawsText;
  const platformPrices = {};
  if (draft.platformPrices) {
    for (const [site, val] of Object.entries(draft.platformPrices)) {
      if (val !== undefined && val !== null) platformPrices[site] = String(val);
    }
  }
  const preferredPlatforms =
    listing.trackedPlatforms && listing.trackedPlatforms.length > 0
      ? listing.trackedPlatforms
      : state.config?.platforms || orderedAllPlatforms();

  state.templateSourceId = listing.id;
  state.templateKeepPhotos = (listing.photos || []).map((p) => p.filename);
  state.templatePlatforms = new Set(preferredPlatforms);
  state.templateForm = {
    title: draft.title || '',
    price: draft.price !== undefined && draft.price !== null ? String(draft.price) : '',
    platformPrices,
    quantity: draft.quantity ? String(draft.quantity) : '1',
    condition: draft.condition || 'Good',
    shippingTier: draft.shippingTier || 'medium',
    weightLbs: draft.weight ? String(draft.weight.lbs) : '',
    weightOz: draft.weight ? String(draft.weight.oz) : '',
    dimL: draft.dimensions ? String(draft.dimensions.length) : '',
    dimW: draft.dimensions ? String(draft.dimensions.width) : '',
    dimH: draft.dimensions ? String(draft.dimensions.height) : '',
    brand: draft.brand || '',
    categoryHint: draft.categoryHint || '',
    description: mergedDesc,
  };
}

function clearTemplateState() {
  clearCreateFiles(state.templateNewFiles);
  clearCreateFiles(state.templateNewVideos);
  state.templateSourceId = null;
  state.templateKeepPhotos = [];
  state.templatePlatforms = null;
  state.templateForm = null;
}

function startFromTemplate(listing) {
  if (!listing || !listing.draft) return;
  selectTemplateListing(listing);
  state.createTab = 'template';
  state.photoReorderEnabled = false;
  navigate(`#/new?template=${encodeURIComponent(listing.id)}`);
}

function addCapturedMediaToTemplate(files) {
  const photos = [];
  const videos = [];
  for (const file of Array.from(files || [])) {
    if (isVideoFile(file)) videos.push(file);
    else photos.push(file);
  }
  if (photos.length > 0) addFilesToSelection(photos, state.templateNewFiles);
  if (videos.length > 0) addVideosToSelection(videos, state.templateNewVideos);
}

function renderTemplatePickerCard() {
  const eligible = state.listings.filter((l) => Boolean(l.draft));
  const openCount = eligible.filter((l) => l.open).length;
  const soldCount = eligible.filter((l) => l.status === 'sold').length;

  const listRegion = el('div', { className: 'template-picker-list' });
  const searchInput = el('input', {
    type: 'search',
    className: 'search-input',
    placeholder: 'Search open or sold listings…',
    value: state.templateSearchQuery,
    'aria-label': 'Search template listings',
    onInput: () => {
      state.templateSearchQuery = searchInput.value;
      populateList();
    },
  });

  const makeFilterPill = (key, label) =>
    el('button', {
      type: 'button',
      className: `btn btn-xs ${state.templateFilter === key ? 'btn-primary' : 'btn-secondary'}`,
      text: label,
      onClick: () => {
        state.templateFilter = key;
        renderCreateView();
      },
    });

  const filterRow = el('div', { className: 'template-filter-row' }, [
    makeFilterPill('all', `All (${eligible.length})`),
    makeFilterPill('open', `Open (${openCount})`),
    makeFilterPill('sold', `Sold (${soldCount})`),
  ]);

  const populateList = () => {
    const base =
      state.templateFilter === 'open'
        ? eligible.filter((l) => l.open)
        : state.templateFilter === 'sold'
          ? eligible.filter((l) => l.status === 'sold')
          : eligible;
    const query = state.templateSearchQuery.trim();
    const matches = query ? base.filter((l) => matchesListingSearch(l, query)) : base;

    if (eligible.length === 0) {
      listRegion.replaceChildren(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'muted', text: 'No listings with a draft yet. Create a listing from photos or a link first.' }),
        ]),
      );
      return;
    }

    if (matches.length === 0) {
      listRegion.replaceChildren(
        el('div', { className: 'empty-state' }, [
          el('p', { className: 'muted', text: 'No matching listings found.' }),
        ]),
      );
      return;
    }

    const cards = matches.map((listing) => {
      const thumb = listing.photos[0];
      const title = listing.draft?.title || 'Untitled item';
      const priceText = listing.draft ? formatDraftPrices(listing.draft, listing.trackedPlatforms) : '';
      const photoCount = listing.photos.length;
      const metaParts = [
        priceText,
        `${photoCount} photo${photoCount === 1 ? '' : 's'}`,
        listing.draft?.condition || '',
      ].filter(Boolean);

      return el(
        'button',
        {
          type: 'button',
          className: 'template-picker-item',
          onClick: () => {
            selectTemplateListing(listing);
            history.replaceState(null, '', `#/new?template=${encodeURIComponent(listing.id)}`);
            renderCreateView();
          },
        },
        [
          thumb
            ? el('img', {
                className: 'template-picker-thumb',
                src: thumb.thumbUrl || thumb.url,
                alt: '',
                loading: 'lazy',
                decoding: 'sync',
              })
            : el('div', { className: 'template-picker-thumb placeholder', text: 'No\nimg' }),
          el('div', { className: 'template-picker-body' }, [
            el('div', { className: 'template-picker-top' }, [
              el('span', { className: 'template-picker-title', text: title }),
              el('span', { className: `pill ${statusPillClass(listing.stage)}`, text: stageLabel(listing.stage) }),
            ]),
            el('div', { className: 'template-picker-meta muted', text: metaParts.join(' · ') }),
          ]),
        ],
      );
    });
    listRegion.replaceChildren(...cards);
  };

  populateList();

  return el('div', { className: 'card stack' }, [
    el('div', { className: 'stack-sm' }, [
      el('strong', { text: 'Choose a Template Listing' }),
      el('span', {
        className: 'muted',
        text: 'Pick any open or sold listing to pre-fill a new listing with its details and photos.',
      }),
    ]),
    filterRow,
    searchInput,
    listRegion,
  ]);
}

function renderCreateTemplateForm() {
  const source = state.templateSourceId
    ? state.listings.find((l) => l.id === state.templateSourceId && l.draft)
    : null;
  if (!source) {
    if (state.templateSourceId) clearTemplateState();
    return renderTemplatePickerCard();
  }
  if (!state.templateForm) {
    selectTemplateListing(source);
  }

  const formState = state.templateForm;
  const allSites = orderedAllPlatforms();
  if (!state.templatePlatforms) {
    state.templatePlatforms = new Set(
      source.trackedPlatforms.length > 0 ? source.trackedPlatforms : state.config?.platforms || allSites,
    );
  }
  const selectedSites = state.templatePlatforms;

  // Keep only filenames that still exist on the source listing
  const sourcePhotosByName = new Map(source.photos.map((p) => [p.filename, p]));
  state.templateKeepPhotos = state.templateKeepPhotos.filter((name) => sourcePhotosByName.has(name));
  const keptPhotos = state.templateKeepPhotos.map((name) => sourcePhotosByName.get(name));
  const totalPhotoCount = keptPhotos.length + state.templateNewFiles.length;

  // Source banner
  const sourceThumb = source.photos[0];
  const sourceBanner = el('div', { className: 'template-source-banner' }, [
    sourceThumb
      ? el('img', {
          className: 'template-picker-thumb',
          src: sourceThumb.thumbUrl || sourceThumb.url,
          alt: '',
        })
      : el('div', { className: 'template-picker-thumb placeholder', text: 'No\nimg' }),
    el('div', { className: 'template-source-info' }, [
      el('div', { className: 'row', style: 'gap:6px' }, [
        el('span', { className: 'muted', style: 'font-size:12px;font-weight:600', text: 'Using template' }),
        el('span', { className: `pill ${statusPillClass(source.stage)}`, text: stageLabel(source.stage) }),
      ]),
      el('strong', { className: 'template-source-title', text: source.draft.title }),
    ]),
    el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-xs',
      text: 'Change',
      onClick: () => {
        clearTemplateState();
        if (location.hash.startsWith('#/new?')) history.replaceState(null, '', '#/new');
        renderCreateView();
      },
    }),
  ]);

  // Kept template photos grid
  const keptGrid = el('div', { className: 'photo-grid' });
  keptPhotos.forEach((photo, index) => {
    keptGrid.append(
      el('div', { className: 'photo-tile' }, [
        el('div', { className: 'photo-tile-img-wrap' }, [
          el('img', {
            src: photo.thumbUrl || photo.url,
            alt: photo.filename,
            decoding: 'sync',
            onClick: () =>
              openLightbox(
                keptPhotos.map((p, i) => ({
                  url: p.url,
                  caption: `${i + 1}. ${p.filename} (from template)`,
                  alt: p.filename,
                })),
                index,
              ),
          }),
          el('span', {
            className: `photo-badge${index === 0 ? ' cover' : ''}`,
            text: index === 0 ? '1 Cover' : String(index + 1),
          }),
        ]),
        el('div', { className: 'photo-tile-actions' }, [
          index > 0
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-xs',
                text: 'Cover',
                onClick: () => {
                  const [picked] = state.templateKeepPhotos.splice(index, 1);
                  state.templateKeepPhotos.unshift(picked);
                  renderCreateView();
                },
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-xs',
            text: 'Remove',
            onClick: () => {
              state.templateKeepPhotos.splice(index, 1);
              renderCreateView();
            },
          }),
        ]),
      ]),
    );
  });

  // New photo pickers
  const remainingPhotoSlots = Math.max(0, maxPhotosLimit() - keptPhotos.length);
  const fileInput = el('input', {
    type: 'file',
    accept: 'image/*',
    multiple: true,
    onChange: (event) => {
      addFilesToSelection(event.target.files, state.templateNewFiles);
      event.target.value = '';
      renderCreateView();
    },
  });

  const takePhotosBtn = el(
    'button',
    {
      type: 'button',
      className: 'picker-tile primary',
      onClick: () =>
        openMultiShotCamera({
          existingCount: totalPhotoCount,
          existingVideoCount: state.templateNewVideos.length,
          maxPhotos: maxPhotosLimit(),
          maxVideos: maxVideosLimit(),
          allowVideo: true,
          initialMode: 'photo',
          onDone: (files) => {
            addCapturedMediaToTemplate(files);
            renderCreateView();
          },
        }),
    },
    [
      svgIcon('camera', 'picker-icon'),
      el('strong', { text: 'Take New Photos' }),
      el('span', { className: 'muted', text: 'Snap multiple · video ok' }),
    ],
  );

  const libraryPicker = el('label', { className: 'picker-tile' }, [
    fileInput,
    svgIcon('library', 'picker-icon'),
    el('strong', { text: 'Add from Library' }),
    el('span', { className: 'muted', text: 'Pick multiple · HEIC ok' }),
  ]);

  const newPhotosGrid = el('div', { className: 'photo-grid' });
  state.templateNewFiles.forEach((item, index) => {
    const overallIndex = keptPhotos.length + index;
    newPhotosGrid.append(
      el('div', { className: 'photo-tile' }, [
        el('div', { className: 'photo-tile-img-wrap' }, [
          el('img', {
            src: item.previewUrl,
            alt: item.file.name,
            decoding: 'sync',
            onClick: () =>
              openLightbox(
                state.templateNewFiles.map((f, i) => ({
                  url: f.previewUrl,
                  caption: `${keptPhotos.length + i + 1}. ${f.file.name}`,
                  alt: f.file.name,
                  ...(isCroppablePhotoName(f.file.name)
                    ? { onCrop: (idx) => cropLocalPhoto(f, renderCreateView, `${keptPhotos.length + i + 1}. ${f.file.name}`, idx) }
                    : {}),
                })),
                index,
              ),
          }),
          el('span', {
            className: `photo-badge${overallIndex === 0 ? ' cover' : ''}`,
            text: overallIndex === 0 ? '1 Cover' : String(overallIndex + 1),
          }),
          isCroppablePhotoName(item.file.name)
            ? createPhotoCropButton({
                label: `Crop photo ${overallIndex + 1}`,
                onClick: () => cropLocalPhoto(item, renderCreateView, `${overallIndex + 1}. ${item.file.name}`),
              })
            : null,
        ]),
        el('div', { className: 'photo-tile-actions' }, [
          index > 0
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-xs',
                text: 'First New',
                onClick: () => {
                  const [picked] = state.templateNewFiles.splice(index, 1);
                  state.templateNewFiles.unshift(picked);
                  renderCreateView();
                },
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-xs',
            text: 'Remove',
            onClick: () => {
              const [removed] = state.templateNewFiles.splice(index, 1);
              URL.revokeObjectURL(removed.previewUrl);
              renderCreateView();
            },
          }),
        ]),
      ]),
    );
  });

  // Optional videos section
  const videoFileInput = el('input', {
    type: 'file',
    accept: 'video/*',
    multiple: true,
    className: 'hidden',
    onChange: (event) => {
      addVideosToSelection(event.target.files, state.templateNewVideos);
      event.target.value = '';
      renderCreateView();
    },
  });

  const videoPreviews = el('div', { className: 'video-grid' });
  state.templateNewVideos.forEach((item, index) => {
    const vidEl = el('video', {
      src: item.previewUrl,
      controls: true,
      playsInline: true,
      preload: 'metadata',
    });
    vidEl.setAttribute('playsinline', '');
    videoPreviews.append(
      el('div', { className: 'video-tile' }, [
        el('div', { className: 'video-tile-media' }, [vidEl]),
        el('div', { className: 'video-tile-footer' }, [
          el('span', { className: 'video-tile-name', text: item.file.name, title: item.file.name }),
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-xs',
            text: 'Remove',
            onClick: () => {
              const [removed] = state.templateNewVideos.splice(index, 1);
              URL.revokeObjectURL(removed.previewUrl);
              renderCreateView();
            },
          }),
        ]),
      ]),
    );
  });

  const videoBlock = el('div', { className: 'video-section stack-sm' }, [
    el('span', {
      className: 'muted',
      text:
        state.templateNewVideos.length > 0
          ? `Videos (${state.templateNewVideos.length} of ${maxVideosLimit()})`
          : 'Optional: add videos',
    }),
    el('div', { className: 'video-actions-grid' }, [
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          disabled: state.templateNewVideos.length >= maxVideosLimit(),
          onClick: () =>
            openMultiShotCamera({
              existingCount: totalPhotoCount,
              existingVideoCount: state.templateNewVideos.length,
              maxPhotos: maxPhotosLimit(),
              maxVideos: maxVideosLimit(),
              allowVideo: true,
              initialMode: 'video',
              onDone: (files) => {
                addCapturedMediaToTemplate(files);
                renderCreateView();
              },
            }),
        },
        [svgIcon('video', 'btn-inline-icon'), el('span', { text: 'Record Video' })],
      ),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: '+ Video Library',
        disabled: state.templateNewVideos.length >= maxVideosLimit(),
        onClick: () => videoFileInput.click(),
      }),
    ]),
    videoFileInput,
    state.templateNewVideos.length > 0 ? videoPreviews : null,
  ]);

  const templatePhotoActions = [];
  if (source.photos.length > 0 && keptPhotos.length < source.photos.length) {
    templatePhotoActions.push(
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-xs',
        text: `Restore all (${source.photos.length})`,
        onClick: () => {
          state.templateKeepPhotos = source.photos.map((p) => p.filename);
          renderCreateView();
        },
      }),
    );
  }
  if (keptPhotos.length > 0) {
    templatePhotoActions.push(
      el('button', {
        type: 'button',
        className: 'btn btn-ghost btn-xs',
        text: 'Clear template photos',
        onClick: () => {
          state.templateKeepPhotos = [];
          renderCreateView();
        },
      }),
    );
  }

  const photosSection = el('div', { className: 'stack-sm' }, [
    el('div', { className: 'row-between' }, [
      el('strong', { style: 'font-size:14px', text: `Photos (${totalPhotoCount})` }),
      templatePhotoActions.length > 0 ? el('div', { className: 'row', style: 'gap:6px' }, templatePhotoActions) : null,
    ]),
    keptPhotos.length > 0
      ? el('span', {
          className: 'muted',
          style: 'font-size:12px',
          text: `${keptPhotos.length} copied from template${state.templateNewFiles.length > 0 ? ` · ${state.templateNewFiles.length} new` : ''}. Remove any you want to replace.`,
        })
      : el('span', {
          className: 'muted',
          style: 'font-size:12px',
          text:
            state.templateNewFiles.length > 0
              ? `Using ${state.templateNewFiles.length} new photo${state.templateNewFiles.length === 1 ? '' : 's'} (no template photos kept).`
              : 'Keep at least one template photo or add new photos below.',
        }),
    keptPhotos.length > 0 ? keptGrid : null,
    remainingPhotoSlots > 0 ? el('div', { className: 'photo-picker-grid' }, [takePhotosBtn, libraryPicker]) : null,
    state.templateNewFiles.length > 0 ? newPhotosGrid : null,
  ]);

  // Sites checklist
  const chosenList = allSites.filter((id) => selectedSites.has(id));
  const checklist = renderSiteChecklist({
    platforms: allSites,
    selected: selectedSites,
    onChange: () => renderCreateView(),
    metaForPlatform: (id) => {
      const spec = platformSpec(id);
      return spec ? `Up to ${spec.maxPhotos} photos` : null;
    },
  });

  // Draft fields
  const titleCount = el('span', { text: `${formState.title.length}/80` });
  const titleInput = el('textarea', {
    className: 'title-textarea',
    rows: 2,
    maxlength: 80,
    required: true,
    onKeydown: (event) => {
      if (event.key === 'Enter') event.preventDefault();
    },
    onInput: () => {
      if (/[\r\n]/.test(titleInput.value)) {
        const start = titleInput.selectionStart;
        const next = titleInput.value.replace(/[\r\n]+/g, ' ');
        const diff = titleInput.value.length - next.length;
        titleInput.value = next;
        if (typeof start === 'number') {
          const pos = Math.max(0, start - diff);
          titleInput.setSelectionRange(pos, pos);
        }
      }
      formState.title = titleInput.value;
      titleCount.textContent = `${titleInput.value.length}/80`;
      autoResizeTitle();
    },
  });
  titleInput.value = formState.title;
  const autoResizeTitle = () => {
    if (titleInput.scrollHeight === 0) return;
    titleInput.style.height = 'auto';
    titleInput.style.height = `${Math.max(44, titleInput.scrollHeight)}px`;
  };
  requestAnimationFrame(autoResizeTitle);

  const priceInput = el('input', {
    type: 'number',
    step: '0.01',
    min: '0.01',
    inputmode: 'decimal',
    value: formState.price,
    required: true,
    onInput: () => {
      formState.price = priceInput.value;
    },
  });

  const conditionSelect = el(
    'select',
    {
      onChange: () => {
        formState.condition = conditionSelect.value;
      },
    },
    state.config.conditions.map((c) => el('option', { value: c, text: c, selected: c === formState.condition })),
  );

  const showQuantity = selectedSites.has('ebay');
  const quantityInput = showQuantity
    ? el('input', {
        type: 'number',
        min: '1',
        max: '9999',
        step: '1',
        inputmode: 'numeric',
        value: formState.quantity,
        placeholder: '1',
        onInput: () => {
          formState.quantity = quantityInput.value;
        },
      })
    : null;

  const shippingSelect = el(
    'select',
    {
      onChange: () => {
        formState.shippingTier = shippingSelect.value;
      },
    },
    state.config.shippingTiers.map((tier) =>
      el('option', { value: tier, text: tier, selected: tier === formState.shippingTier }),
    ),
  );

  const shippingInputs = renderShippingInputs({
    weightLbs: formState.weightLbs,
    weightOz: formState.weightOz,
    dimL: formState.dimL,
    dimW: formState.dimW,
    dimH: formState.dimH,
    onInput: (inputs, changedKey) => {
      formState.weightLbs = inputs.weightLbs.value;
      formState.weightOz = inputs.weightOz.value;
      formState.dimL = inputs.dimL.value;
      formState.dimW = inputs.dimW.value;
      formState.dimH = inputs.dimH.value;
      if (changedKey === 'weightLbs' || changedKey === 'weightOz') {
        const tier = shippingTierForWeight(inputs.weightLbs.value, inputs.weightOz.value);
        if (tier) {
          shippingSelect.value = tier;
          formState.shippingTier = tier;
        }
      }
    },
  });

  const brandInput = el('input', {
    type: 'text',
    value: formState.brand,
    placeholder: 'Optional',
    onInput: () => {
      formState.brand = brandInput.value;
    },
  });

  const categoryInput = el('input', {
    type: 'text',
    value: formState.categoryHint,
    required: true,
    onInput: () => {
      formState.categoryHint = categoryInput.value;
    },
  });

  const descInput = el('textarea', {
    placeholder: 'Optional (skipped when saving drafts)',
    onInput: () => {
      formState.description = descInput.value;
    },
  });
  descInput.value = formState.description;

  const sitePriceInputs = new Map();
  const sitePriceGrid = el('div', { className: 'grid-2' });
  const basePriceDisplay = Number(formState.price) > 0 ? formatPrice(Number(formState.price)) : 'base';
  for (const platform of chosenList) {
    const val = formState.platformPrices[platform] ?? '';
    const input = el('input', {
      type: 'number',
      step: '0.01',
      min: '0.01',
      inputmode: 'decimal',
      value: val,
      placeholder: `Same (${basePriceDisplay})`,
      onInput: () => {
        formState.platformPrices[platform] = input.value;
      },
    });
    sitePriceInputs.set(platform, input);
    sitePriceGrid.append(
      el('label', { className: 'field' }, [el('span', { text: `${platformName(platform)} price ($)` }), input]),
    );
  }

  const submitLabel = () => {
    if (totalPhotoCount === 0) return 'Keep or add at least one photo';
    if (chosenList.length === 0) return 'Select at least one site';
    const photosPart = `${totalPhotoCount} photo${totalPhotoCount === 1 ? '' : 's'}`;
    const sitesPart = chosenList.length === 1 ? platformName(chosenList[0]) : `${chosenList.length} sites`;
    return `Create Listing (${photosPart} · ${sitesPart})`;
  };

  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-block',
    text: submitLabel(),
    disabled: totalPhotoCount === 0 || chosenList.length === 0,
  });

  return el(
    'form',
    {
      className: 'card stack',
      onSubmit: async (event) => {
        event.preventDefault();
        if (totalPhotoCount === 0) return showToast('Keep at least one template photo or add a new photo.', 'error');
        const platformsToUse = allSites.filter((id) => selectedSites.has(id));
        if (platformsToUse.length === 0) return showToast('Select at least one site to list on.', 'error');
        const shipping = readShippingInputs(shippingInputs.inputs);
        if (shipping.error) return showToast(shipping.error, 'error');
        const quantityResult = quantityInput ? readQuantityInput(quantityInput) : { quantity: null };
        if (quantityResult.error) return showToast(quantityResult.error, 'error');

        const platformPrices = {};
        for (const platform of allSites) {
          const input = sitePriceInputs.get(platform);
          const raw = input ? input.value.trim() : '';
          platformPrices[platform] = raw === '' ? null : Number(raw);
        }

        const draftPayload = {
          title: titleInput.value,
          price: Number(priceInput.value),
          platformPrices,
          quantity: quantityInput ? (quantityResult.quantity ?? 1) : 1,
          condition: conditionSelect.value,
          shippingTier: shippingSelect.value,
          weight: shipping.weight,
          dimensions: shipping.dimensions,
          brand: brandInput.value,
          categoryHint: categoryInput.value,
          flaws: '',
          description: descInput.value,
        };

        submitBtn.disabled = true;
        submitBtn.textContent = 'Creating…';
        try {
          const fd = new FormData();
          fd.append('keepPhotos', JSON.stringify(state.templateKeepPhotos));
          fd.append('platforms', platformsToUse.join(','));
          fd.append('draft', JSON.stringify(draftPayload));
          for (const item of state.templateNewFiles) fd.append('photos', item.file, item.file.name);
          for (const item of state.templateNewVideos) fd.append('videos', item.file, item.file.name);
          const res = await api(`/api/listings/${encodeURIComponent(source.id)}/template`, {
            method: 'POST',
            body: fd,
          });
          clearTemplateState();
          showToast('Listing created from template! Ready to publish.', 'ok');
          navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
        } catch (error) {
          showToast(error.message, 'error');
          submitBtn.disabled = false;
          submitBtn.textContent = submitLabel();
        }
      },
    },
    [
      sourceBanner,
      photosSection,
      videoBlock,
      el('div', { className: 'stack-sm' }, [
        el('span', { className: 'muted', text: 'Sites to list on' }),
        checklist,
      ]),
      el('label', { className: 'field' }, [el('span', {}, ['Title', titleCount]), titleInput]),
      el('div', { className: 'grid-2' }, [
        el('label', { className: 'field' }, [el('span', { text: 'Base price ($)' }), priceInput]),
        el('label', { className: 'field' }, [el('span', { text: 'Condition' }), conditionSelect]),
      ]),
      quantityInput
        ? el('label', { className: 'field' }, [el('span', { text: 'Quantity (eBay only)' }), quantityInput])
        : null,
      chosenList.length > 0 ? sitePriceGrid : null,
      el('div', { className: 'grid-2' }, [
        el('label', { className: 'field' }, [el('span', { text: 'Brand' }), brandInput]),
        el('label', { className: 'field' }, [el('span', { text: 'Shipping tier' }), shippingSelect]),
      ]),
      shippingInputs.node,
      el('label', { className: 'field' }, [el('span', { text: 'Category' }), categoryInput]),
      el('label', { className: 'field' }, [el('span', { text: 'Description' }), descInput]),
      submitBtn,
    ],
  );
}

// ---- Listing Detail View ------------------------------------------------------------------------

function renderCopyIdButton(id) {
  let resetTimer = null;
  const label = el('span', { text: `ID ${id}` });
  const iconSlot = el('span', { className: 'copy-id-icon-wrap' }, [svgIcon('copy', 'copy-id-icon')]);
  const btn = el(
    'button',
    {
      type: 'button',
      className: 'copy-id-btn',
      'aria-label': `Copy item ID ${id}`,
      title: 'Copy item ID',
      onClick: async () => {
        const ok = await copyText(id);
        if (!ok) {
          showToast('Could not copy ID.', 'error');
          return;
        }
        showToast(`Copied ID: ${id}`, 'ok', 2200);
        if (!btn.isConnected) return;
        btn.classList.add('copied');
        label.textContent = 'Copied';
        iconSlot.replaceChildren(svgIcon('check', 'copy-id-icon'));
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          resetTimer = null;
          if (!btn.isConnected) return;
          btn.classList.remove('copied');
          label.textContent = `ID ${id}`;
          iconSlot.replaceChildren(svgIcon('copy', 'copy-id-icon'));
        }, 1800);
      },
    },
    [label, iconSlot],
  );
  return btn;
}

function renderDetailView(listingId) {
  const listing = state.listings.find((l) => l.id === listingId);
  if (!listing) {
    mainContent.replaceChildren(
      el('div', { className: 'card empty-state stack' }, [
        el('p', { text: 'Listing not found.' }),
        el('button', { type: 'button', className: 'btn btn-secondary', text: '← Back to Listings', onClick: () => navigate('#/') }),
      ]),
    );
    return;
  }

  state.draftListingId = listing.id;
  state.draftUpdatedAt = listing.updatedAt;
  state.draftDirty = false;
  state.draftServerChanged = false;
  state.storageListingId = listing.id;
  state.storageDirty = false;
  clearStorageStagedFile();

  const title = listing.draft?.title || listing.importFrom?.url || listing.note || 'Untitled item';
  const priceSummary = listing.draft ? formatDraftPrices(listing.draft, listing.trackedPlatforms) : '';
  const hasCompLink = Boolean(listing.comp && /^https:\/\//i.test(listing.comp.url));
  const headerComp = hasCompLink
    ? el('div', { className: 'comp-inline' }, [
        el('span', { className: 'pill pill-accent', text: 'eBay Comp' }),
        el('span', {
          className: 'muted',
          text: `${formatPrice(listing.comp.price)} sold${listing.comp.soldAt ? ` · ${listing.comp.soldAt}` : ''}`,
        }),
        el('a', {
          href: listing.comp.url,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'View comp ↗',
        }),
      ])
    : null;

  const packageSummary = formatPackageSummary(
    listing.draft?.weight ?? listing.initialWeight,
    listing.draft?.dimensions ?? listing.initialDimensions,
  );
  const listingQuantity = listing.draft?.quantity ?? listing.initialQuantity;
  const quantitySummary = listingQuantity && listingQuantity > 1 ? `Qty ${listingQuantity} (eBay)` : '';
  const storageChipLabel = listing.storage?.description
    ? listing.storage.description
    : listing.storage?.photo
      ? 'Storage photo'
      : '';
  const headerStorageChip = storageChipLabel
    ? el(
        'button',
        {
          type: 'button',
          className: 'storage-chip',
          title: 'Jump to storage location',
          onClick: () => {
            const card = document.getElementById('storage-card');
            if (card) {
              card.open = true;
              card.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
          },
        },
        [svgIcon('pin', 'storage-chip-icon'), el('span', { className: 'storage-chip-text', text: storageChipLabel })],
      )
    : null;

  const templateSource = listing.templateFrom
    ? state.listings.find((l) => l.id === listing.templateFrom)
    : null;
  const headerTemplateChip = listing.templateFrom
    ? templateSource
      ? el('button', {
          type: 'button',
          className: 'pill pill-muted template-origin-btn',
          title: `Created from template: ${templateSource.draft?.title || templateSource.id}`,
          text: 'From template ↗',
          onClick: () => navigate(`#/listing/${encodeURIComponent(templateSource.id)}`),
        })
      : el('span', { className: 'pill pill-muted', text: 'From template' })
    : null;

  const header = el('div', { className: 'card stack-sm' }, [
    el('div', { className: 'row-between' }, [
      el('button', { type: 'button', className: 'btn btn-secondary btn-sm', text: '← Back', onClick: () => navigate('#/') }),
      el('span', { className: `pill ${statusPillClass(listing.stage)}`, text: stageLabel(listing.stage) }),
    ]),
    el('h2', { style: 'margin:4px 0 0;font-size:18px;word-break:break-word', text: title }),
    el('div', { className: 'row' }, [
      priceSummary ? el('span', { className: 'price-text', text: priceSummary }) : null,
      quantitySummary ? el('span', { className: 'pill pill-muted', text: quantitySummary }) : null,
      packageSummary ? el('span', { className: 'pill pill-muted', text: packageSummary }) : null,
      headerTemplateChip,
      renderCopyIdButton(listing.id),
    ]),
    headerStorageChip,
    headerComp,
  ]);

  const isClosed = ['sold', 'delisted', 'cancelled'].includes(listing.status);
  const isSold = listing.status === 'sold';
  const platformsCard = renderPlatformsCard(listing);
  const actionsCard = renderActionsCard(listing);
  const photosCard = renderPhotosCard(listing);
  const videosCard = renderVideosCard(listing);
  const draftCard = listing.draft && !isClosed ? renderDraftEditorCard(listing) : null;
  const storageCard = renderStorageCard(listing);
  const commandCard = renderCommandCard(listing);
  const activityCard = renderActivityCard(listing.id);

  mainContent.replaceChildren(
    header,
    ...(isSold ? [storageCard] : []),
    platformsCard,
    actionsCard,
    photosCard,
    videosCard,
    ...(draftCard ? [draftCard] : []),
    ...(!isSold ? [storageCard] : []),
    commandCard,
    activityCard,
  );
}

function isPlatformSelectableForPublish(pState) {
  if (!pState) return true; // not yet tracked on this listing
  return ['pending', 'error', 'needs_human', 'draft'].includes(pState.status);
}

function getSelectedSitesForListing(listing, selectable) {
  let selected = state.selectedSitesByListing.get(listing.id);
  if (!selected) {
    selected = new Set(
      selectable.filter((p) => listing.trackedPlatforms.includes(p) && listing.importFrom?.platform !== p),
    );
    state.selectedSitesByListing.set(listing.id, selected);
  }
  const selectableSet = new Set(selectable);
  for (const p of [...selected]) {
    if (!selectableSet.has(p)) selected.delete(p);
  }
  return selected;
}

const DETAIL_SECTIONS_STORAGE_KEY = 'crosslister.detailSections';

function getDetailSectionOpen(key, defaultOpen = true) {
  if (!state.detailSectionOpen) {
    try {
      state.detailSectionOpen = JSON.parse(localStorage.getItem(DETAIL_SECTIONS_STORAGE_KEY) || '{}') || {};
    } catch {
      state.detailSectionOpen = {};
    }
  }
  return Object.prototype.hasOwnProperty.call(state.detailSectionOpen, key)
    ? Boolean(state.detailSectionOpen[key])
    : defaultOpen;
}

function setDetailSectionOpen(key, isOpen) {
  if (!state.detailSectionOpen) state.detailSectionOpen = {};
  state.detailSectionOpen[key] = Boolean(isOpen);
  try {
    localStorage.setItem(DETAIL_SECTIONS_STORAGE_KEY, JSON.stringify(state.detailSectionOpen));
  } catch {
    // Ignore storage quota/privacy errors
  }
}

function renderCollapsibleCard({
  id,
  key,
  title,
  meta = null,
  bodyChildren = [],
  bodyClass = 'stack-sm',
  defaultOpen = true,
  forceOpen = false,
  extraClass = '',
}) {
  const details = el(
    'details',
    {
      ...(id ? { id } : {}),
      className: `card collapsible-card${extraClass ? ` ${extraClass}` : ''}`,
      open: forceOpen ? true : getDetailSectionOpen(key, defaultOpen),
    },
    [
      el('summary', { className: 'collapsible-summary' }, [
        el('h3', { text: title }),
        el('span', { className: 'collapsible-summary-meta' }, [
          meta,
          el('span', { className: 'collapsible-chevron', 'aria-hidden': 'true', text: '›' }),
        ]),
      ]),
      el('div', { className: `collapsible-body ${bodyClass}` }, bodyChildren),
    ],
  );
  details.addEventListener('toggle', () => {
    if (!forceOpen) setDetailSectionOpen(key, details.open);
  });
  return details;
}

function renderPlatformsCard(listing) {
  const isClosed = ['sold', 'delisted', 'cancelled'].includes(listing.status);
  const canPublish = Boolean(listing.draft && listing.open && !isClosed);
  const busy = listing.status === 'publishing' || isListingUpdating(listing);
  const displayPlatforms = canPublish ? orderedAllPlatforms(listing.trackedPlatforms) : listing.trackedPlatforms;
  const selectable = canPublish
    ? displayPlatforms.filter((p) => isPlatformSelectableForPublish(listing.platforms[p]))
    : [];
  const selected = canPublish ? getSelectedSitesForListing(listing, selectable) : new Set();

  const refreshCardInPlace = () => {
    const existing = document.getElementById('platforms-card');
    if (existing) existing.replaceWith(renderPlatformsCard(listing));
  };

  const list = el('div', { className: 'stack-sm' });

  if (listing.importFrom && listing.importFrom.status !== 'done') {
    list.append(
      el('div', { className: 'platform-card' }, [
        el('div', { className: 'row-between' }, [
          el('strong', { text: `Importing from ${platformName(listing.importFrom.platform)}` }),
          el('span', { className: `pill ${statusPillClass(listing.importFrom.status)}`, text: listing.importFrom.status }),
        ]),
        el('div', { className: 'platform-detail' }, [linkifiedText(listing.importFrom.url)]),
        listing.importFrom.detail ? el('div', { className: 'platform-detail', text: listing.importFrom.detail }) : null,
      ]),
    );
  }

  if (canPublish && selectable.length > 0) {
    const selectedCount = selectable.filter((p) => selected.has(p)).length;
    const allChecked = selectedCount === selectable.length;
    const someChecked = selectedCount > 0 && selectedCount < selectable.length;
    const selectAllCheckbox = el('input', {
      type: 'checkbox',
      className: 'site-checkbox',
      checked: allChecked,
      indeterminate: someChecked,
      disabled: busy,
      onChange: (event) => {
        if (event.target.checked) {
          for (const p of selectable) selected.add(p);
        } else {
          for (const p of selectable) selected.delete(p);
        }
        refreshCardInPlace();
      },
    });
    list.append(
      el('div', { className: 'select-all-row' }, [
        el('label', { className: `check-label${busy ? ' disabled' : ''}` }, [
          selectAllCheckbox,
          el('span', { text: 'Select all sites' }),
        ]),
        el('span', { className: 'muted', text: `${selectedCount} of ${selectable.length} selected` }),
      ]),
    );
  }

  for (const platform of displayPlatforms) {
    const pState = listing.platforms[platform];
    const status = pState?.status || 'pending';
    const isSelectable = canPublish && isPlatformSelectableForPublish(pState);
    const isChecked = isSelectable && selected.has(platform);
    const sitePrice = listing.draft ? listing.draft.platformPrices?.[platform] ?? listing.draft.price : null;
    const isSource = listing.importFrom?.platform === platform;
    const quickBtns = el('div', { className: 'row' });

    if (pState?.status === 'draft' && !busy && listing.open && !isClosed) {
      quickBtns.append(
        el('button', {
          type: 'button',
          className: 'btn btn-ok btn-xs',
          text: 'Publish Live',
          onClick: () => publishToSites(listing.id, [platform], 'live'),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          text: 'Mark Already Live…',
          onClick: () => openMarkLiveModal(listing.id, platform),
        }),
      );
    }
    if (pState && ['published', 'draft'].includes(pState.status) && !busy && listing.open) {
      if (!isClosed) {
        quickBtns.append(
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            text: 'Push Edits',
            title: `Send your saved Crosslister edits and photos to ${platformName(platform)}`,
            onClick: () => sendCommand(listing.id, `update ${platform}`),
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            text: 'Mark Sold',
            onClick: () => sendCommand(listing.id, `sold ${platform}`),
          }),
        );
      }
      quickBtns.append(
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-xs',
          text: 'Delist',
          onClick: () => sendCommand(listing.id, `delist ${platform}`),
        }),
      );
    }

    const leftInfo = el('div', { className: 'row' }, [
      isSelectable
        ? el('input', {
            type: 'checkbox',
            className: 'site-checkbox',
            checked: isChecked,
            disabled: busy,
            onChange: (event) => {
              if (event.target.checked) selected.add(platform);
              else selected.delete(platform);
              refreshCardInPlace();
            },
          })
        : null,
      el('strong', { text: platformName(platform) }),
      isSource ? el('span', { className: 'pill pill-muted', text: 'Source' }) : null,
      sitePrice !== null ? el('span', { className: 'muted', text: formatPrice(sitePrice) }) : null,
    ]);

    const statusPill = el('span', {
      className: `pill ${statusPillClass(status)}`,
      text: platformStatusLabel(status),
    });

    const headerRow = isSelectable
      ? el('label', { className: `platform-header-label${busy ? ' disabled' : ''}` }, [leftInfo, statusPill])
      : el('div', { className: 'row-between' }, [leftInfo, statusPill]);

    list.append(
      el('div', { className: `platform-card${isChecked ? ' selected' : ''}` }, [
        headerRow,
        pState?.status === 'draft' && pState.appUrl
          ? el('div', { className: 'platform-detail' }, [
              renderDraftAppLink(platform, pState.appUrl, pState.url),
            ])
          : pState?.url
            ? el('div', { className: 'platform-detail' }, [
                el('a', { href: pState.url, target: '_blank', rel: 'noopener noreferrer', text: pState.url }),
              ])
            : null,
        pState?.detail ? el('div', { className: 'platform-detail', text: pState.detail }) : null,
        pState?.update
          ? el('div', {
              className: 'platform-detail',
              text: `Push status: ${pState.update.status}${pState.update.detail ? ` (${pState.update.detail})` : ''}`,
            })
          : null,
        pState?.delist
          ? el('div', {
              className: 'platform-detail',
              text: `Delist pending: ${pState.delist.status}${pState.delist.detail ? ` (${pState.delist.detail})` : ''}`,
            })
          : null,
        quickBtns.childElementCount > 0 ? quickBtns : null,
      ]),
    );
  }

  let publishBar = null;
  if (canPublish && selectable.length > 0) {
    const selectedList = selectable.filter((p) => selected.has(p));
    const draftTargets = selectedList.filter((p) => listing.platforms[p]?.status !== 'draft');
    const liveTargets = selectedList;
    const defaultMode = listing.importFrom ? listing.mode : state.config.publishMode;

    const draftBtnTitle =
      draftTargets.length === 0
        ? 'Save as Draft'
        : draftTargets.length === 1
          ? `Save Draft on ${platformName(draftTargets[0])}`
          : `Save Drafts (${draftTargets.length} sites)`;
    const draftBtnSub =
      selectedList.length > 0 && draftTargets.length === 0
        ? 'Already saved as drafts'
        : `Private drafts, not public${defaultMode === 'draft' ? ' · Default' : ''}`;

    const liveBtnTitle =
      liveTargets.length === 0
        ? 'Publish Live'
        : liveTargets.length === 1
          ? `Publish Live on ${platformName(liveTargets[0])}`
          : `Publish Live (${liveTargets.length} sites)`;
    const liveBtnSub = `Public listings right away${defaultMode === 'live' ? ' · Default' : ''}`;

    const summaryText = busy
      ? listing.status === 'publishing'
        ? 'Publishing in progress…'
        : 'Pushing edits to sites…'
      : selectedList.length > 0
        ? `Selected: ${formatSiteList(selectedList)}`
        : 'Check one or more sites above to list this item.';

    publishBar = el('div', { className: 'publish-bar' }, [
      el('div', { className: 'muted', text: summaryText }),
      el('div', { className: 'publish-btn-row' }, [
        el(
          'button',
          {
            type: 'button',
            className: `btn publish-btn ${defaultMode === 'draft' ? 'btn-primary' : 'btn-secondary'}`,
            disabled: busy || draftTargets.length === 0,
            onClick: () => publishToSites(listing.id, draftTargets, 'draft'),
          },
          [
            el('span', { text: draftBtnTitle }),
            el('span', { className: 'publish-btn-sub', text: draftBtnSub }),
          ],
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn-ok publish-btn',
            disabled: busy || liveTargets.length === 0,
            onClick: () => publishToSites(listing.id, liveTargets, 'live'),
          },
          [
            el('span', { text: liveBtnTitle }),
            el('span', { className: 'publish-btn-sub', text: liveBtnSub }),
          ],
        ),
      ]),
    ]);
  }

  return renderCollapsibleCard({
    id: 'platforms-card',
    key: 'platforms',
    title: 'Marketplaces',
    meta: canPublish && selectable.length > 0 ? el('span', { className: 'muted', text: 'Check sites to list' }) : null,
    bodyChildren: [list, publishBar],
  });
}

function makeActionButton({ title, description, variant = 'default', disabled = false, onClick }) {
  const variantClass =
    variant === 'warn' ? ' action-btn-warn' : variant === 'danger' ? ' action-btn-danger' : '';
  return el(
    'button',
    {
      type: 'button',
      className: `action-btn${variantClass}`,
      disabled,
      onClick,
    },
    [
      el('span', { className: 'action-btn-title', text: title }),
      el('span', { className: 'action-btn-desc', text: description }),
    ],
  );
}

function renderActionsCard(listing) {
  const busy = listing.status === 'publishing' || isListingUpdating(listing);
  const trackedStates = listing.trackedPlatforms.map((p) => listing.platforms[p]).filter(Boolean);
  const managedStates = listing.managedPlatforms.map((p) => listing.platforms[p]).filter(Boolean);
  const hasOnSite = trackedStates.some((s) => s.status === 'published' || s.status === 'draft');
  const hasManagedOnSite = managedStates.some((s) => s.status === 'published' || s.status === 'draft');
  const hasDelistOwed = trackedStates.some((s) => Boolean(s.delist));
  const hasUpdateFailed = trackedStates.some((s) => s.update && ['error', 'needs_human'].includes(s.update.status));
  const hasPublishFailed = trackedStates.some((s) => ['error', 'needs_human'].includes(s.status));
  const isClosed = ['sold', 'delisted', 'cancelled'].includes(listing.status);

  const groups = [];

  // 1. Recovery / Retry actions (shown ONLY when something failed or needs attention)
  const retryButtons = [];
  if (!busy && listing.status !== 'drafting') {
    if (hasDelistOwed) {
      retryButtons.push(
        makeActionButton({
          title: 'Retry Delisting',
          description: 'Try taking this item off remaining sites again',
          variant: 'warn',
          onClick: () => sendCommand(listing.id, 'retry'),
        }),
      );
    } else if (hasUpdateFailed) {
      retryButtons.push(
        makeActionButton({
          title: 'Retry Push',
          description: 'Retry pushing failed edits to your listings',
          variant: 'warn',
          onClick: () => sendCommand(listing.id, 'retry'),
        }),
      );
    } else if (listing.status === 'error' && listing.importFrom && listing.importFrom.status !== 'done') {
      retryButtons.push(
        makeActionButton({
          title: 'Retry Import',
          description: `Try reading the ${platformName(listing.importFrom.platform)} listing again`,
          variant: 'warn',
          onClick: () => sendCommand(listing.id, 'retry'),
        }),
      );
    } else if (listing.status === 'error') {
      retryButtons.push(
        makeActionButton({
          title: 'Retry Drafting',
          description: 'Try generating the AI draft from your photos again',
          variant: 'warn',
          onClick: () => sendCommand(listing.id, 'retry'),
        }),
      );
    } else if (hasPublishFailed) {
      retryButtons.push(
        makeActionButton({
          title: 'Retry Failed Sites',
          description: 'Retry listing on sites that failed or needed attention',
          variant: 'warn',
          onClick: () => sendCommand(listing.id, 'retry'),
        }),
      );
    }
  }
  if (retryButtons.length > 0) {
    groups.push({ label: 'Needs Attention', buttons: retryButtons });
  }

  // 2. Manage & Sync actions (only when open, draft exists, and not busy)
  const manageButtons = [];
  if (listing.draft && !isClosed && listing.status !== 'drafting' && !busy) {
    if (hasOnSite) {
      manageButtons.push(
        makeActionButton({
          title: 'Push Edits to Sites',
          description: 'Send your saved Crosslister edits & photos out to live or draft listings',
          onClick: () => sendCommand(listing.id, 'update'),
        }),
        makeActionButton({
          title: 'Refresh Status from Sites',
          description: 'Pull live status & price changes made in marketplace apps into Crosslister (read-only)',
          onClick: () => void triggerStatusRefresh(),
        }),
      );
    }
    manageButtons.push(
      makeActionButton({
        title: 'Lower Price…',
        description: 'Drop the price by a dollar amount or percentage',
        onClick: () => openDropModal(listing),
      }),
    );
  }
  if (manageButtons.length > 0) {
    groups.push({ label: 'Update & Refresh', buttons: manageButtons });
  }

  // 2b. Reuse / Template (available on any open or sold/closed listing that has a draft)
  if (listing.draft) {
    groups.push({
      label: 'Reuse',
      buttons: [
        makeActionButton({
          title: 'Use as Template',
          description: 'Create a new listing pre-filled with this item’s details and photos',
          onClick: () => startFromTemplate(listing),
        }),
      ],
    });
  }

  // 3. Close / Take Down actions
  const closeButtons = [];
  if (!isClosed && listing.status !== 'drafting' && !busy && hasOnSite) {
    closeButtons.push(
      makeActionButton({
        title: 'Mark as Sold…',
        description: 'Record where it sold and delist from other sites',
        onClick: () => openSiteActionModal(listing, 'sold'),
      }),
      makeActionButton({
        title: 'Delist from Sites…',
        description: 'Take this listing down from one or all sites',
        variant: 'danger',
        onClick: () => openSiteActionModal(listing, 'delist'),
      }),
    );
  }

  if (!isClosed && !hasManagedOnSite) {
    if (listing.status === 'publishing' && !listing.cancelRequested) {
      closeButtons.push(
        makeActionButton({
          title: 'Stop Remaining Sites',
          description: 'Cancel any sites that have not started publishing yet',
          variant: 'danger',
          onClick: () => sendCommand(listing.id, 'cancel'),
        }),
      );
    } else if (listing.status === 'drafting' && listing.importFrom && !listing.cancelRequested) {
      closeButtons.push(
        makeActionButton({
          title: 'Cancel Import',
          description: 'Stop reading this link; nothing will be cross-listed',
          variant: 'danger',
          onClick: () => sendCommand(listing.id, 'cancel'),
        }),
      );
    } else if (listing.status !== 'drafting' && !busy) {
      closeButtons.push(
        makeActionButton({
          title: 'Discard Draft',
          description: 'Cancel this item before listing it anywhere',
          variant: 'danger',
          onClick: () => openDiscardConfirmModal(listing),
        }),
      );
    }
  }
  if (isListingDeletable(listing)) {
    closeButtons.push(
      makeActionButton({
        title: 'Delete from List',
        description: hasOnSite
          ? 'Remove from Crosslister only (does not delist on marketplaces)'
          : 'Permanently remove this listing and its saved photos from Crosslister',
        variant: 'danger',
        onClick: () => openDeleteListingModal(listing),
      }),
    );
  }
  if (closeButtons.length > 0) {
    groups.push({ label: isClosed ? 'Remove Listing' : 'Close Listing', buttons: closeButtons });
  }

  const content = [];
  if (groups.length === 0) {
    let statusNote = 'No actions available right now.';
    if (listing.status === 'drafting') {
      statusNote = listing.importFrom
        ? 'Importing listing details… Actions will appear once finished.'
        : 'Finding a recently sold eBay comp and generating draft from your photos… Actions will appear once ready.';
    } else if (listing.status === 'publishing') {
      statusNote = listing.cancelRequested
        ? 'Stopping after the current site finishes…'
        : 'Publishing in progress…';
    } else if (isListingUpdating(listing)) {
      statusNote = 'Pushing edits to your listings…';
    } else if (isClosed) {
      statusNote = `This listing is ${listing.status}. No further actions needed.`;
    }
    content.push(el('p', { className: 'muted', style: 'margin:0', text: statusNote }));
  } else {
    for (const group of groups) {
      content.push(
        el('div', { className: 'action-group' }, [
          el('div', { className: 'action-group-label', text: group.label }),
          el('div', { className: 'action-list' }, group.buttons),
        ]),
      );
    }
  }

  return renderCollapsibleCard({
    key: 'actions',
    title: 'Listing Actions',
    bodyChildren: content,
  });
}

async function uploadListingPhotos(listingId, files) {
  const list = Array.from(files || []);
  if (list.length === 0) return;
  const fd = new FormData();
  for (const file of list) fd.append('photos', file, file.name);
  try {
    showToast(`Uploading ${list.length} photo${list.length === 1 ? '' : 's'}…`);
    await api(`/api/listings/${encodeURIComponent(listingId)}/photos`, { method: 'POST', body: fd });
    showToast(`${list.length} photo${list.length === 1 ? '' : 's'} added.`, 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function uploadListingVideos(listingId, files) {
  const list = Array.from(files || []);
  if (list.length === 0) return;
  const fd = new FormData();
  for (const file of list) fd.append('videos', file, file.name);
  try {
    showToast(`Uploading ${list.length} video${list.length === 1 ? '' : 's'}…`);
    await api(`/api/listings/${encodeURIComponent(listingId)}/videos`, { method: 'POST', body: fd });
    showToast(`${list.length} video${list.length === 1 ? '' : 's'} added.`, 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function uploadListingCapturedMedia(listingId, files) {
  const photos = [];
  const videos = [];
  for (const file of Array.from(files || [])) {
    if (isVideoFile(file)) videos.push(file);
    else photos.push(file);
  }
  if (photos.length > 0) await uploadListingPhotos(listingId, photos);
  if (videos.length > 0) await uploadListingVideos(listingId, videos);
}

async function deleteListingVideo(listingId, filename) {
  try {
    await api(`/api/listings/${encodeURIComponent(listingId)}/videos/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
    });
    showToast('Video removed.', 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function refreshPhotosCardInPlace(listing, focusKey = null) {
  const existing = document.getElementById('photos-card');
  if (!existing) return;
  const nextCard = renderPhotosCard(listing);
  existing.replaceWith(nextCard);
  if (focusKey) focusPhotoDragHandle(nextCard, focusKey);
}

async function reorderListingPhotos(listingId, nextOrder, options = {}) {
  if (state.reorderingListingIds.has(listingId)) return;
  const listing = state.listings.find((l) => l.id === listingId);
  if (!listing) return;
  const prevPhotos = listing.photos;
  const byName = new Map(prevPhotos.map((photo) => [photo.filename, photo]));
  const optimistic = nextOrder.map((filename, idx) => {
    const found = byName.get(filename);
    return found ? { ...found, index: idx + 1 } : null;
  });
  if (optimistic.length !== prevPhotos.length || optimistic.some((item) => !item)) return;

  listing.photos = optimistic;
  state.reorderingListingIds.add(listingId);
  refreshPhotosCardInPlace(listing, options.focusKey || null);

  let updatedListing = null;
  try {
    const res = await api(`/api/listings/${encodeURIComponent(listingId)}/photos/order`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order: nextOrder }),
    });
    updatedListing = res.listing;
    const idx = state.listings.findIndex((l) => l.id === listingId);
    if (idx !== -1) state.listings[idx] = updatedListing;
    const hasOnSite = updatedListing.trackedPlatforms.some((p) =>
      ['published', 'draft'].includes(updatedListing.platforms[p]?.status),
    );
    showToast(
      hasOnSite ? 'Photo order saved. Click "Push Edits" to send changes to sites.' : 'Photo order saved.',
      'ok',
      hasOnSite ? 4000 : 2400,
    );
  } catch (error) {
    const current = state.listings.find((l) => l.id === listingId);
    if (current) current.photos = prevPhotos;
    showToast(error.message, 'error');
  } finally {
    state.reorderingListingIds.delete(listingId);
    if (!state.photoDragging && state.reorderingListingIds.size === 0 && state.pendingListingsAfterDrag) {
      const pending = state.pendingListingsAfterDrag;
      state.pendingListingsAfterDrag = null;
      const merged = updatedListing
        ? pending.map((item) => {
            if (item.id !== updatedListing.id) return item;
            if (!item.updatedAt || !updatedListing.updatedAt) return updatedListing;
            return item.updatedAt >= updatedListing.updatedAt ? item : updatedListing;
          })
        : pending;
      applyListings(merged);
    }
    const r = route();
    if (r.name === 'detail' && r.id === listingId) {
      const latest = state.listings.find((l) => l.id === listingId);
      if (latest) refreshPhotosCardInPlace(latest, options.focusKey || null);
    }
  }
}

function renderPhotosCard(listing) {
  const isClosed = ['sold', 'delisted', 'cancelled'].includes(listing.status);
  const busy = listing.status === 'publishing' || isListingUpdating(listing);
  const isPhotoDrafting = listing.status === 'drafting' && !listing.importFrom;
  const canAddPhotos = !isClosed && !busy && !(listing.status === 'drafting' && listing.importFrom);
  const canManageExisting = !isClosed && !busy && listing.status !== 'drafting';
  const isSavingOrder = state.reorderingListingIds.has(listing.id);
  const showReorderControls = canManageExisting && listing.photos.length > 1;
  if (!showReorderControls && state.photoReorderEnabled) state.photoReorderEnabled = false;
  const reorderActive = showReorderControls && state.photoReorderEnabled;
  const canReorder = reorderActive && !isSavingOrder;

  const addInput = el('input', {
    type: 'file',
    accept: 'image/*',
    multiple: true,
    className: 'hidden',
    onChange: async (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      await uploadListingPhotos(listing.id, files);
    },
  });

  const grid = el('div', { className: 'photo-grid' });
  for (const photo of listing.photos) {
    grid.append(
      el(
        'div',
        {
          className: canReorder ? 'photo-tile photo-tile-draggable' : 'photo-tile',
          dataset: { photoKey: photo.filename },
        },
        [
          el('div', { className: 'photo-tile-img-wrap' }, [
            el('img', {
              src: photo.thumbUrl || photo.url,
              alt: photo.filename,
              loading: 'lazy',
              decoding: 'sync',
              draggable: false,
              onClick: () =>
                openLightbox(
                  listing.photos.map((p) => ({
                    url: p.url,
                    caption: `${p.index}. ${p.filename}`,
                    alt: p.filename,
                    ...(canManageExisting && isCroppablePhotoName(p.filename)
                      ? { onCrop: (idx) => cropListingPhoto(listing.id, p, idx) }
                      : {}),
                  })),
                  Math.max(0, listing.photos.indexOf(photo)),
                ),
            }),
            el('span', {
              className: `photo-badge${photo.index === 1 ? ' cover' : ''}`,
              text: photo.index === 1 ? '1 Cover' : String(photo.index),
            }),
            reorderActive
              ? createPhotoDragHandle({ label: `Reorder photo ${photo.index}`, disabled: isSavingOrder })
              : null,
            canManageExisting && !reorderActive && isCroppablePhotoName(photo.filename)
              ? createPhotoCropButton({
                  label: `Crop photo ${photo.index}`,
                  disabled: isSavingOrder,
                  onClick: () => cropListingPhoto(listing.id, photo),
                })
              : null,
          ]),
          canManageExisting
            ? el('div', { className: 'photo-tile-actions' }, [
                photo.index > 1
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-secondary btn-xs',
                      text: 'Cover',
                      disabled: isSavingOrder,
                      onClick: () => sendCommand(listing.id, `cover ${photo.index}`),
                    })
                  : null,
                listing.photos.length > 1
                  ? el('button', {
                      type: 'button',
                      className: 'btn btn-danger btn-xs',
                      text: 'Remove',
                      disabled: isSavingOrder,
                      onClick: () => sendCommand(listing.id, `remove photo ${photo.index}`),
                    })
                  : null,
              ])
            : null,
        ],
      ),
    );
  }
  if (canReorder) {
    attachPhotoGridReorder(grid, {
      showCoverBadge: true,
      onReorder: (keys, opts) => void reorderListingPhotos(listing.id, keys, opts),
    });
  }

  return renderCollapsibleCard({
    id: 'photos-card',
    key: 'photos',
    title: `Photos (${listing.photos.length})`,
    bodyChildren: [
      canAddPhotos
        ? el('div', { className: 'row' }, [
            el('button', {
              type: 'button',
              className: 'btn btn-primary btn-sm',
              text: 'Take Photos',
              onClick: () =>
                openMultiShotCamera({
                  existingCount: listing.photos.length,
                  existingVideoCount: listing.videos?.length || 0,
                  maxPhotos: maxPhotosLimit(),
                  maxVideos: maxVideosLimit(),
                  allowVideo: true,
                  initialMode: 'photo',
                  onDone: (files) => void uploadListingCapturedMedia(listing.id, files),
                }),
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              text: '+ Library',
              onClick: () => addInput.click(),
            }),
          ])
        : null,
      isPhotoDrafting
        ? el('p', {
            className: 'muted',
            style: 'margin:0;font-size:13px',
            text: 'Drafting in progress — you can still add more photos now.',
          })
        : null,
      showReorderControls
        ? renderPhotoReorderBar({
            active: reorderActive,
            showCoverBadge: true,
            saving: isSavingOrder,
            onToggle: () => {
              state.photoReorderEnabled = !state.photoReorderEnabled;
              refreshPhotosCardInPlace(listing);
            },
          })
        : null,
      addInput,
      listing.photos.length > 0 ? grid : el('p', { className: 'muted', text: 'No photos saved yet.' }),
    ],
  });
}

function renderVideosCard(listing) {
  const videos = listing.videos || [];
  const isClosed = ['sold', 'delisted', 'cancelled'].includes(listing.status);
  const busy = listing.status === 'publishing' || isListingUpdating(listing);
  const canAddVideos = !isClosed && !busy && !(listing.status === 'drafting' && listing.importFrom) && videos.length < maxVideosLimit();
  const canRemoveVideos = !busy;
  const retentionDays = state.config?.pruneLiveVideosDays ?? 3;

  const addVideoInput = el('input', {
    type: 'file',
    accept: 'video/*',
    multiple: true,
    className: 'hidden',
    onChange: async (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      await uploadListingVideos(listing.id, files);
    },
  });

  const grid = el('div', { className: 'video-grid' });
  for (const video of videos) {
    const vidEl = el('video', {
      src: video.url,
      controls: true,
      playsInline: true,
      preload: 'metadata',
    });
    vidEl.setAttribute('playsinline', '');
    grid.append(
      el('div', { className: 'video-tile' }, [
        el('div', { className: 'video-tile-media' }, [vidEl]),
        el('div', { className: 'video-tile-footer' }, [
          el('span', { className: 'video-tile-name', text: video.filename, title: video.filename }),
          canRemoveVideos
            ? el('button', {
                type: 'button',
                className: 'btn btn-danger btn-xs',
                text: 'Remove',
                onClick: () => void deleteListingVideo(listing.id, video.filename),
              })
            : null,
        ]),
      ]),
    );
  }

  return renderCollapsibleCard({
    id: 'videos-card',
    key: 'videos',
    title: `Videos (${videos.length})`,
    bodyChildren: [
      canAddVideos
        ? el('div', { className: 'video-actions-grid' }, [
            el(
              'button',
              {
                type: 'button',
                className: 'btn btn-primary btn-sm',
                onClick: () =>
                  openMultiShotCamera({
                    existingCount: listing.photos.length,
                    existingVideoCount: videos.length,
                    maxPhotos: maxPhotosLimit(),
                    maxVideos: maxVideosLimit(),
                    allowVideo: true,
                    initialMode: 'video',
                    onDone: (files) => void uploadListingCapturedMedia(listing.id, files),
                  }),
              },
              [svgIcon('video', 'btn-inline-icon'), el('span', { text: 'Record Video' })],
            ),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              text: '+ Library',
              onClick: () => addVideoInput.click(),
            }),
          ])
        : null,
      retentionDays > 0
        ? el('p', {
            className: 'muted',
            style: 'margin:0;font-size:12px',
            text: `Local videos are automatically removed ${retentionDays} day${retentionDays === 1 ? '' : 's'} after this listing goes live.`,
          })
        : null,
      addVideoInput,
      videos.length > 0 ? grid : el('p', { className: 'muted', text: 'No videos saved.' }),
    ],
  });
}

function renderCompBox(comp) {
  if (!comp || !/^https:\/\//i.test(comp.url)) return null;
  const metaParts = [`${formatPrice(comp.price)} sold`];
  if (comp.soldAt) metaParts.push(comp.soldAt);
  if (comp.condition) metaParts.push(comp.condition);
  if (comp.shippingNote) metaParts.push(comp.shippingNote);

  return el('div', { className: 'comp-box' }, [
    el('div', { className: 'row-between' }, [
      el('span', { className: 'pill pill-accent', text: 'eBay Sold Comp' }),
      el('span', { className: 'muted', text: metaParts.join(' · ') }),
    ]),
    el('div', { className: 'comp-title', text: comp.title }),
    el('a', {
      className: 'comp-url',
      href: comp.url,
      target: '_blank',
      rel: 'noopener noreferrer',
      text: comp.url,
    }),
    el('div', {
      className: 'muted',
      text: 'Pulled from eBay sold listings; similar values are used on other sites.',
    }),
  ]);
}

function renderDraftEditorCard(listing) {
  const draft = listing.draft;
  const markDirty = () => {
    state.draftDirty = true;
  };

  const titleCount = el('span', { text: `${draft.title.length}/80` });
  const titleInput = el('textarea', {
    className: 'title-textarea',
    rows: 2,
    maxlength: 80,
    required: true,
    onKeydown: (event) => {
      if (event.key === 'Enter') event.preventDefault();
    },
    onInput: () => {
      if (/[\r\n]/.test(titleInput.value)) {
        const start = titleInput.selectionStart;
        const next = titleInput.value.replace(/[\r\n]+/g, ' ');
        const diff = titleInput.value.length - next.length;
        titleInput.value = next;
        if (typeof start === 'number') {
          const pos = Math.max(0, start - diff);
          titleInput.setSelectionRange(pos, pos);
        }
      }
      markDirty();
      titleCount.textContent = `${titleInput.value.length}/80`;
      autoResizeTitle();
    },
  });
  titleInput.value = draft.title;
  const autoResizeTitle = () => {
    if (titleInput.scrollHeight === 0) return;
    titleInput.style.height = 'auto';
    titleInput.style.height = `${Math.max(44, titleInput.scrollHeight)}px`;
  };
  requestAnimationFrame(autoResizeTitle);

  const priceInput = el('input', {
    type: 'number',
    step: '0.01',
    min: '0.01',
    inputmode: 'decimal',
    value: String(draft.price),
    required: true,
    onInput: markDirty,
  });

  const showDraftQuantity = listing.trackedPlatforms.includes('ebay') || (draft.quantity && draft.quantity > 1);
  const draftQuantityInput = showDraftQuantity
    ? el('input', {
        type: 'number',
        min: '1',
        max: '9999',
        step: '1',
        inputmode: 'numeric',
        value: draft.quantity ? String(draft.quantity) : '1',
        placeholder: '1',
        onInput: markDirty,
      })
    : null;

  const conditionSelect = el(
    'select',
    { onChange: markDirty },
    state.config.conditions.map((c) => el('option', { value: c, text: c, selected: c === draft.condition })),
  );

  const shippingSelect = el(
    'select',
    { onChange: markDirty },
    state.config.shippingTiers.map((tier) => el('option', { value: tier, text: tier, selected: tier === draft.shippingTier })),
  );

  const draftShippingInputs = renderShippingInputs({
    weightLbs: draft.weight ? String(draft.weight.lbs) : '',
    weightOz: draft.weight ? String(draft.weight.oz) : '',
    dimL: draft.dimensions ? String(draft.dimensions.length) : '',
    dimW: draft.dimensions ? String(draft.dimensions.width) : '',
    dimH: draft.dimensions ? String(draft.dimensions.height) : '',
    onInput: (inputs, changedKey) => {
      markDirty();
      if (changedKey === 'weightLbs' || changedKey === 'weightOz') {
        const tier = shippingTierForWeight(inputs.weightLbs.value, inputs.weightOz.value);
        if (tier) shippingSelect.value = tier;
      }
    },
  });

  const brandInput = el('input', {
    type: 'text',
    value: draft.brand || '',
    placeholder: 'Optional',
    onInput: markDirty,
  });

  const categoryInput = el('input', {
    type: 'text',
    value: draft.categoryHint,
    required: true,
    onInput: markDirty,
  });

  const descText = (draft.description || '').trim();
  const flawsText = (draft.flaws || '').trim();
  const descInput = el('textarea', {
    placeholder: 'Optional (skipped when saving drafts)',
    onInput: markDirty,
  });
  if (descText && flawsText && !descText.toLowerCase().includes(flawsText.toLowerCase())) {
    descInput.value = `${descText}\n\n${flawsText}`;
  } else {
    descInput.value = descText || flawsText;
  }

  const sitePriceInputs = new Map();
  const sitePriceGrid = el('div', { className: 'grid-2' });
  for (const platform of listing.trackedPlatforms) {
    const val = draft.platformPrices?.[platform];
    const input = el('input', {
      type: 'number',
      step: '0.01',
      min: '0.01',
      inputmode: 'decimal',
      value: val !== undefined ? String(val) : '',
      placeholder: `Same (${formatPrice(draft.price)})`,
      onInput: markDirty,
    });
    sitePriceInputs.set(platform, input);
    sitePriceGrid.append(el('label', { className: 'field' }, [el('span', { text: `${platformName(platform)} price ($)` }), input]));
  }

  const staleBanner = el('div', { id: 'draft-stale-banner', className: 'notice-banner hidden' }, [
    el('span', { text: 'Draft changed on the server.' }),
    el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-xs',
      text: 'Reload',
      onClick: () => {
        state.draftDirty = false;
        renderDetailView(listing.id);
      },
    }),
  ]);

  const saveDraft = async (pushUpdate) => {
    const shipping = readShippingInputs(draftShippingInputs.inputs);
    if (shipping.error) {
      showToast(shipping.error, 'error');
      return;
    }
    const quantityResult = draftQuantityInput ? readQuantityInput(draftQuantityInput) : { quantity: null };
    if (quantityResult.error) {
      showToast(quantityResult.error, 'error');
      return;
    }
    const platformPrices = {};
    for (const [platform, input] of sitePriceInputs) {
      const raw = input.value.trim();
      platformPrices[platform] = raw === '' ? null : Number(raw);
    }
    const payload = {
      title: titleInput.value,
      price: Number(priceInput.value),
      platformPrices,
      ...(draftQuantityInput ? { quantity: quantityResult.quantity ?? 1 } : {}),
      condition: conditionSelect.value,
      shippingTier: shippingSelect.value,
      weight: shipping.weight,
      dimensions: shipping.dimensions,
      brand: brandInput.value,
      categoryHint: categoryInput.value,
      flaws: '',
      description: descInput.value,
    };
    try {
      await api(`/api/listings/${encodeURIComponent(listing.id)}/draft`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      state.draftDirty = false;
      if (pushUpdate) {
        await sendCommand(listing.id, 'update');
      } else {
        showToast('Draft saved.', 'ok');
      }
    } catch (error) {
      showToast(error.message, 'error');
    }
  };

  const hasLiveOrDraft = listing.trackedPlatforms.some((p) => ['published', 'draft'].includes(listing.platforms[p]?.status));

  const form = el(
    'form',
    {
      className: 'stack',
      onSubmit: (event) => {
        event.preventDefault();
        void saveDraft(false);
      },
    },
    [
      renderCompBox(listing.comp),
      staleBanner,
      el('label', { className: 'field' }, [el('span', {}, ['Title', titleCount]), titleInput]),
      el('div', { className: 'grid-2' }, [
        el('label', { className: 'field' }, [el('span', { text: 'Base price ($)' }), priceInput]),
        el('label', { className: 'field' }, [el('span', { text: 'Condition' }), conditionSelect]),
      ]),
      draftQuantityInput
        ? el('label', { className: 'field' }, [el('span', { text: 'Quantity (eBay only)' }), draftQuantityInput])
        : null,
      listing.trackedPlatforms.length > 0 ? sitePriceGrid : null,
      el('div', { className: 'grid-2' }, [
        el('label', { className: 'field' }, [el('span', { text: 'Brand' }), brandInput]),
        el('label', { className: 'field' }, [el('span', { text: 'Shipping tier' }), shippingSelect]),
      ]),
      draftShippingInputs.node,
      el('label', { className: 'field' }, [el('span', { text: 'Category' }), categoryInput]),
      el('label', { className: 'field' }, [el('span', { text: 'Description' }), descInput]),
      el('div', { className: 'row' }, [
        el('button', { type: 'submit', className: 'btn btn-primary', style: 'flex:1', text: 'Save Changes' }),
        hasLiveOrDraft
          ? el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              style: 'flex:1',
              text: 'Save & Push to Sites',
              onClick: () => void saveDraft(true),
            })
          : null,
      ]),
    ],
  );

  const card = renderCollapsibleCard({
    key: 'draft',
    title: 'Draft Details',
    bodyClass: 'stack',
    bodyChildren: [form],
  });
  card.addEventListener('toggle', () => {
    if (card.open) autoResizeTitle();
  });
  return card;
}

function clearStorageStagedFile() {
  if (state.storageStagedFile?.previewUrl) {
    URL.revokeObjectURL(state.storageStagedFile.previewUrl);
  }
  state.storageStagedFile = null;
  state.storageRemovePending = false;
}

function collectStorageSuggestions() {
  const seen = new Set();
  const out = [];
  const sorted = [...state.listings].sort((a, b) =>
    (b.storage?.updatedAt || b.updatedAt || '').localeCompare(a.storage?.updatedAt || a.updatedAt || ''),
  );
  for (const item of sorted) {
    const desc = item.storage?.description?.trim();
    if (!desc) continue;
    const key = desc.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(desc);
    if (out.length >= 25) break;
  }
  return out;
}

function refreshStorageCardInPlace(listing) {
  const existing = document.getElementById('storage-card');
  if (!existing) return;
  existing.replaceWith(renderStorageCard(listing));
}

function renderStorageCard(listing) {
  const isSold = listing.status === 'sold';
  const savedStorage = listing.storage || null;
  let saving = false;

  const markDirty = () => {
    state.storageDirty = true;
    saveBtn.disabled = false;
  };

  const staleBanner = el('div', { id: 'storage-stale-banner', className: 'notice-banner hidden' }, [
    el('span', { text: 'Storage location changed on the server.' }),
    el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-xs',
      text: 'Reload',
      onClick: () => {
        state.storageDirty = false;
        clearStorageStagedFile();
        const latest = state.listings.find((l) => l.id === listing.id) || listing;
        refreshStorageCardInPlace(latest);
      },
    }),
  ]);

  const previewWrap = el('div', { className: 'storage-preview-wrap' });
  const photoBtnRow = el('div', { className: 'row' });

  const fileInput = el('input', {
    type: 'file',
    accept: 'image/*',
    className: 'hidden',
    onChange: (event) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      stageStoragePhoto(file);
    },
  });

  const stageStoragePhoto = (file) => {
    clearStorageStagedFile();
    state.storageStagedFile = { file, previewUrl: URL.createObjectURL(file) };
    state.storageRemovePending = false;
    markDirty();
    syncPhotoPreview();
  };

  const takePhotoBtn = el('button', {
    type: 'button',
    className: 'btn btn-primary btn-sm',
    text: 'Take Photo',
    onClick: () =>
      openMultiShotCamera({
        existingCount: 0,
        maxPhotos: 1,
        onDone: (files) => {
          const first = Array.from(files || [])[0];
          if (first) stageStoragePhoto(first);
        },
      }),
  });

  const choosePhotoBtn = el('button', {
    type: 'button',
    className: 'btn btn-secondary btn-sm',
    text: 'Choose Photo',
    onClick: () => fileInput.click(),
  });

  const removePhotoBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger btn-sm hidden',
    text: 'Remove Photo',
    onClick: () => {
      clearStorageStagedFile();
      if (savedStorage?.photo) state.storageRemovePending = true;
      markDirty();
      syncPhotoPreview();
    },
  });

  photoBtnRow.append(takePhotoBtn, choosePhotoBtn, removePhotoBtn);

  const syncPhotoPreview = () => {
    const staged = state.storageStagedFile;
    const activeSaved = !state.storageRemovePending ? savedStorage?.photo : null;
    const hasPhoto = Boolean(staged || activeSaved);

    choosePhotoBtn.textContent = hasPhoto ? 'Replace Photo' : 'Choose Photo';
    removePhotoBtn.classList.toggle('hidden', !hasPhoto);

    if (staged) {
      previewWrap.replaceChildren(
        el('div', { className: 'storage-photo-box' }, [
          el('img', {
            src: staged.previewUrl,
            alt: 'Storage location preview',
            className: 'storage-photo-img',
            onClick: () =>
              openLightbox([{ url: staged.previewUrl, caption: descInput.value.trim() || 'Storage location (unsaved)', alt: 'Storage location' }], 0),
          }),
          el('span', { className: 'storage-photo-badge unsaved', text: 'Unsaved photo' }),
        ]),
      );
      previewWrap.classList.remove('hidden');
    } else if (activeSaved) {
      previewWrap.replaceChildren(
        el('div', { className: 'storage-photo-box' }, [
          el('img', {
            src: activeSaved.thumbUrl || activeSaved.url,
            alt: savedStorage?.description || 'Storage location',
            className: 'storage-photo-img',
            loading: 'lazy',
            decoding: 'sync',
            onClick: () =>
              openLightbox(
                [{ url: activeSaved.url, caption: descInput.value.trim() || savedStorage?.description || 'Storage location', alt: 'Storage location' }],
                0,
              ),
          }),
          el('span', { className: 'storage-photo-badge', text: 'Tap to zoom' }),
        ]),
      );
      previewWrap.classList.remove('hidden');
    } else {
      previewWrap.replaceChildren();
      previewWrap.classList.add('hidden');
    }
  };

  const suggestions = collectStorageSuggestions();
  const datalistId = `storage-suggestions-${listing.id.replace(/[^a-z0-9_-]/gi, '')}`;
  const datalist = el(
    'datalist',
    { id: datalistId },
    suggestions.map((item) => el('option', { value: item })),
  );

  const descInput = el('input', {
    type: 'text',
    value: savedStorage?.description || '',
    maxlength: 500,
    list: datalistId,
    placeholder: 'e.g. Garage shelf B, clear bin #3',
    autocomplete: 'off',
    onInput: markDirty,
  });

  const saveBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary',
    style: 'flex:1',
    text: 'Save Storage',
  });

  const clearBtn = savedStorage
    ? el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        text: 'Clear',
        onClick: async () => {
          if (saving) return;
          saving = true;
          saveBtn.disabled = true;
          clearBtn.disabled = true;
          try {
            const res = await api(`/api/listings/${encodeURIComponent(listing.id)}/storage`, { method: 'DELETE' });
            state.storageDirty = false;
            clearStorageStagedFile();
            const idx = state.listings.findIndex((l) => l.id === listing.id);
            if (idx !== -1 && res.listing) state.listings[idx] = res.listing;
            showToast('Storage location cleared.', 'ok');
            renderDetailView(listing.id);
          } catch (error) {
            showToast(error.message, 'error');
            saving = false;
            saveBtn.disabled = false;
            clearBtn.disabled = false;
          }
        },
      })
    : null;

  syncPhotoPreview();

  const form = el(
    'form',
    {
      className: 'stack-sm',
      onSubmit: async (event) => {
        event.preventDefault();
        if (saving) return;
        saving = true;
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving…';
        try {
          const description = descInput.value.trim();
          let res;
          if (state.storageStagedFile) {
            const fd = new FormData();
            fd.append('description', description);
            fd.append('photo', state.storageStagedFile.file, state.storageStagedFile.file.name);
            res = await api(`/api/listings/${encodeURIComponent(listing.id)}/storage`, {
              method: 'PUT',
              body: fd,
            });
          } else {
            res = await api(`/api/listings/${encodeURIComponent(listing.id)}/storage`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                description,
                ...(state.storageRemovePending ? { removePhoto: true } : {}),
              }),
            });
          }
          state.storageDirty = false;
          clearStorageStagedFile();
          const idx = state.listings.findIndex((l) => l.id === listing.id);
          if (idx !== -1 && res.listing) state.listings[idx] = res.listing;
          showToast(res.listing?.storage ? 'Storage location saved.' : 'Storage location cleared.', 'ok');
          renderDetailView(listing.id);
        } catch (error) {
          showToast(error.message, 'error');
          saving = false;
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save Storage';
        }
      },
    },
    [
      staleBanner,
      el('p', {
        className: 'muted',
        style: 'margin:0;font-size:13px',
        text: isSold
          ? 'Where you stored this item for packing & shipping.'
          : 'Private — never posted to marketplaces. Kept even after the item sells so you can find it fast.',
      }),
      previewWrap,
      fileInput,
      photoBtnRow,
      el('label', { className: 'field' }, [
        el('span', { text: 'Where is it stored?' }),
        descInput,
        datalist,
      ]),
      el('div', { className: 'row' }, [saveBtn, clearBtn]),
    ],
  );

  const metaBadge = savedStorage
    ? el('span', { className: 'pill pill-ok', text: 'Saved' })
    : el('span', { className: 'pill pill-muted', text: 'Private' });

  return renderCollapsibleCard({
    id: 'storage-card',
    key: 'storage',
    title: 'Storage Location',
    meta: metaBadge,
    bodyClass: 'stack-sm',
    defaultOpen: true,
    forceOpen: isSold,
    extraClass: isSold && savedStorage ? 'storage-card-sold' : '',
    bodyChildren: [form],
  });
}

function renderCommandCard(listing) {
  const input = el('input', {
    type: 'text',
    placeholder: 'AI edit or command (e.g. "drop 10%", "mention original box")',
  });
  const submit = el('button', { type: 'submit', className: 'btn btn-primary', text: 'Send' });

  return renderCollapsibleCard({
    key: 'command',
    title: 'Command / AI Edit',
    bodyChildren: [
      el(
        'form',
        {
          className: 'command-form',
          onSubmit: async (event) => {
            event.preventDefault();
            const text = input.value.trim();
            if (!text) return;
            submit.disabled = true;
            submit.textContent = '…';
            try {
              await sendCommand(listing.id, text);
              input.value = '';
            } finally {
              submit.disabled = false;
              submit.textContent = 'Send';
            }
          },
        },
        [input, submit],
      ),
    ],
  });
}

function renderActivityCard(listingId) {
  const container = el('div', { id: 'activity-list', className: 'activity-list' });
  const countBadge = el('span', { id: 'activity-count', className: 'muted activity-count' });
  populateActivityList(container, listingId, countBadge);
  return el('details', { className: 'card activity-card' }, [
    el('summary', { className: 'activity-summary' }, [
      el('h3', { text: listingId ? 'Thread & Activity Log' : 'Recent Activity & Alerts' }),
      el('span', { className: 'activity-summary-meta' }, [
        countBadge,
        el('span', { className: 'activity-chevron', 'aria-hidden': 'true', text: '›' }),
      ]),
    ]),
    container,
  ]);
}

function populateActivityList(container, listingId, countBadge = document.getElementById('activity-count')) {
  const listing = listingId ? state.listings.find((l) => l.id === listingId) : null;
  const entries = listingId
    ? state.activity.filter((e) => e.listingId === listingId)
    : [...state.activity].reverse();

  if (countBadge) {
    countBadge.textContent = entries.length === 0 ? '' : `${entries.length}`;
  }

  if (entries.length === 0) {
    container.replaceChildren(el('p', { className: 'muted', text: 'No messages yet.' }));
    return;
  }

  const nodes = entries.map((entry) => {
    const itemListing = !listingId && entry.listingId ? state.listings.find((l) => l.id === entry.listingId) : null;
    const item = el('div', { className: `activity-item ${entry.role}` }, [
      el('div', { className: 'activity-meta' }, [
        el('span', { text: entry.role === 'user' ? 'You' : 'Crosslister' }),
        el('span', { text: formatDateTime(entry.at) }),
      ]),
      el('div', {}, [linkifiedText(entry.text)]),
      itemListing
        ? el('div', { style: 'margin-top:6px' }, [
            el('a', {
              href: `#/listing/${encodeURIComponent(itemListing.id)}`,
              text: `Open: ${itemListing.draft?.title || itemListing.id}`,
            }),
          ])
        : null,
    ]);
    return item;
  });

  container.replaceChildren(...nodes);
  if (listingId) container.scrollTop = container.scrollHeight;
}

function updateActivityDom(listingId) {
  const container = document.getElementById('activity-list');
  if (container) populateActivityList(container, listingId);
}

// ---- Actions & Action Modals --------------------------------------------------------------------

async function publishToSites(listingId, platforms, mode) {
  if (!platforms || platforms.length === 0) {
    showToast('Select at least one site first.', 'error');
    return;
  }
  try {
    await api(`/api/listings/${encodeURIComponent(listingId)}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platforms, mode }),
    });
    const verb = mode === 'live' ? 'Publishing live on' : 'Saving drafts on';
    showToast(`${verb} ${formatSiteList(platforms)}…`, 'ok', 2800);
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function sendCommand(listingId, text) {
  try {
    await api(`/api/listings/${encodeURIComponent(listingId)}/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    showToast(`Sent: ${text}`, 'ok', 2200);
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function openDropModal(listing) {
  let unit = '$';
  let target = 'all';
  const amountInput = el('input', {
    type: 'number',
    step: '0.01',
    min: '0.01',
    inputmode: 'decimal',
    placeholder: '5',
    required: true,
    autofocus: true,
  });

  const renderForm = () => {
    const unitRow = el('div', { className: 'chip-row' }, [
      el('button', {
        type: 'button',
        className: `chip${unit === '$' ? ' selected' : ''}`,
        text: 'Dollar ($)',
        onClick: () => {
          unit = '$';
          openModal('Lower Price', renderForm());
        },
      }),
      el('button', {
        type: 'button',
        className: `chip${unit === '%' ? ' selected' : ''}`,
        text: 'Percent (%)',
        onClick: () => {
          unit = '%';
          openModal('Lower Price', renderForm());
        },
      }),
    ]);

    const targetRow = el('div', { className: 'chip-row' }, [
      el('button', {
        type: 'button',
        className: `chip${target === 'all' ? ' selected' : ''}`,
        text: 'All sites',
        onClick: () => {
          target = 'all';
          openModal('Lower Price', renderForm());
        },
      }),
      ...listing.trackedPlatforms.map((p) =>
        el('button', {
          type: 'button',
          className: `chip${target === p ? ' selected' : ''}`,
          text: platformName(p),
          onClick: () => {
            target = p;
            openModal('Lower Price', renderForm());
          },
        }),
      ),
    ]);

    const buildCommand = (andUpdate) => {
      const val = amountInput.value.trim();
      const amountText = unit === '%' ? `${val}%` : `$${val}`;
      const base = target === 'all' ? `drop ${amountText}` : `drop ${target} ${amountText}`;
      return andUpdate ? `${base}, update` : base;
    };

    const hasOnSite = listing.trackedPlatforms.some((p) => ['published', 'draft'].includes(listing.platforms[p]?.status));

    return el(
      'form',
      {
        className: 'stack',
        onSubmit: async (event) => {
          event.preventDefault();
          if (!amountInput.value.trim()) return;
          closeModal();
          await sendCommand(listing.id, buildCommand(false));
        },
      },
      [
        el('div', { className: 'stack-sm' }, [el('span', { className: 'muted', text: 'Amount type' }), unitRow]),
        el('label', { className: 'field' }, [el('span', { text: unit === '%' ? 'Percent off' : 'Dollars off' }), amountInput]),
        el('div', { className: 'stack-sm' }, [el('span', { className: 'muted', text: 'Apply to' }), targetRow]),
        el('div', { className: 'row' }, [
          el('button', { type: 'submit', className: 'btn btn-primary', style: 'flex:1', text: 'Update Draft Price' }),
          hasOnSite
            ? el('button', {
                type: 'button',
                className: 'btn btn-ok',
                style: 'flex:1',
                text: 'Lower & Push to Sites',
                onClick: async () => {
                  if (!amountInput.value.trim()) return;
                  closeModal();
                  await sendCommand(listing.id, buildCommand(true));
                },
              })
            : null,
        ]),
      ],
    );
  };

  openModal('Lower Price', renderForm());
}

function openSiteActionModal(listing, action) {
  const isSold = action === 'sold';
  const title = isSold ? 'Mark as Sold' : 'Delist from Sites';
  const activeSites = listing.trackedPlatforms.filter((p) => ['published', 'draft'].includes(listing.platforms[p]?.status));
  const candidateSites = activeSites.length > 0 ? activeSites : listing.trackedPlatforms;

  const stack = el('div', { className: 'stack-sm' }, [
    el('p', {
      className: 'muted',
      text: isSold
        ? 'Choose where it sold to automatically delist it from your other active site(s), or mark it sold everywhere.'
        : 'Choose a single site to take this listing down from, or delist from all active sites.',
    }),
    ...candidateSites.map((p) =>
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-block',
        text: isSold ? `Sold on ${platformName(p)}` : `Delist from ${platformName(p)}`,
        onClick: async () => {
          closeModal();
          await sendCommand(listing.id, `${action} ${p}`);
        },
      }),
    ),
    candidateSites.length > 1 || isSold
      ? el('button', {
          type: 'button',
          className: isSold ? 'btn btn-primary btn-block' : 'btn btn-danger btn-block',
          text: isSold ? 'Sold (Delist from All Sites)' : 'Delist from All Active Sites',
          onClick: async () => {
            closeModal();
            await sendCommand(listing.id, action);
          },
        })
      : null,
  ]);
  openModal(title, stack);
}

function openDiscardConfirmModal(listing) {
  const stack = el('div', { className: 'stack' }, [
    el('p', {
      className: 'muted',
      text: listing.importFrom?.status === 'done'
        ? `This will cancel cross-listing. Your original ${platformName(listing.importFrom.platform)} listing will be left alone.`
        : 'This will cancel the draft so it is removed from your open listings. Nothing has been posted to any site.',
    }),
    el('div', { className: 'row' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: 'flex:1',
        text: 'Keep Draft',
        onClick: closeModal,
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-danger',
        style: 'flex:1',
        text: 'Discard Draft',
        onClick: async () => {
          closeModal();
          await sendCommand(listing.id, 'cancel');
        },
      }),
    ]),
  ]);
  openModal('Discard Draft?', stack);
}

async function deleteListing(listingId) {
  try {
    await api(`/api/listings/${encodeURIComponent(listingId)}`, { method: 'DELETE' });
    state.selectedSitesByListing.delete(listingId);
    state.listings = state.listings.filter((l) => l.id !== listingId);
    state.activity = state.activity.filter((entry) => entry.listingId !== listingId);
    showToast('Listing deleted.', 'ok');
    const r = route();
    if (r.name === 'detail' && r.id === listingId) {
      state.draftDirty = false;
      state.draftListingId = null;
      navigate('#/');
    } else {
      render();
    }
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function openDeleteListingModal(listing) {
  const title = listing.draft?.title || listing.importFrom?.url || listing.note || 'Untitled item';
  const onSitePlatforms = listing.trackedPlatforms.filter((p) =>
    ['published', 'draft'].includes(listing.platforms[p]?.status),
  );
  const onSiteNames = onSitePlatforms.map((p) => platformName(p)).join(' and ');
  const warningText = onSitePlatforms.length > 0
    ? `This removes "${title}" and its saved photos from Crosslister only. It will NOT delist or delete it on ${onSiteNames}, and Crosslister will stop watching it for sales.`
    : `This permanently removes "${title}" and its saved photos from Crosslister. This cannot be undone.`;

  const confirmBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    style: 'flex:1',
    text: 'Delete Listing',
    onClick: async () => {
      confirmBtn.disabled = true;
      closeModal();
      await deleteListing(listing.id);
    },
  });

  const stack = el('div', { className: 'stack' }, [
    el('p', { className: 'muted', text: warningText }),
    el('div', { className: 'row' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-secondary',
        style: 'flex:1',
        text: 'Keep',
        onClick: closeModal,
      }),
      confirmBtn,
    ]),
  ]);
  openModal('Delete from List?', stack);
}

function openMarkLiveModal(listingId, platform) {
  const urlInput = el('input', {
    type: 'url',
    placeholder: `Optional live ${platformName(platform)} URL`,
  });
  const form = el(
    'form',
    {
      className: 'stack',
      onSubmit: async (event) => {
        event.preventDefault();
        const url = urlInput.value.trim();
        closeModal();
        await sendCommand(listingId, url ? `live ${platform} ${url}` : `live ${platform}`);
      },
    },
    [
      el('p', {
        className: 'muted',
        text: `Already published this ${platformName(platform)} draft yourself? Mark it live now, or tap "Checks" → "Refresh Status & Prices" to pull newly live listings & price changes automatically.`,
      }),
      el('label', { className: 'field' }, [el('span', { text: 'Listing URL (optional)' }), urlInput]),
      el('button', { type: 'submit', className: 'btn btn-ok btn-block', text: `Mark ${platformName(platform)} as Live` }),
    ],
  );
  openModal(`Mark ${platformName(platform)} as Live`, form);
}

// ---- Top-level Event Handlers & Boot ------------------------------------------------------------

navHome.addEventListener('click', () => navigate('#/'));
btnNew.addEventListener('click', () => navigate('#/new'));

btnRefreshApp?.addEventListener('click', () => {
  if (state.draftDirty && !window.confirm('You have unsaved draft changes. Refresh anyway?')) return;
  btnRefreshApp.disabled = true;
  btnRefreshApp.textContent = 'Refreshing…';
  window.location.reload();
});

async function triggerStatusRefresh(buttonEl = null) {
  if (buttonEl) buttonEl.disabled = true;
  try {
    await api('/api/sync', { method: 'POST' });
    showToast('Checking marketplaces for newly live drafts & price changes (read-only)…', 'ok', 3500);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    if (buttonEl) buttonEl.disabled = false;
  }
}

async function triggerCheckSales(buttonEl = null) {
  if (buttonEl) buttonEl.disabled = true;
  try {
    await api('/api/sales/check', { method: 'POST' });
    showToast('Checking marketplaces for recent sales…', 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    if (buttonEl) buttonEl.disabled = false;
  }
}

function marketplaceChecksScheduleText() {
  const cfg = state.config;
  if (!cfg) return '';
  const times = Array.isArray(cfg.saleCheckTimes) ? cfg.saleCheckTimes : [];
  const syncMin = Number(cfg.statusSyncIntervalMinutes || 0);
  const saleMin = Number(cfg.saleCheckIntervalMinutes || 0);
  if (times.length > 0) {
    return `Automatic checks run daily at ${times.join(', ')}${syncMin === 0 ? ' (status refresh off)' : ''}.`;
  }
  const parts = [];
  if (syncMin > 0) parts.push(`status refresh every ${syncMin} min`);
  if (saleMin > 0) parts.push(`sale checks every ${saleMin} min`);
  if (parts.length > 0) return `Automatic schedule: ${parts.join(', ')}.`;
  return 'Automatic checks are off; run manually here.';
}

function openMarketplaceChecksModal() {
  const scheduleText = marketplaceChecksScheduleText();
  const body = el('div', { className: 'stack' }, [
    el('p', {
      className: 'muted',
      style: 'margin:0',
      text: 'Read-only checks across all sites that pull updates into Crosslister. To send your Crosslister edits out to sites, open a listing and use "Push Edits".',
    }),
    el('div', { className: 'stack-sm' }, [
      makeActionButton({
        title: 'Refresh Status & Prices',
        description: 'Pull drafts you published live or prices you changed in marketplace apps into Crosslister (read-only)',
        onClick: () => {
          closeModal();
          void triggerStatusRefresh();
        },
      }),
      makeActionButton({
        title: 'Check Sales',
        description: 'Check marketplaces for recent sales and auto-delist sold items on other sites',
        onClick: () => {
          closeModal();
          void triggerCheckSales();
        },
      }),
    ]),
    scheduleText ? el('p', { className: 'muted', style: 'margin:0;font-size:12.5px', text: scheduleText }) : null,
  ]);
  openModal('Marketplace Checks', body);
}

btnMarketplaceChecks?.addEventListener('click', () => openMarketplaceChecksModal());

btnLogout.addEventListener('click', async () => {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    // ignore
  }
  handleUnauthorized();
});

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginError.classList.add('hidden');
  loginSubmit.disabled = true;
  loginSubmit.textContent = 'Signing in…';
  try {
    await api('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: loginPassword.value }),
    });
    loginPassword.value = '';
    await startAuthenticatedSession();
  } catch (error) {
    loginError.textContent = error.message;
    loginError.classList.remove('hidden');
  } finally {
    loginSubmit.disabled = false;
    loginSubmit.textContent = 'Sign In';
  }
});

window.addEventListener('hashchange', () => {
  if (activeCameraClose) activeCameraClose(false, true);
  if (activeCropClose) activeCropClose();
  if (lightbox && !lightbox.classList.contains('hidden')) closeLightbox();
  state.photoReorderEnabled = false;
  render();
});

offlineRetry?.addEventListener('click', async () => {
  offlineRetry.disabled = true;
  offlineRetry.textContent = 'Checking…';
  try {
    await boot();
  } finally {
    offlineRetry.disabled = false;
    offlineRetry.textContent = 'Try Again';
  }
});

btnRetryConnection?.addEventListener('click', () => {
  void retryConnection();
});

window.addEventListener('offline', () => {
  if (state.bootFailed) {
    showOfflineView();
  } else if (state.authenticated) {
    setSseDot('offline');
    setNetworkBanner(true);
  }
});

window.addEventListener('online', () => {
  if (state.bootFailed) {
    void boot();
  } else if (state.authenticated) {
    void retryConnection();
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (state.bootFailed) {
      void boot();
    } else if (state.authenticated && (!state.eventSource || state.eventSource.readyState === EventSource.CLOSED)) {
      connectSse();
    }
  }
});

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {
    // Ignore registration errors (e.g. unsupported browser or private mode)
  });
}

async function startAuthenticatedSession() {
  const snapshot = await api('/api/state');
  hideOfflineView();
  setNetworkBanner(false);
  state.authenticated = true;
  loginView.classList.add('hidden');
  appView.classList.remove('hidden');
  applySnapshot(snapshot);
  connectSse({ afterRev: snapshot.stateRev });
}

async function boot() {
  registerServiceWorker();
  try {
    const auth = await api('/api/auth/status');
    hideOfflineView();
    setNetworkBanner(false);
    state.authRequired = auth.authRequired;
    if (auth.authRequired && !auth.authenticated) {
      handleUnauthorized();
      return;
    }
    await startAuthenticatedSession();
  } catch (error) {
    if (isNetworkError(error)) {
      showOfflineView();
      return;
    }
    if (appView.classList.contains('hidden') && loginView.classList.contains('hidden')) {
      showOfflineView();
      if (offlineMessage && error?.message) {
        offlineMessage.textContent = error.message;
      }
      return;
    }
    showToast(error.message || 'Could not reach server.', 'error', 6000);
  }
}

void boot();
