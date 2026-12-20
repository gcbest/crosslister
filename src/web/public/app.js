// Zero-dependency mobile-first Crosslister Web UI

const state = {
  authenticated: false,
  authRequired: false,
  config: null,
  listings: [],
  queueSize: 0,
  activity: [],
  homeTab: 'open', // 'open' | 'all' | 'activity'
  createTab: 'photos', // 'photos' | 'link'
  createFiles: [], // { file, previewUrl }
  createLinkFiles: [], // { file, previewUrl }
  createLinkMode: 'default',
  createLinkReview: false,
  createLinkTargets: new Set(),
  draftDirty: false,
  draftListingId: null,
  draftUpdatedAt: null,
  draftServerChanged: false,
  sseState: 'connecting',
  eventSource: null,
  busy: false,
};

const loginView = document.getElementById('login-view');
const loginForm = document.getElementById('login-form');
const loginPassword = document.getElementById('login-password');
const loginError = document.getElementById('login-error');
const loginSubmit = document.getElementById('login-submit');
const appView = document.getElementById('app-view');
const mainContent = document.getElementById('main-content');
const sseDot = document.getElementById('sse-dot');
const btnCheckSales = document.getElementById('btn-check-sales');
const btnNew = document.getElementById('btn-new');
const btnLogout = document.getElementById('btn-logout');
const navHome = document.getElementById('nav-home');
const modalBackdrop = document.getElementById('modal-backdrop');
const modalTitle = document.getElementById('modal-title');
const modalBody = document.getElementById('modal-body');
const modalClose = document.getElementById('modal-close');
const lightbox = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');
const lightboxCaption = document.getElementById('lightbox-caption');
const lightboxClose = document.getElementById('lightbox-close');
const toastContainer = document.getElementById('toast-container');

// ---- Utilities ----------------------------------------------------------------------------------

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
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

function linkifiedText(text) {
  const frag = document.createDocumentFragment();
  const re = /(https?:\/\/[^\s)<>]+)/g;
  let last = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index ?? 0;
    if (start > last) frag.append(document.createTextNode(text.slice(last, start)));
    const url = match[0];
    frag.append(el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text: url }));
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

function formatTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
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
    listed: 'Listed',
    sold: 'Sold',
    delisted: 'Delisted',
    cancelled: 'Cancelled',
    error: 'Error',
  };
  return map[stage] || stage;
}

function route() {
  const hash = location.hash || '#/';
  if (hash === '#/new') return { name: 'new' };
  const detail = /^#\/listing\/([^/]+)$/.exec(hash);
  if (detail) return { name: 'detail', id: decodeURIComponent(detail[1]) };
  return { name: 'home' };
}

function navigate(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

// ---- API & SSE ----------------------------------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
  });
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
  closeSse();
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

function connectSse() {
  closeSse();
  setSseDot('connecting');
  const es = new EventSource('/api/events');
  state.eventSource = es;

  es.addEventListener('open', () => {
    setSseDot('connected');
  });

  es.addEventListener('state', (event) => {
    setSseDot('connected');
    applySnapshot(JSON.parse(event.data));
  });

  es.addEventListener('listings', (event) => {
    const payload = JSON.parse(event.data);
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
    if ((r.name === 'home' && state.homeTab === 'activity') || (r.name === 'detail' && (!entry.listingId || entry.listingId === r.id))) {
      updateActivityDom(r.name === 'detail' ? r.id : null);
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
    // Check if the session expired
    void fetch('/api/auth/status', { credentials: 'same-origin' })
      .then((res) => res.json())
      .then((status) => {
        if (status.authRequired && !status.authenticated) handleUnauthorized();
      })
      .catch(() => {});
  });
}

function closeSse() {
  if (state.eventSource) {
    state.eventSource.close();
    state.eventSource = null;
  }
}

function applySnapshot(snapshot) {
  state.config = snapshot.config;
  state.queueSize = snapshot.queueSize || 0;
  state.activity = snapshot.activity || [];
  btnLogout.classList.toggle('hidden', !snapshot.config?.authEnabled);
  applyListings(snapshot.listings || []);
}

function applyListings(nextListings) {
  const r = route();
  const prev = r.name === 'detail' ? state.listings.find((l) => l.id === r.id) : null;
  state.listings = nextListings;
  const next = r.name === 'detail' ? state.listings.find((l) => l.id === r.id) : null;

  if (r.name === 'detail' && state.draftDirty && state.draftListingId === r.id) {
    // Do not clobber the draft form while user is typing
    if (prev && next && JSON.stringify(prev.draft) !== JSON.stringify(next.draft)) {
      state.draftServerChanged = true;
      const banner = document.getElementById('draft-stale-banner');
      if (banner) banner.classList.remove('hidden');
    }
    return;
  }
  render();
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

function openLightbox(url, caption) {
  lightboxImg.src = url;
  lightboxCaption.textContent = caption;
  lightbox.classList.remove('hidden');
}

function closeLightbox() {
  lightbox.classList.add('hidden');
  lightboxImg.removeAttribute('src');
}

lightboxClose.addEventListener('click', closeLightbox);
lightbox.addEventListener('click', (event) => {
  if (event.target === lightbox) closeLightbox();
});

// ---- Rendering ----------------------------------------------------------------------------------

function render() {
  if (!state.authenticated || !state.config) return;
  const r = route();
  if (r.name === 'new') {
    state.draftDirty = false;
    state.draftListingId = null;
    renderCreateView();
  } else if (r.name === 'detail') {
    renderDetailView(r.id);
  } else {
    state.draftDirty = false;
    state.draftListingId = null;
    renderHomeView();
  }
}

function renderHomeView() {
  const openListings = state.listings.filter((l) => l.open);
  const summary = el('div', { className: 'summary-bar' }, [
    el('span', { className: 'pill pill-accent', text: `${openListings.length} Open` }),
    el('span', { className: 'pill', text: `${state.listings.length} Total` }),
    el('span', {
      id: 'queue-pill',
      className: `pill pill-warn pulsing${state.queueSize === 0 ? ' hidden' : ''}`,
      text: `Browser jobs: ${state.queueSize}`,
    }),
    el('span', { className: 'pill pill-muted', text: `Mode: ${state.config.publishMode}` }),
    state.config.dryRun ? el('span', { className: 'pill pill-warn', text: 'Delist Dry Run' }) : null,
    state.config.slackEnabled ? el('span', { className: 'pill pill-ok', text: 'Slack Sync' }) : null,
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
      className: `seg-btn${state.homeTab === 'all' ? ' active' : ''}`,
      text: `All (${state.listings.length})`,
      onClick: () => {
        state.homeTab = 'all';
        renderHomeView();
      },
    }),
    el('button', {
      type: 'button',
      className: `seg-btn${state.homeTab === 'activity' ? ' active' : ''}`,
      text: 'Activity',
      onClick: () => {
        state.homeTab = 'activity';
        renderHomeView();
      },
    }),
  ]);

  const nodes = [summary, tabs];

  if (state.homeTab === 'activity') {
    nodes.push(renderActivityCard(null));
  } else {
    const items = state.homeTab === 'open' ? openListings : state.listings;
    if (items.length === 0) {
      nodes.push(
        el('div', { className: 'card empty-state stack' }, [
          el('p', {
            text:
              state.homeTab === 'open'
                ? 'No open listings right now. Snap photos or paste an existing listing link to start.'
                : 'No listings yet.',
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            text: '+ New Listing',
            onClick: () => navigate('#/new'),
          }),
        ]),
      );
    } else {
      const list = el('div', { className: 'stack-sm' });
      for (const listing of items) list.append(renderListingCard(listing));
      nodes.push(list);
    }
  }

  mainContent.replaceChildren(...nodes);
}

function renderListingCard(listing) {
  const cover = listing.photos[0];
  const thumb = cover
    ? el('img', { src: cover.url, alt: '', className: 'listing-thumb', loading: 'lazy' })
    : el('div', { className: 'listing-thumb', text: listing.importFrom ? 'Link' : 'No photo' });

  const title = listing.draft?.title || listing.importFrom?.url || listing.note || 'Untitled item';
  const priceText = listing.draft ? formatDraftPrices(listing.draft, listing.trackedPlatforms) : '';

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

  return el(
    'button',
    {
      type: 'button',
      className: 'listing-card',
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
            text: `${listing.photos.length} photo${listing.photos.length === 1 ? '' : 's'} · ${formatTime(listing.updatedAt)}`,
          }),
        ]),
        badges,
      ]),
    ],
  );
}

// ---- Create Listing View ------------------------------------------------------------------------

function clearCreateFiles(list) {
  for (const item of list) URL.revokeObjectURL(item.previewUrl);
  list.length = 0;
}

function addFilesToSelection(fileList, targetArray) {
  const max = Math.max(...(state.config?.allPlatforms?.map((p) => p.maxPhotos) || [24]));
  for (const file of Array.from(fileList || [])) {
    if (targetArray.length >= max) {
      showToast(`Maximum ${max} photos per upload.`, 'error');
      break;
    }
    targetArray.push({ file, previewUrl: URL.createObjectURL(file) });
  }
}

function renderCreateView() {
  const header = el('div', { className: 'row-between' }, [
    el('button', { type: 'button', className: 'btn btn-secondary btn-sm', text: '← Back', onClick: () => navigate('#/') }),
    el('strong', { text: 'New Listing' }),
    el('span', { style: 'width:64px' }),
  ]);

  const switcher = el('div', { className: 'segmented' }, [
    el('button', {
      type: 'button',
      className: `seg-btn${state.createTab === 'photos' ? ' active' : ''}`,
      text: 'From Photos',
      onClick: () => {
        state.createTab = 'photos';
        renderCreateView();
      },
    }),
    el('button', {
      type: 'button',
      className: `seg-btn${state.createTab === 'link' ? ' active' : ''}`,
      text: 'From Link',
      onClick: () => {
        state.createTab = 'link';
        renderCreateView();
      },
    }),
  ]);

  const formCard = state.createTab === 'photos' ? renderCreatePhotosForm() : renderCreateLinkForm();
  mainContent.replaceChildren(header, switcher, formCard);
}

function renderCreatePhotosForm() {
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

  const drop = el('label', { className: 'upload-drop' }, [
    fileInput,
    el('strong', { text: state.createFiles.length ? `Add more photos (${state.createFiles.length} selected)` : 'Tap to take or pick photos' }),
    el('span', { className: 'muted', text: 'Camera or photo library · HEIC auto-converted' }),
  ]);

  const previews = el('div', { className: 'photo-grid' });
  state.createFiles.forEach((item, index) => {
    previews.append(
      el('div', { className: 'photo-tile' }, [
        el('div', { className: 'photo-tile-img-wrap' }, [
          el('img', { src: item.previewUrl, alt: item.file.name }),
          el('span', { className: `photo-badge${index === 0 ? ' cover' : ''}`, text: index === 0 ? '1 Cover' : String(index + 1) }),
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

  const noteInput = el('textarea', {
    id: 'create-note',
    placeholder: 'Optional note: e.g. $45, Patagonia Medium, slight scuff on back, heavy',
  });

  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-block',
    text: `Create Draft (${state.createFiles.length} photo${state.createFiles.length === 1 ? '' : 's'})`,
    disabled: state.createFiles.length === 0,
  });

  const form = el(
    'form',
    {
      className: 'card stack',
      onSubmit: async (event) => {
        event.preventDefault();
        if (state.createFiles.length === 0) return showToast('Pick at least one photo.', 'error');
        submitBtn.disabled = true;
        submitBtn.textContent = 'Uploading…';
        try {
          const fd = new FormData();
          fd.append('note', noteInput.value.trim());
          for (const item of state.createFiles) fd.append('photos', item.file, item.file.name);
          const res = await api('/api/listings', { method: 'POST', body: fd });
          clearCreateFiles(state.createFiles);
          showToast('Photos uploaded. Drafting started!', 'ok');
          navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
        } catch (error) {
          showToast(error.message, 'error');
          submitBtn.disabled = false;
          submitBtn.textContent = `Create Draft (${state.createFiles.length} photo${state.createFiles.length === 1 ? '' : 's'})`;
        }
      },
    },
    [
      drop,
      state.createFiles.length > 0 ? previews : null,
      el('label', { className: 'field' }, [el('span', { text: 'Optional note' }), noteInput]),
      submitBtn,
    ],
  );

  return form;
}

function renderCreateLinkForm() {
  const linkInput = el('textarea', {
    id: 'import-text',
    required: true,
    placeholder: 'Paste an eBay, Mercari, or Etsy listing URL (you can also add edits like "price 40, shipping heavy")',
  });

  const modeChips = el('div', { className: 'chip-row' }, [
    ...['default', 'draft', 'live'].map((mode) =>
      el('button', {
        type: 'button',
        className: `chip${state.createLinkMode === mode ? ' selected' : ''}`,
        text: mode === 'default' ? `Default (${state.config.publishMode})` : mode === 'live' ? 'Publish Live' : 'Save Draft',
        onClick: () => {
          state.createLinkMode = mode;
          renderCreateView();
        },
      }),
    ),
    el('button', {
      type: 'button',
      className: `chip${state.createLinkReview ? ' selected' : ''}`,
      text: 'Review First',
      onClick: () => {
        state.createLinkReview = !state.createLinkReview;
        renderCreateView();
      },
    }),
  ]);

  const targetChips = el(
    'div',
    { className: 'chip-row' },
    state.config.allPlatforms.map((platform) =>
      el('button', {
        type: 'button',
        className: `chip${state.createLinkTargets.has(platform.id) ? ' selected' : ''}`,
        text: `To ${platform.name}`,
        onClick: () => {
          if (state.createLinkTargets.has(platform.id)) state.createLinkTargets.delete(platform.id);
          else state.createLinkTargets.add(platform.id);
          renderCreateView();
        },
      }),
    ),
  );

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

  const extraDrop = el('label', { className: 'upload-drop', style: 'min-height:64px' }, [
    extraFileInput,
    el('strong', {
      text: state.createLinkFiles.length
        ? `${state.createLinkFiles.length} extra photo${state.createLinkFiles.length === 1 ? '' : 's'} attached`
        : 'Optional: attach extra photos',
    }),
  ]);

  const submitBtn = el('button', {
    type: 'submit',
    className: 'btn btn-primary btn-block',
    text: 'Import & Cross-list',
  });

  return el(
    'form',
    {
      className: 'card stack',
      onSubmit: async (event) => {
        event.preventDefault();
        const raw = linkInput.value.trim();
        if (!raw) return showToast('Paste a listing URL first.', 'error');
        const parts = [raw];
        if (state.createLinkMode !== 'default') parts.push(state.createLinkMode);
        if (state.createLinkReview) parts.push('review');
        for (const target of state.createLinkTargets) parts.push(`to ${target}`);
        const text = parts.join(' ');

        submitBtn.disabled = true;
        submitBtn.textContent = 'Starting import…';
        try {
          let res;
          if (state.createLinkFiles.length > 0) {
            const fd = new FormData();
            fd.append('text', text);
            for (const item of state.createLinkFiles) fd.append('photos', item.file, item.file.name);
            res = await api('/api/listings/import', { method: 'POST', body: fd });
          } else {
            res = await api('/api/listings/import', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ text }),
            });
          }
          clearCreateFiles(state.createLinkFiles);
          state.createLinkTargets.clear();
          state.createLinkMode = 'default';
          state.createLinkReview = false;
          showToast(res.duplicate ? 'Already tracking this item — opened existing listing.' : 'Import queued!', 'ok');
          navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
        } catch (error) {
          showToast(error.message, 'error');
          submitBtn.disabled = false;
          submitBtn.textContent = 'Import & Cross-list';
        }
      },
    },
    [
      el('label', { className: 'field' }, [el('span', { text: 'Listing link & optional edits' }), linkInput]),
      el('div', { className: 'stack-sm' }, [el('span', { className: 'muted', text: 'Options' }), modeChips]),
      el('div', { className: 'stack-sm' }, [
        el('span', { className: 'muted', text: 'Target sites (leave unselected for all other enabled sites)' }),
        targetChips,
      ]),
      extraDrop,
      submitBtn,
    ],
  );
}

// ---- Listing Detail View ------------------------------------------------------------------------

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

  const title = listing.draft?.title || listing.importFrom?.url || listing.note || 'Untitled item';
  const priceSummary = listing.draft ? formatDraftPrices(listing.draft, listing.trackedPlatforms) : '';

  const header = el('div', { className: 'card stack-sm' }, [
    el('div', { className: 'row-between' }, [
      el('button', { type: 'button', className: 'btn btn-secondary btn-sm', text: '← Back', onClick: () => navigate('#/') }),
      el('span', { className: `pill ${statusPillClass(listing.stage)}`, text: stageLabel(listing.stage) }),
    ]),
    el('h2', { style: 'margin:4px 0 0;font-size:18px;word-break:break-word', text: title }),
    el('div', { className: 'row' }, [
      priceSummary ? el('span', { className: 'price-text', text: priceSummary }) : null,
      el('span', { className: 'muted', text: `ID ${listing.id}` }),
      listing.channel !== 'web' ? el('span', { className: 'pill pill-muted', text: 'From Slack' }) : null,
    ]),
  ]);

  const platformsCard = renderPlatformsCard(listing);
  const actionsCard = renderActionsCard(listing);
  const photosCard = renderPhotosCard(listing);
  const draftCard = listing.draft ? renderDraftEditorCard(listing) : null;
  const commandCard = renderCommandCard(listing);
  const activityCard = renderActivityCard(listing.id);

  mainContent.replaceChildren(
    header,
    platformsCard,
    actionsCard,
    photosCard,
    ...(draftCard ? [draftCard] : []),
    commandCard,
    activityCard,
  );
}

function renderPlatformsCard(listing) {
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

  for (const platform of listing.trackedPlatforms) {
    const pState = listing.platforms[platform];
    if (!pState) continue;
    const sitePrice = listing.draft ? listing.draft.platformPrices?.[platform] ?? listing.draft.price : null;
    const isSource = listing.importFrom?.platform === platform;
    const quickBtns = el('div', { className: 'row' });

    if (['pending', 'error', 'needs_human'].includes(pState.status) && listing.draft) {
      quickBtns.append(
        el('button', {
          type: 'button',
          className: 'btn btn-primary btn-xs',
          text: `Go ${platformName(platform)}`,
          onClick: () => sendCommand(listing.id, `go ${platform}`),
        }),
      );
    }
    if (pState.status === 'draft') {
      quickBtns.append(
        el('button', {
          type: 'button',
          className: 'btn btn-ok btn-xs',
          text: `Publish Live`,
          onClick: () => sendCommand(listing.id, `go live ${platform}`),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          text: 'Mark Live',
          onClick: () => openMarkLiveModal(listing.id, platform),
        }),
      );
    }
    if (['published', 'draft'].includes(pState.status)) {
      quickBtns.append(
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          text: `Update`,
          onClick: () => sendCommand(listing.id, `update ${platform}`),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-xs',
          text: `Sold`,
          onClick: () => sendCommand(listing.id, `sold ${platform}`),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-danger btn-xs',
          text: `Delist`,
          onClick: () => sendCommand(listing.id, `delist ${platform}`),
        }),
      );
    }

    list.append(
      el('div', { className: 'platform-card' }, [
        el('div', { className: 'row-between' }, [
          el('div', { className: 'row' }, [
            el('strong', { text: platformName(platform) }),
            isSource ? el('span', { className: 'pill pill-muted', text: 'Source' }) : null,
            sitePrice !== null ? el('span', { className: 'muted', text: formatPrice(sitePrice) }) : null,
          ]),
          el('span', { className: `pill ${statusPillClass(pState.status)}`, text: platformStatusLabel(pState.status) }),
        ]),
        pState.url
          ? el('div', { className: 'platform-detail' }, [
              el('a', { href: pState.url, target: '_blank', rel: 'noopener noreferrer', text: pState.url }),
            ])
          : null,
        pState.detail ? el('div', { className: 'platform-detail', text: pState.detail }) : null,
        pState.update
          ? el('div', {
              className: 'platform-detail',
              text: `Update: ${pState.update.status}${pState.update.detail ? ` (${pState.update.detail})` : ''}`,
            })
          : null,
        pState.delist
          ? el('div', {
              className: 'platform-detail',
              text: `Delist owed: ${pState.delist.status}${pState.delist.detail ? ` (${pState.delist.detail})` : ''}`,
            })
          : null,
        quickBtns.childElementCount > 0 ? quickBtns : null,
      ]),
    );
  }

  // Option to add an enabled platform not yet tracked on this listing
  const untracked = state.config.platforms.filter((p) => !listing.trackedPlatforms.includes(p));
  if (untracked.length > 0 && listing.draft && listing.open) {
    list.append(
      el('div', { className: 'row' }, [
        el('span', { className: 'muted', text: 'Also list on:' }),
        ...untracked.map((p) =>
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-xs',
            text: `+ Go ${platformName(p)}`,
            onClick: () => sendCommand(listing.id, `go ${p}`),
          }),
        ),
      ]),
    );
  }

  return el('section', { className: 'card stack-sm' }, [
    el('div', { className: 'card-header' }, [el('h3', { text: 'Platforms' })]),
    list,
  ]);
}

function renderActionsCard(listing) {
  const buttons = [
    { label: 'Go', className: 'btn btn-primary', onClick: () => sendCommand(listing.id, 'go') },
    { label: 'Go Live', className: 'btn btn-ok', onClick: () => sendCommand(listing.id, 'go live') },
    { label: 'Go Draft', className: 'btn btn-secondary', onClick: () => sendCommand(listing.id, 'go draft') },
    { label: 'Update', className: 'btn btn-secondary', onClick: () => sendCommand(listing.id, 'update') },
    { label: 'Drop', className: 'btn btn-secondary', onClick: () => openDropModal(listing) },
    { label: 'Retry', className: 'btn btn-warn', onClick: () => sendCommand(listing.id, 'retry') },
    { label: 'Sold', className: 'btn btn-secondary', onClick: () => openSiteActionModal(listing, 'sold') },
    { label: 'Delist', className: 'btn btn-danger', onClick: () => openSiteActionModal(listing, 'delist') },
    { label: 'Cancel', className: 'btn btn-danger', onClick: () => sendCommand(listing.id, 'cancel') },
  ];

  return el('section', { className: 'card stack-sm' }, [
    el('div', { className: 'card-header' }, [el('h3', { text: 'Actions' })]),
    el(
      'div',
      { className: 'action-grid' },
      buttons.map((b) => el('button', { type: 'button', className: b.className, text: b.label, onClick: b.onClick })),
    ),
  ]);
}

function renderPhotosCard(listing) {
  const addInput = el('input', {
    type: 'file',
    accept: 'image/*',
    multiple: true,
    className: 'hidden',
    onChange: async (event) => {
      const files = Array.from(event.target.files || []);
      event.target.value = '';
      if (files.length === 0) return;
      const fd = new FormData();
      for (const file of files) fd.append('photos', file, file.name);
      try {
        showToast(`Uploading ${files.length} photo${files.length === 1 ? '' : 's'}…`);
        await api(`/api/listings/${encodeURIComponent(listing.id)}/photos`, { method: 'POST', body: fd });
        showToast('Photos added.', 'ok');
      } catch (error) {
        showToast(error.message, 'error');
      }
    },
  });

  const grid = el('div', { className: 'photo-grid' });
  for (const photo of listing.photos) {
    grid.append(
      el('div', { className: 'photo-tile' }, [
        el('div', { className: 'photo-tile-img-wrap' }, [
          el('img', {
            src: photo.url,
            alt: photo.filename,
            loading: 'lazy',
            onClick: () => openLightbox(photo.url, `${photo.index}. ${photo.filename}`),
          }),
          el('span', {
            className: `photo-badge${photo.index === 1 ? ' cover' : ''}`,
            text: photo.index === 1 ? '1 Cover' : String(photo.index),
          }),
        ]),
        el('div', { className: 'photo-tile-actions' }, [
          photo.index > 1
            ? el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-xs',
                text: 'Cover',
                onClick: () => sendCommand(listing.id, `cover ${photo.index}`),
              })
            : null,
          listing.photos.length > 1
            ? el('button', {
                type: 'button',
                className: 'btn btn-danger btn-xs',
                text: 'Remove',
                onClick: () => sendCommand(listing.id, `remove photo ${photo.index}`),
              })
            : null,
        ]),
      ]),
    );
  }

  return el('section', { className: 'card stack-sm' }, [
    el('div', { className: 'card-header' }, [
      el('h3', { text: `Photos (${listing.photos.length})` }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: '+ Add Photos',
        onClick: () => addInput.click(),
      }),
    ]),
    addInput,
    listing.photos.length > 0 ? grid : el('p', { className: 'muted', text: 'No photos saved yet.' }),
  ]);
}

function renderDraftEditorCard(listing) {
  const draft = listing.draft;
  const markDirty = () => {
    state.draftDirty = true;
  };

  const titleCount = el('span', { text: `${draft.title.length}/80` });
  const titleInput = el('input', {
    type: 'text',
    maxlength: 80,
    value: draft.title,
    required: true,
    onInput: () => {
      markDirty();
      titleCount.textContent = `${titleInput.value.length}/80`;
    },
  });

  const priceInput = el('input', {
    type: 'number',
    step: '0.01',
    min: '0.01',
    inputmode: 'decimal',
    value: String(draft.price),
    required: true,
    onInput: markDirty,
  });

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

  const flawsInput = el('input', {
    type: 'text',
    value: draft.flaws || '',
    placeholder: 'None',
    onInput: markDirty,
  });

  const descInput = el('textarea', {
    required: true,
    onInput: markDirty,
  });
  descInput.value = draft.description;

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
    const platformPrices = {};
    for (const [platform, input] of sitePriceInputs) {
      const raw = input.value.trim();
      platformPrices[platform] = raw === '' ? null : Number(raw);
    }
    const payload = {
      title: titleInput.value,
      price: Number(priceInput.value),
      platformPrices,
      condition: conditionSelect.value,
      shippingTier: shippingSelect.value,
      brand: brandInput.value,
      categoryHint: categoryInput.value,
      flaws: flawsInput.value,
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

  return el(
    'form',
    {
      className: 'card stack',
      onSubmit: (event) => {
        event.preventDefault();
        void saveDraft(false);
      },
    },
    [
      el('div', { className: 'card-header' }, [el('h3', { text: 'Draft Details' })]),
      staleBanner,
      el('label', { className: 'field' }, [el('span', {}, ['Title', titleCount]), titleInput]),
      el('div', { className: 'grid-2' }, [
        el('label', { className: 'field' }, [el('span', { text: 'Base price ($)' }), priceInput]),
        el('label', { className: 'field' }, [el('span', { text: 'Condition' }), conditionSelect]),
      ]),
      listing.trackedPlatforms.length > 0 ? sitePriceGrid : null,
      el('div', { className: 'grid-2' }, [
        el('label', { className: 'field' }, [el('span', { text: 'Brand' }), brandInput]),
        el('label', { className: 'field' }, [el('span', { text: 'Shipping tier' }), shippingSelect]),
      ]),
      el('label', { className: 'field' }, [el('span', { text: 'Category' }), categoryInput]),
      el('label', { className: 'field' }, [el('span', { text: 'Flaws' }), flawsInput]),
      el('label', { className: 'field' }, [el('span', { text: 'Description' }), descInput]),
      el('div', { className: 'row' }, [
        el('button', { type: 'submit', className: 'btn btn-primary', style: 'flex:1', text: 'Save Draft' }),
        hasLiveOrDraft
          ? el('button', {
              type: 'button',
              className: 'btn btn-secondary',
              style: 'flex:1',
              text: 'Save & Update',
              onClick: () => void saveDraft(true),
            })
          : null,
      ]),
    ],
  );
}

function renderCommandCard(listing) {
  const input = el('input', {
    type: 'text',
    placeholder: 'AI edit or command (e.g. "drop 10%", "mention original box")',
  });
  const submit = el('button', { type: 'submit', className: 'btn btn-primary', text: 'Send' });

  return el('section', { className: 'card stack-sm' }, [
    el('div', { className: 'card-header' }, [el('h3', { text: 'Command / AI Edit' })]),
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
  ]);
}

function renderActivityCard(listingId) {
  const container = el('div', { id: 'activity-list', className: 'activity-list' });
  populateActivityList(container, listingId);
  return el('section', { className: 'card stack-sm' }, [
    el('div', { className: 'card-header' }, [
      el('h3', { text: listingId ? 'Thread & Activity Log' : 'Recent Activity & Alerts' }),
    ]),
    container,
  ]);
}

function populateActivityList(container, listingId) {
  const listing = listingId ? state.listings.find((l) => l.id === listingId) : null;
  const entries = listingId
    ? state.activity.filter((e) => e.listingId === listingId || (listing && e.threadTs === listing.threadTs))
    : [...state.activity].reverse();

  if (entries.length === 0) {
    container.replaceChildren(el('p', { className: 'muted', text: 'No messages yet.' }));
    return;
  }

  const nodes = entries.map((entry) => {
    const itemListing = !listingId && entry.listingId ? state.listings.find((l) => l.id === entry.listingId) : null;
    const item = el('div', { className: `activity-item ${entry.role}` }, [
      el('div', { className: 'activity-meta' }, [
        el('span', { text: entry.role === 'user' ? 'You' : 'Crosslister' }),
        el('span', { text: formatTime(entry.at) }),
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
          openModal('Drop Price', renderForm());
        },
      }),
      el('button', {
        type: 'button',
        className: `chip${unit === '%' ? ' selected' : ''}`,
        text: 'Percent (%)',
        onClick: () => {
          unit = '%';
          openModal('Drop Price', renderForm());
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
          openModal('Drop Price', renderForm());
        },
      }),
      ...listing.trackedPlatforms.map((p) =>
        el('button', {
          type: 'button',
          className: `chip${target === p ? ' selected' : ''}`,
          text: platformName(p),
          onClick: () => {
            target = p;
            openModal('Drop Price', renderForm());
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
          el('button', { type: 'submit', className: 'btn btn-primary', style: 'flex:1', text: 'Drop Draft Price' }),
          hasOnSite
            ? el('button', {
                type: 'button',
                className: 'btn btn-ok',
                style: 'flex:1',
                text: 'Drop & Update Sites',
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

  openModal('Drop Price', renderForm());
}

function openSiteActionModal(listing, action) {
  const verb = action === 'sold' ? 'Sold' : 'Delist';
  const stack = el('div', { className: 'stack-sm' }, [
    el('p', {
      className: 'muted',
      text:
        action === 'sold'
          ? 'Pick where it sold to take it off the other site(s), or mark sold everywhere.'
          : 'Take this listing down from all sites or one specific site.',
    }),
    ...listing.trackedPlatforms.map((p) =>
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-block',
        text: `${verb} on ${platformName(p)}`,
        onClick: async () => {
          closeModal();
          await sendCommand(listing.id, `${action} ${p}`);
        },
      }),
    ),
    el('button', {
      type: 'button',
      className: action === 'delist' ? 'btn btn-danger btn-block' : 'btn btn-primary btn-block',
      text: `${verb} Everywhere`,
      onClick: async () => {
        closeModal();
        await sendCommand(listing.id, action);
      },
    }),
  ]);
  openModal(verb, stack);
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
      el('p', { className: 'muted', text: `If you published the ${platformName(platform)} draft yourself, mark it live to start watching for sales.` }),
      el('label', { className: 'field' }, [el('span', { text: 'Listing URL (optional)' }), urlInput]),
      el('button', { type: 'submit', className: 'btn btn-ok btn-block', text: `Mark ${platformName(platform)} Live` }),
    ],
  );
  openModal(`Mark ${platformName(platform)} Live`, form);
}

// ---- Top-level Event Handlers & Boot ------------------------------------------------------------

navHome.addEventListener('click', () => navigate('#/'));
btnNew.addEventListener('click', () => navigate('#/new'));

btnCheckSales.addEventListener('click', async () => {
  btnCheckSales.disabled = true;
  try {
    await api('/api/sales/check', { method: 'POST' });
    showToast('Sale check started.', 'ok');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    btnCheckSales.disabled = false;
  }
});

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

window.addEventListener('hashchange', () => render());

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.authenticated) {
    if (!state.eventSource || state.eventSource.readyState === EventSource.CLOSED) {
      connectSse();
    }
  }
});

async function startAuthenticatedSession() {
  const snapshot = await api('/api/state');
  state.authenticated = true;
  loginView.classList.add('hidden');
  appView.classList.remove('hidden');
  applySnapshot(snapshot);
  connectSse();
}

async function boot() {
  try {
    const auth = await api('/api/auth/status');
    state.authRequired = auth.authRequired;
    if (auth.authRequired && !auth.authenticated) {
      handleUnauthorized();
      return;
    }
    await startAuthenticatedSession();
  } catch (error) {
    showToast(error.message || 'Could not reach server.', 'error', 6000);
  }
}

void boot();
