<script lang="ts">
  import {
    detectSourcePlatformFromText,
    isCroppablePhotoName,
    parseQuantityValue,
    parseShippingValues,
  } from '../lib/format.ts';
  import { focusPhotoDragHandle, photoGridReorder } from '../lib/reorder.ts';
  import type { Platform, PublishMode, WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { createState } from '../state/create.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import Icon from './Icon.svelte';
  import PhotoReorderBar from './PhotoReorderBar.svelte';
  import ShippingInputs from './ShippingInputs.svelte';
  import SiteChecklist from './SiteChecklist.svelte';

  let submitting = $state(false);
  let reorderEnabled = $state(false);
  let gridEl = $state<HTMLDivElement | null>(null);

  const allSites = $derived(appState.orderedAllPlatforms());
  const detectedSource = $derived(detectSourcePlatformFromText(createState.createLinkText));
  const disabledIds = $derived<Platform[]>(detectedSource ? [detectedSource] : []);
  const selectedTargets = $derived.by<Platform[]>(() => {
    const base =
      createState.createLinkTargets ??
      (appState.config?.platforms ?? allSites);
    return detectedSource ? base.filter((id) => id !== detectedSource) : [...base];
  });
  const chosen = $derived(allSites.filter((id) => id !== detectedSource && selectedTargets.includes(id)));
  const effectiveMode = $derived<PublishMode>(
    createState.createLinkMode === 'default'
      ? (appState.config?.publishMode ?? 'draft')
      : createState.createLinkMode,
  );
  const maxPhotos = $derived(appState.maxPhotosLimit());
  const showReorderExtra = $derived(createState.createLinkFiles.length > 1);
  const canReorderExtra = $derived(showReorderExtra && reorderEnabled);

  const submitLabel = $derived.by(() => {
    if (submitting) return 'Starting import…';
    if (chosen.length === 0) return 'Select at least one target site';
    const sitesText = chosen.length === 1 ? appState.platformName(chosen[0]!) : `${chosen.length} sites`;
    return createState.createLinkReview
      ? `Import & Review (${sitesText})`
      : `Import & Cross-list to ${sitesText}`;
  });

  function handleLinkInput() {
    const nextSource = detectSourcePlatformFromText(createState.createLinkText);
    if (!createState.createLinkTargetsTouched) {
      const defaults = (appState.config?.platforms ?? allSites).filter((id) => id !== nextSource);
      createState.createLinkTargets = defaults;
    } else if (nextSource && createState.createLinkTargets) {
      createState.createLinkTargets = createState.createLinkTargets.filter((id) => id !== nextSource);
    }
  }

  function handleExtraFiles(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    createState.addFilesToSelection(input.files, createState.createLinkFiles, maxPhotos);
    input.value = '';
  }

  function removeExtraPhoto(index: number) {
    const [removed] = createState.createLinkFiles.splice(index, 1);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    if (createState.createLinkFiles.length <= 1) reorderEnabled = false;
  }

  function openExtraLightbox(index: number) {
    overlays.openLightbox(
      createState.createLinkFiles.map((f, i) => ({
        url: f.previewUrl,
        caption: `Extra photo ${i + 1}`,
        alt: f.file.name,
        ...(isCroppablePhotoName(f.file.name)
          ? { onCrop: (idx: number) => appState.cropLocalPhoto(f, `Extra photo ${i + 1}`, idx) }
          : {}),
      })),
      index,
    );
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (submitting) return;
    const raw = createState.createLinkText.trim();
    if (!raw) {
      overlays.showToast('Paste a listing URL first.', 'error');
      return;
    }
    if (chosen.length === 0) {
      overlays.showToast('Select at least one target site.', 'error');
      return;
    }
    const shipping = parseShippingValues(createState.createLinkShipping);
    if (shipping.error) {
      overlays.showToast(shipping.error, 'error');
      return;
    }
    const quantityResult = chosen.includes('ebay')
      ? parseQuantityValue(createState.createLinkQuantity)
      : { quantity: null };
    if (quantityResult.error) {
      overlays.showToast(quantityResult.error, 'error');
      return;
    }

    submitting = true;
    try {
      let res: { listing: WebListing; duplicate?: boolean };
      if (createState.createLinkFiles.length > 0) {
        const fd = new FormData();
        fd.append('text', raw);
        fd.append('targets', chosen.join(','));
        fd.append('mode', effectiveMode);
        fd.append('review', String(createState.createLinkReview));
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
        for (const item of createState.createLinkFiles) fd.append('photos', item.file, item.file.name);
        res = await appState.api<{ listing: WebListing; duplicate?: boolean }>('/api/listings/import', {
          method: 'POST',
          body: fd,
        });
      } else {
        res = await appState.api<{ listing: WebListing; duplicate?: boolean }>('/api/listings/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: raw,
            targets: chosen,
            mode: effectiveMode,
            review: createState.createLinkReview,
            ...(quantityResult.quantity && quantityResult.quantity > 1
              ? { quantity: quantityResult.quantity }
              : {}),
            ...(shipping.weight ? { weight: shipping.weight } : {}),
            ...(shipping.dimensions ? { dimensions: shipping.dimensions } : {}),
          }),
        });
      }
      appState.upsertSingleListing(res.listing);
      createState.resetLinkForm();
      reorderEnabled = false;
      overlays.showToast(
        res.duplicate ? 'Already tracking this item — opened existing listing.' : 'Import queued!',
        'ok',
      );
      appState.navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Import failed.', 'error');
    } finally {
      submitting = false;
    }
  }
</script>

<form class="card stack" onsubmit={handleSubmit}>
  <label class="field">
    <span>Listing link &amp; optional edits</span>
    <textarea
      id="import-text"
      required
      bind:value={createState.createLinkText}
      oninput={handleLinkInput}
      placeholder='Paste an eBay, Mercari, or Etsy listing URL (you can also add edits like "price 40, shipping heavy")'
    ></textarea>
  </label>

  <div class="stack-sm">
    <span class="muted">
      {detectedSource
        ? `Sites to copy this ${appState.platformName(detectedSource)} listing to`
        : 'Sites to cross-list to'}
    </span>
    <SiteChecklist
      platforms={allSites}
      selected={selectedTargets}
      {disabledIds}
      disabledLabel="Source site"
      onchange={(next) => {
        createState.createLinkTargetsTouched = true;
        createState.createLinkTargets = next;
      }}
      metaForPlatform={(id, isDisabled) => {
        if (isDisabled) return 'Imported from here';
        const spec = appState.platformSpec(id);
        return spec ? `Up to ${spec.maxPhotos} photos` : null;
      }}
    />
  </div>

  <div class="stack-sm">
    <span class="muted">How to list on target sites</span>
    <div class="chip-row">
      {#each ['draft', 'live'] as const as mode (mode)}
        {const isDefault = $derived(appState.config?.publishMode === mode)}
        <button
          type="button"
          class={['chip', effectiveMode === mode && 'selected']}
          onclick={() => (createState.createLinkMode = mode)}
        >
          {`${mode === 'live' ? 'Publish Live' : 'Save as Draft'}${isDefault ? ' (Default)' : ''}`}
        </button>
      {/each}
    </div>
    <label class="inline-check">
      <input type="checkbox" class="site-checkbox" bind:checked={createState.createLinkReview} />
      <span class="inline-check-text">
        <strong>Review details before listing</strong>
        <span class="muted">Import the title, price, and photos first without publishing right away.</span>
      </span>
    </label>
  </div>

  {#if chosen.includes('ebay')}
    <label class="field">
      <span>Quantity (eBay only)</span>
      <input
        id="create-link-quantity"
        type="number"
        min="1"
        max="9999"
        step="1"
        inputmode="numeric"
        placeholder="1"
        value={createState.createLinkQuantity}
        oninput={(event) => (createState.createLinkQuantity = event.currentTarget.value)}
      />
    </label>
  {/if}

  <ShippingInputs bind:values={createState.createLinkShipping} />

  <div class="stack-sm">
    <span class="muted">
      {createState.createLinkFiles.length
        ? `Extra photos (${createState.createLinkFiles.length} attached)`
        : 'Optional: attach extra photos'}
    </span>
    <div class="photo-picker-row">
      <button
        type="button"
        class="btn btn-secondary"
        onclick={() =>
          overlays.openMultiShotCamera({
            existingCount: createState.createLinkFiles.length,
            maxPhotos,
            onDone: (files) => createState.addFilesToSelection(files, createState.createLinkFiles, maxPhotos),
          })}
      >
        <Icon kind="camera" class="picker-icon" size={18} />
        <span>Take Photos</span>
      </button>
      <label class="btn btn-secondary file-btn">
        <input type="file" accept="image/*" multiple onchange={handleExtraFiles} />
        <Icon kind="library" class="picker-icon" size={18} />
        <span>Photo Library</span>
      </label>
    </div>

    {#if showReorderExtra}
      <PhotoReorderBar
        active={canReorderExtra}
        showCoverBadge={false}
        ontoggle={() => (reorderEnabled = !reorderEnabled)}
      />
    {/if}

    {#if createState.createLinkFiles.length > 0}
      <div
        bind:this={gridEl}
        class="photo-grid"
        {@attach photoGridReorder({
          isEnabled: () => canReorderExtra,
          showCoverBadge: false,
          onDraggingChange: (dragging) => appState.setPhotoDragging(dragging),
          onReorder: (keys, opts) => {
            createState.reorderLocalFiles(createState.createLinkFiles, keys);
            if (opts.focusKey) {
              requestAnimationFrame(() => focusPhotoDragHandle(gridEl, opts.focusKey!));
            }
          },
        })}
      >
        {#each createState.createLinkFiles as item, index (item.id)}
          <div class={['photo-tile', canReorderExtra && 'photo-tile-draggable']} data-photo-key={item.id}>
            <div class="photo-tile-img-wrap">
              <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
              <img
                src={item.previewUrl}
                alt={item.file.name}
                decoding="sync"
                draggable={false}
                onclick={() => openExtraLightbox(index)}
              />
              <span class="photo-badge">{index + 1}</span>
              {#if canReorderExtra}
                <button
                  type="button"
                  class="photo-drag-handle"
                  aria-label={`Reorder extra photo ${index + 1}`}
                  title="Drag to reorder (or use arrow keys)"
                  onclick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                >
                  <Icon kind="grip" class="photo-drag-icon" size={16} />
                </button>
              {:else if isCroppablePhotoName(item.file.name)}
                <button
                  type="button"
                  class="photo-crop-btn"
                  title="Crop photo"
                  aria-label={`Crop extra photo ${index + 1}`}
                  onclick={(event) => {
                    event.stopPropagation();
                    appState.cropLocalPhoto(item, `Extra photo ${index + 1}`);
                  }}
                >
                  <Icon kind="crop" class="photo-crop-icon" size={15} />
                </button>
              {/if}
            </div>
            <div class="photo-tile-actions">
              <button type="button" class="btn btn-danger btn-xs" onclick={() => removeExtraPhoto(index)}>
                Remove
              </button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <button type="submit" class="btn btn-primary btn-block" disabled={submitting || chosen.length === 0}>
    {submitLabel}
  </button>
</form>

<style>
  .inline-check {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--surface-alt);
    border: 1px solid var(--border);
    cursor: pointer;
  }

  .inline-check-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .inline-check-text strong {
    font-size: 14px;
  }
</style>
