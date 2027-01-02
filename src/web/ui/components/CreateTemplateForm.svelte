<script lang="ts">
  import { untrack } from 'svelte';
  import {
    formatDraftPrices,
    formatPrice,
    isCroppablePhotoName,
    parseQuantityValue,
    parseShippingValues,
    shippingTierForWeight,
    stageLabel,
    statusPillClass,
  } from '../lib/format.ts';
  import { matchesListingSearch } from '../lib/search.ts';
  import type { Platform, ShippingInputValues, WebListing, WebPhoto } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { createState } from '../state/create.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import Icon from './Icon.svelte';
  import ShippingInputs from './ShippingInputs.svelte';
  import SiteChecklist from './SiteChecklist.svelte';

  let submitting = $state(false);
  let videoFileInput = $state<HTMLInputElement | null>(null);
  let titleInputEl = $state<HTMLTextAreaElement | null>(null);

  const getPlatformName = (id: Platform) => appState.platformName(id);
  const allSites = $derived(appState.orderedAllPlatforms());
  const maxPhotos = $derived(appState.maxPhotosLimit());
  const maxVideos = $derived(appState.maxVideosLimit());

  const source = $derived(
    createState.templateSourceId
      ? appState.listings.find((l) => l.id === createState.templateSourceId && l.draft) ?? null
      : null,
  );

  // Picker data
  const eligible = $derived(appState.listings.filter((l) => Boolean(l.draft)));
  const openCount = $derived(eligible.filter((l) => l.open).length);
  const soldCount = $derived(eligible.filter((l) => l.status === 'sold').length);
  const pickerMatches = $derived.by(() => {
    const base =
      createState.templateFilter === 'open'
        ? eligible.filter((l) => l.open)
        : createState.templateFilter === 'sold'
          ? eligible.filter((l) => l.status === 'sold')
          : eligible;
    const query = createState.templateSearchQuery.trim();
    return query ? base.filter((l) => matchesListingSearch(l, query, getPlatformName)) : base;
  });

  // Template editor deriveds
  const keptPhotos = $derived.by<WebPhoto[]>(() => {
    if (!source) return [];
    const byName = new Map(source.photos.map((p) => [p.filename, p]));
    return createState.templateKeepPhotos
      .map((name) => byName.get(name))
      .filter((p): p is WebPhoto => Boolean(p));
  });

  const totalPhotoCount = $derived(keptPhotos.length + createState.templateNewFiles.length);
  const remainingPhotoSlots = $derived(Math.max(0, maxPhotos - totalPhotoCount));
  const selectedSites = $derived<Platform[]>(
    createState.templatePlatforms ??
      (source && source.trackedPlatforms.length > 0
        ? [...source.trackedPlatforms]
        : [...(appState.config?.platforms ?? allSites)]),
  );
  const chosenList = $derived(allSites.filter((id) => selectedSites.includes(id)));
  const showQuantity = $derived(chosenList.includes('ebay'));
  const basePriceDisplay = $derived(
    Number(createState.templateForm?.price) > 0
      ? formatPrice(Number(createState.templateForm?.price))
      : 'base',
  );

  const submitLabel = $derived.by(() => {
    if (submitting) return 'Creating…';
    if (totalPhotoCount === 0) return 'Keep or add at least one photo';
    if (chosenList.length === 0) return 'Select at least one site';
    const photosPart = `${totalPhotoCount} photo${totalPhotoCount === 1 ? '' : 's'}`;
    const sitesPart =
      chosenList.length === 1 ? appState.platformName(chosenList[0]!) : `${chosenList.length} sites`;
    return `Create Listing (${photosPart} · ${sitesPart})`;
  });

  let lastResizedSourceId: string | null = null;

  $effect(() => {
    const currentSource = source;
    const currentSourceId = currentSource?.id ?? null;
    untrack(() => {
      if (currentSource && !createState.templateForm) {
        createState.selectTemplateListing(currentSource, appState.config?.platforms ?? allSites);
      }
      if (!currentSource && createState.templateSourceId) {
        const hadForm = Boolean(createState.templateForm);
        createState.clearTemplateState();
        if (location.hash.startsWith('#/new?')) {
          history.replaceState(null, '', '#/new');
          appState.route = { name: 'new', templateId: null };
        }
        if (hadForm) {
          overlays.showToast('The template listing was removed.', 'error', 5000);
        }
      }
      if (currentSource && createState.templateForm && lastResizedSourceId !== currentSourceId) {
        lastResizedSourceId = currentSourceId;
        requestAnimationFrame(autoResizeTitle);
      }
      if (!currentSource) {
        lastResizedSourceId = null;
      }
    });
  });

  function autoResizeTitle() {
    if (!titleInputEl || titleInputEl.scrollHeight === 0) return;
    titleInputEl.style.height = 'auto';
    titleInputEl.style.height = `${Math.max(44, titleInputEl.scrollHeight)}px`;
  }

  function handleTitleInput(event: Event) {
    if (!createState.templateForm) return;
    const target = event.currentTarget as HTMLTextAreaElement;
    if (/[\r\n]/.test(target.value)) {
      const start = target.selectionStart;
      const next = target.value.replace(/[\r\n]+/g, ' ');
      const diff = target.value.length - next.length;
      target.value = next;
      if (typeof start === 'number') {
        const pos = Math.max(0, start - diff);
        target.setSelectionRange(pos, pos);
      }
    }
    createState.templateForm.title = target.value;
    autoResizeTitle();
  }

  function pickSource(listing: WebListing) {
    createState.selectTemplateListing(listing, appState.config?.platforms ?? allSites);
    history.replaceState(null, '', `#/new?template=${encodeURIComponent(listing.id)}`);
    appState.route = { name: 'new', templateId: listing.id };
  }

  function changeSource() {
    createState.clearTemplateState();
    if (location.hash.startsWith('#/new?')) {
      history.replaceState(null, '', '#/new');
      appState.route = { name: 'new', templateId: null };
    }
  }

  function handleNewPhotos(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    createState.addFilesToSelection(input.files, createState.templateNewFiles, maxPhotos, keptPhotos.length);
    input.value = '';
  }

  function handleNewVideos(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    createState.addVideosToSelection(input.files, createState.templateNewVideos, maxVideos);
    input.value = '';
  }

  function openCamera(initialMode: 'photo' | 'video') {
    overlays.openMultiShotCamera({
      existingCount: totalPhotoCount,
      existingVideoCount: createState.templateNewVideos.length,
      maxPhotos,
      maxVideos,
      allowVideo: true,
      initialMode,
      onDone: (files) =>
        createState.addCapturedMediaToTemplate(files, maxPhotos, maxVideos, keptPhotos.length),
    });
  }

  function openKeptLightbox(index: number) {
    overlays.openLightbox(
      keptPhotos.map((p, i) => ({
        url: p.url,
        caption: `${i + 1}. ${p.filename} (from template)`,
        alt: p.filename,
      })),
      index,
    );
  }

  function openNewLightbox(index: number) {
    overlays.openLightbox(
      createState.templateNewFiles.map((f, i) => ({
        url: f.previewUrl,
        caption: `${keptPhotos.length + i + 1}. ${f.file.name}`,
        alt: f.file.name,
        ...(isCroppablePhotoName(f.file.name)
          ? {
              onCrop: (idx: number) =>
                appState.cropLocalPhoto(f, `${keptPhotos.length + i + 1}. ${f.file.name}`, idx),
            }
          : {}),
      })),
      index,
    );
  }

  function handleShippingChange(field: keyof ShippingInputValues, values: ShippingInputValues) {
    if (!createState.templateForm) return;
    if (field === 'weightLbs' || field === 'weightOz') {
      const tier = shippingTierForWeight(values.weightLbs, values.weightOz);
      if (tier) createState.templateForm.shippingTier = tier;
    }
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (!source || !createState.templateForm || submitting) return;
    if (totalPhotoCount === 0) {
      overlays.showToast('Keep at least one template photo or add a new photo.', 'error');
      return;
    }
    if (chosenList.length === 0) {
      overlays.showToast('Select at least one site to list on.', 'error');
      return;
    }
    const shipping = parseShippingValues(createState.templateForm.shipping);
    if (shipping.error) {
      overlays.showToast(shipping.error, 'error');
      return;
    }
    const quantityResult = showQuantity
      ? parseQuantityValue(createState.templateForm.quantity)
      : { quantity: null };
    if (quantityResult.error) {
      overlays.showToast(quantityResult.error, 'error');
      return;
    }

    const platformPrices: Record<string, number | null> = {};
    for (const platform of allSites) {
      const raw = chosenList.includes(platform)
        ? (createState.templateForm.platformPrices[platform] ?? '').trim()
        : '';
      platformPrices[platform] = raw === '' ? null : Number(raw);
    }

    const draftPayload = {
      title: createState.templateForm.title,
      price: Number(createState.templateForm.price),
      platformPrices,
      quantity: showQuantity ? (quantityResult.quantity ?? 1) : 1,
      condition: createState.templateForm.condition,
      shippingTier: createState.templateForm.shippingTier,
      weight: shipping.weight,
      dimensions: shipping.dimensions,
      brand: createState.templateForm.brand,
      categoryHint: createState.templateForm.categoryHint,
      flaws: '',
      description: createState.templateForm.description,
    };

    submitting = true;
    try {
      const validKeepNames = keptPhotos.map((p) => p.filename);
      const fd = new FormData();
      fd.append('keepPhotos', JSON.stringify(validKeepNames));
      fd.append('platforms', chosenList.join(','));
      fd.append('draft', JSON.stringify(draftPayload));
      for (const item of createState.templateNewFiles) fd.append('photos', item.file, item.file.name);
      for (const item of createState.templateNewVideos) fd.append('videos', item.file, item.file.name);
      const res = await appState.api<{ listing: WebListing }>(
        `/api/listings/${encodeURIComponent(source.id)}/template`,
        { method: 'POST', body: fd },
      );
      appState.upsertSingleListing(res.listing);
      appState.navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
      createState.clearTemplateState();
      overlays.showToast('Listing created from template! Ready to publish.', 'ok');
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Could not create listing.', 'error');
    } finally {
      submitting = false;
    }
  }
</script>

{#if !source || !createState.templateForm}
  <div class="card stack">
    <div class="stack-sm">
      <strong>Choose a Template Listing</strong>
      <span class="muted">
        Pick any open or sold listing to pre-fill a new listing with its details and photos.
      </span>
    </div>

    <div class="template-filter-row">
      <button
        type="button"
        class={['btn', 'btn-xs', createState.templateFilter === 'all' ? 'btn-primary' : 'btn-secondary']}
        onclick={() => (createState.templateFilter = 'all')}
      >All ({eligible.length})</button>
      <button
        type="button"
        class={['btn', 'btn-xs', createState.templateFilter === 'open' ? 'btn-primary' : 'btn-secondary']}
        onclick={() => (createState.templateFilter = 'open')}
      >Open ({openCount})</button>
      <button
        type="button"
        class={['btn', 'btn-xs', createState.templateFilter === 'sold' ? 'btn-primary' : 'btn-secondary']}
        onclick={() => (createState.templateFilter = 'sold')}
      >Sold ({soldCount})</button>
    </div>

    <input
      type="search"
      class="search-input template-search-box"
      placeholder="Search open or sold listings…"
      bind:value={createState.templateSearchQuery}
      aria-label="Search template listings"
    />

    <div class="template-picker-list">
      {#if eligible.length === 0}
        <div class="empty-state">
          <p class="muted">No listings with a draft yet. Create a listing from photos or a link first.</p>
        </div>
      {:else if pickerMatches.length === 0}
        <div class="empty-state">
          <p class="muted">No matching listings found.</p>
        </div>
      {:else}
        {#each pickerMatches as listing (listing.id)}
          {const thumb = $derived(listing.photos[0])}
          {const title = $derived(listing.draft?.title || 'Untitled item')}
          {const priceText = $derived(listing.draft
            ? formatDraftPrices(listing.draft, listing.trackedPlatforms, getPlatformName)
            : '')}
          {const metaParts = $derived([
            priceText,
            `${listing.photos.length} photo${listing.photos.length === 1 ? '' : 's'}`,
            listing.draft?.condition || '',
          ].filter(Boolean))}
          <button type="button" class="template-picker-item" onclick={() => pickSource(listing)}>
            {#if thumb}
              <img
                class="template-picker-thumb"
                src={thumb.thumbUrl || thumb.url}
                alt=""
                loading="lazy"
                decoding="sync"
              />
            {:else}
              <div class="template-picker-thumb placeholder">{'No\nimg'}</div>
            {/if}
            <div class="template-picker-body">
              <div class="template-picker-top">
                <span class="template-picker-title">{title}</span>
                <span class={`pill ${statusPillClass(listing.stage)}`}>{stageLabel(listing.stage)}</span>
              </div>
              <div class="template-picker-meta muted">{metaParts.join(' · ')}</div>
            </div>
          </button>
        {/each}
      {/if}
    </div>
  </div>
{:else}
  {const sourceThumb = $derived(source.photos[0])}
  <form class="card stack" onsubmit={handleSubmit}>
    <div class="template-source-banner">
      {#if sourceThumb}
        <img
          class="template-picker-thumb"
          src={sourceThumb.thumbUrl || sourceThumb.url}
          alt=""
          decoding="sync"
        />
      {:else}
        <div class="template-picker-thumb placeholder">{'No\nimg'}</div>
      {/if}
      <div class="template-source-info">
        <div class="row" style="gap:6px">
          <span class="muted" style="font-size:12px;font-weight:600">Using template</span>
          <span class={`pill ${statusPillClass(source.stage)}`}>{stageLabel(source.stage)}</span>
        </div>
        <strong class="template-source-title">{source.draft?.title}</strong>
      </div>
      <button type="button" class="btn btn-secondary btn-xs" onclick={changeSource}>Change</button>
    </div>

    <div class="stack-sm">
      <div class="row-between">
        <strong style="font-size:14px">Photos ({totalPhotoCount})</strong>
        {#if (source.photos.length > 0 && keptPhotos.length < source.photos.length) || keptPhotos.length > 0}
          <div class="row" style="gap:6px">
            {#if source.photos.length > 0 && keptPhotos.length < source.photos.length}
              <button
                type="button"
                class="btn btn-secondary btn-xs"
                onclick={() => (createState.templateKeepPhotos = source.photos.map((p) => p.filename))}
              >Restore all ({source.photos.length})</button>
            {/if}
            {#if keptPhotos.length > 0}
              <button
                type="button"
                class="btn btn-ghost btn-xs"
                onclick={() => (createState.templateKeepPhotos = [])}
              >Clear template photos</button>
            {/if}
          </div>
        {/if}
      </div>

      <span class="muted" style="font-size:12px">
        {#if keptPhotos.length > 0}
          {keptPhotos.length} copied from template{createState.templateNewFiles.length > 0
            ? ` · ${createState.templateNewFiles.length} new`
            : ''}. Remove any you want to replace.
        {:else if createState.templateNewFiles.length > 0}
          Using {createState.templateNewFiles.length} new photo{createState.templateNewFiles.length === 1 ? '' : 's'} (no template photos kept).
        {:else}
          Keep at least one template photo or add new photos below.
        {/if}
      </span>

      {#if keptPhotos.length > 0}
        <div class="photo-grid">
          {#each keptPhotos as photo, index (photo.filename)}
            <div class="photo-tile">
              <div class="photo-tile-img-wrap">
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
                <img
                  src={photo.thumbUrl || photo.url}
                  alt={photo.filename}
                  decoding="sync"
                  onclick={() => openKeptLightbox(index)}
                />
                <span class={['photo-badge', index === 0 && 'cover']}>
                  {index === 0 ? '1 Cover' : String(index + 1)}
                </span>
              </div>
              <div class="photo-tile-actions">
                {#if index > 0}
                  <button
                    type="button"
                    class="btn btn-secondary btn-xs"
                    onclick={() => {
                      const next = [...createState.templateKeepPhotos];
                      const idx = next.indexOf(photo.filename);
                      if (idx > 0) {
                        const [picked] = next.splice(idx, 1);
                        if (picked) next.unshift(picked);
                        createState.templateKeepPhotos = next;
                      }
                    }}
                  >Cover</button>
                {/if}
                <button
                  type="button"
                  class="btn btn-danger btn-xs"
                  onclick={() => {
                    createState.templateKeepPhotos = createState.templateKeepPhotos.filter(
                      (name) => name !== photo.filename,
                    );
                  }}
                >Remove</button>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      {#if remainingPhotoSlots > 0}
        <div class="photo-picker-grid">
          <button type="button" class="picker-tile primary" onclick={() => openCamera('photo')}>
            <Icon kind="camera" class="picker-icon" size={26} />
            <strong>Take New Photos</strong>
            <span class="muted">Snap multiple · video ok</span>
          </button>
          <label class="picker-tile">
            <input type="file" accept="image/*" multiple onchange={handleNewPhotos} />
            <Icon kind="library" class="picker-icon" size={26} />
            <strong>Add from Library</strong>
            <span class="muted">Pick multiple · HEIC ok</span>
          </label>
        </div>
      {/if}

      {#if createState.templateNewFiles.length > 0}
        <div class="photo-grid">
          {#each createState.templateNewFiles as item, index (item.id)}
            {const overallIndex = $derived(keptPhotos.length + index)}
            <div class="photo-tile">
              <div class="photo-tile-img-wrap">
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
                <img
                  src={item.previewUrl}
                  alt={item.file.name}
                  decoding="sync"
                  onclick={() => openNewLightbox(index)}
                />
                <span class={['photo-badge', overallIndex === 0 && 'cover']}>
                  {overallIndex === 0 ? '1 Cover' : String(overallIndex + 1)}
                </span>
                {#if isCroppablePhotoName(item.file.name)}
                  <button
                    type="button"
                    class="photo-crop-btn"
                    title="Crop photo"
                    aria-label={`Crop photo ${overallIndex + 1}`}
                    onclick={(event) => {
                      event.stopPropagation();
                      appState.cropLocalPhoto(item, `${overallIndex + 1}. ${item.file.name}`);
                    }}
                  >
                    <Icon kind="crop" class="photo-crop-icon" size={15} />
                  </button>
                {/if}
              </div>
              <div class="photo-tile-actions">
                {#if index > 0}
                  <button
                    type="button"
                    class="btn btn-secondary btn-xs"
                    onclick={() => {
                      const [picked] = createState.templateNewFiles.splice(index, 1);
                      if (picked) createState.templateNewFiles.unshift(picked);
                    }}
                  >First New</button>
                {/if}
                <button
                  type="button"
                  class="btn btn-danger btn-xs"
                  onclick={() => {
                    const [removed] = createState.templateNewFiles.splice(index, 1);
                    if (removed) URL.revokeObjectURL(removed.previewUrl);
                  }}
                >Remove</button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="video-section stack-sm">
      <span class="muted">
        {createState.templateNewVideos.length > 0
          ? `Videos (${createState.templateNewVideos.length} of ${maxVideos})`
          : 'Optional: add videos'}
      </span>
      <div class="video-actions-grid">
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          disabled={createState.templateNewVideos.length >= maxVideos}
          onclick={() => openCamera('video')}
        >
          <Icon kind="video" class="btn-inline-icon" size={15} />
          <span>Record Video</span>
        </button>
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          disabled={createState.templateNewVideos.length >= maxVideos}
          onclick={() => videoFileInput?.click()}
        >+ Video Library</button>
      </div>
      <input
        bind:this={videoFileInput}
        type="file"
        accept="video/*"
        multiple
        class="hidden"
        onchange={handleNewVideos}
      />
      {#if createState.templateNewVideos.length > 0}
        <div class="video-grid">
          {#each createState.templateNewVideos as item, index (item.id)}
            <div class="video-tile">
              <div class="video-tile-media">
                <!-- svelte-ignore a11y_media_has_caption -->
                <video src={item.previewUrl} controls playsinline preload="metadata"></video>
              </div>
              <div class="video-tile-footer">
                <span class="video-tile-name" title={item.file.name}>{item.file.name}</span>
                <button
                  type="button"
                  class="btn btn-danger btn-xs"
                  onclick={() => {
                    const [removed] = createState.templateNewVideos.splice(index, 1);
                    if (removed) URL.revokeObjectURL(removed.previewUrl);
                  }}
                >Remove</button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="stack-sm">
      <span class="muted">Sites to list on</span>
      <SiteChecklist
        platforms={allSites}
        selected={selectedSites}
        onchange={(next) => (createState.templatePlatforms = next)}
        metaForPlatform={(id) => {
          const spec = appState.platformSpec(id);
          return spec ? `Up to ${spec.maxPhotos} photos` : null;
        }}
      />
    </div>

    <label class="field">
      <span>Title <span>{createState.templateForm.title.length}/80</span></span>
      <textarea
        bind:this={titleInputEl}
        class="title-textarea"
        rows="2"
        maxlength="80"
        required
        value={createState.templateForm.title}
        onkeydown={(event) => {
          if (event.key === 'Enter') event.preventDefault();
        }}
        oninput={handleTitleInput}
      ></textarea>
    </label>

    <div class="grid-2">
      <label class="field">
        <span>Base price ($)</span>
        <input
          type="number"
          step="0.01"
          min="0.01"
          inputmode="decimal"
          required
          value={createState.templateForm.price}
          oninput={(event) => {
            if (createState.templateForm) {
              createState.templateForm.price = event.currentTarget.value;
            }
          }}
        />
      </label>
      <label class="field">
        <span>Condition</span>
        <select bind:value={createState.templateForm.condition}>
          {#each appState.config?.conditions ?? [] as c (c)}
            <option value={c}>{c}</option>
          {/each}
        </select>
      </label>
    </div>

    {#if showQuantity}
      <label class="field">
        <span>Quantity (eBay only)</span>
        <input
          type="number"
          min="1"
          max="9999"
          step="1"
          inputmode="numeric"
          placeholder="1"
          value={createState.templateForm.quantity}
          oninput={(event) => {
            if (createState.templateForm) {
              createState.templateForm.quantity = event.currentTarget.value;
            }
          }}
        />
      </label>
    {/if}

    {#if chosenList.length > 0}
      <div class="grid-2">
        {#each chosenList as platform (platform)}
          <label class="field">
            <span>{appState.platformName(platform)} price ($)</span>
            <input
              type="number"
              step="0.01"
              min="0.01"
              inputmode="decimal"
              placeholder={`Same (${basePriceDisplay})`}
              value={createState.templateForm.platformPrices[platform] ?? ''}
              oninput={(event) => {
                if (createState.templateForm) {
                  createState.templateForm.platformPrices[platform] = (event.currentTarget as HTMLInputElement).value;
                }
              }}
            />
          </label>
        {/each}
      </div>
    {/if}

    <div class="grid-2">
      <label class="field">
        <span>Brand</span>
        <input type="text" placeholder="Optional" bind:value={createState.templateForm.brand} />
      </label>
      <label class="field">
        <span>Shipping tier</span>
        <select bind:value={createState.templateForm.shippingTier}>
          {#each appState.config?.shippingTiers ?? [] as tier (tier)}
            <option value={tier}>{tier}</option>
          {/each}
        </select>
      </label>
    </div>

    <ShippingInputs bind:values={createState.templateForm.shipping} onfieldchange={handleShippingChange} />

    <label class="field">
      <span>Category</span>
      <input type="text" required bind:value={createState.templateForm.categoryHint} />
    </label>

    <label class="field">
      <span>Description</span>
      <textarea
        placeholder="Optional (skipped when saving drafts)"
        bind:value={createState.templateForm.description}
      ></textarea>
    </label>

    <button
      type="submit"
      class="btn btn-primary btn-block"
      disabled={submitting || totalPhotoCount === 0 || chosenList.length === 0}
    >{submitLabel}</button>
  </form>
{/if}

<style>
  .template-filter-row {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }

  .template-search-box {
    border: 1px solid var(--border);
    background: var(--surface-alt);
    padding: 10px 12px;
  }

  .template-picker-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: 440px;
    overflow-y: auto;
  }

  .template-picker-item {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 10px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface-alt);
    text-align: left;
    cursor: pointer;
    transition: border-color 140ms ease, background-color 140ms ease;
  }

  .template-picker-item:hover,
  .template-picker-item:focus-visible {
    border-color: var(--accent);
    background: var(--accent-soft);
    outline: none;
  }

  .template-picker-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .template-picker-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }

  .template-picker-title {
    font-weight: 600;
    font-size: 14px;
    line-height: 1.3;
    overflow: hidden;
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    word-break: break-word;
  }

  .template-picker-meta {
    font-size: 12.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .template-source-banner {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface-alt);
  }

  .template-source-info {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .template-source-title {
    font-size: 14px;
    line-height: 1.3;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
