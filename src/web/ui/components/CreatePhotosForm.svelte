<script lang="ts">
  import { isCroppablePhotoName, parseQuantityValue, parseShippingValues } from '../lib/format.ts';
  import { focusPhotoDragHandle, photoGridReorder } from '../lib/reorder.ts';
  import type { Platform, WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { createState } from '../state/create.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import Icon from './Icon.svelte';
  import PhotoReorderBar from './PhotoReorderBar.svelte';
  import ShippingInputs from './ShippingInputs.svelte';
  import SiteChecklist from './SiteChecklist.svelte';

  let uploading = $state(false);
  let reorderEnabled = $state(false);
  let videoFileInput: HTMLInputElement | null = null;
  let gridEl = $state<HTMLDivElement | null>(null);

  const allSites = $derived(appState.orderedAllPlatforms());
  const selectedSites = $derived<Platform[]>(
    createState.createPhotoPlatforms ?? [...(appState.config?.platforms ?? allSites)],
  );
  const chosenList = $derived(allSites.filter((id) => selectedSites.includes(id)));
  const showQuantity = $derived(chosenList.includes('ebay'));
  const maxPhotos = $derived(appState.maxPhotosLimit());
  const maxVideos = $derived(appState.maxVideosLimit());
  const videoRetentionDays = $derived(appState.config?.pruneLiveVideosDays ?? 3);
  const showReorderControls = $derived(createState.createFiles.length > 1);
  const canReorder = $derived(showReorderControls && reorderEnabled);

  const submitLabel = $derived.by(() => {
    if (uploading) return 'Uploading…';
    const photosPart = `${createState.createFiles.length} photo${createState.createFiles.length === 1 ? '' : 's'}`;
    const videosPart =
      createState.createVideos.length > 0
        ? ` · ${createState.createVideos.length} video${createState.createVideos.length === 1 ? '' : 's'}`
        : '';
    if (chosenList.length === 0) return 'Select at least one site';
    const sitesPart =
      chosenList.length === 1 ? appState.platformName(chosenList[0]!) : `${chosenList.length} sites`;
    return `Create Draft (${photosPart}${videosPart} · ${sitesPart})`;
  });

  function handlePhotoFiles(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    createState.addFilesToSelection(input.files, createState.createFiles, maxPhotos);
    input.value = '';
  }

  function handleVideoFiles(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    createState.addVideosToSelection(input.files, createState.createVideos, maxVideos);
    input.value = '';
  }

  function openCamera(initialMode: 'photo' | 'video') {
    overlays.openMultiShotCamera({
      existingCount: createState.createFiles.length,
      existingVideoCount: createState.createVideos.length,
      maxPhotos,
      maxVideos,
      allowVideo: true,
      initialMode,
      onDone: (files) => {
        createState.addCapturedMediaToCreate(files, maxPhotos, maxVideos);
      },
    });
  }

  function removePhoto(index: number) {
    const [removed] = createState.createFiles.splice(index, 1);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
    if (createState.createFiles.length <= 1) reorderEnabled = false;
  }

  function makeCover(index: number) {
    const [picked] = createState.createFiles.splice(index, 1);
    if (picked) createState.createFiles.unshift(picked);
  }

  function removeVideo(index: number) {
    const [removed] = createState.createVideos.splice(index, 1);
    if (removed) URL.revokeObjectURL(removed.previewUrl);
  }

  function openPhotoLightbox(index: number) {
    overlays.openLightbox(
      createState.createFiles.map((f, i) => ({
        url: f.previewUrl,
        caption: `${i + 1}. ${f.file.name}`,
        alt: f.file.name,
        ...(isCroppablePhotoName(f.file.name)
          ? { onCrop: (idx: number) => appState.cropLocalPhoto(f, `${i + 1}. ${f.file.name}`, idx) }
          : {}),
      })),
      index,
    );
  }

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (uploading) return;
    if (createState.createFiles.length === 0) {
      overlays.showToast('Pick at least one photo.', 'error');
      return;
    }
    if (chosenList.length === 0) {
      overlays.showToast('Select at least one site to list on.', 'error');
      return;
    }
    const shipping = parseShippingValues(createState.createPhotoShipping);
    if (shipping.error) {
      overlays.showToast(shipping.error, 'error');
      return;
    }
    const quantityResult = chosenList.includes('ebay')
      ? parseQuantityValue(createState.createPhotoQuantity)
      : { quantity: null };
    if (quantityResult.error) {
      overlays.showToast(quantityResult.error, 'error');
      return;
    }

    uploading = true;
    try {
      const fd = new FormData();
      fd.append('note', createState.createPhotoNote.trim());
      fd.append('platforms', chosenList.join(','));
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
      for (const item of createState.createFiles) fd.append('photos', item.file, item.file.name);
      for (const item of createState.createVideos) fd.append('videos', item.file, item.file.name);
      const res = await appState.api<{ listing: WebListing }>('/api/listings', { method: 'POST', body: fd });
      appState.upsertSingleListing(res.listing);
      createState.resetPhotosForm();
      reorderEnabled = false;
      overlays.showToast('Photos uploaded. Drafting started!', 'ok');
      appState.navigate(`#/listing/${encodeURIComponent(res.listing.id)}`);
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Upload failed.', 'error');
    } finally {
      uploading = false;
    }
  }
</script>

<form class="card stack" onsubmit={handleSubmit}>
  <div class="stack-sm">
    <div class="photo-picker-grid">
      <button type="button" class="picker-tile primary" onclick={() => openCamera('photo')}>
        <Icon kind="camera" class="picker-icon" size={26} />
        <strong>{createState.createFiles.length ? 'Take More Photos' : 'Take Photos'}</strong>
        <span class="muted">Snap multiple in a row · video ok</span>
      </button>

      <label class="picker-tile">
        <input type="file" accept="image/*" multiple onchange={handlePhotoFiles} />
        <Icon kind="library" class="picker-icon" size={26} />
        <strong>{createState.createFiles.length ? 'Add from Library' : 'Photo Library'}</strong>
        <span class="muted">Pick multiple · HEIC ok</span>
      </label>
    </div>

    {#if createState.createFiles.length > 0}
      <span class="muted">
        {createState.createFiles.length} of {maxPhotos} photo{createState.createFiles.length === 1 ? '' : 's'} selected
      </span>
    {/if}
  </div>

  {#if createState.createFiles.length > 0}
    <div class="stack-sm">
      {#if showReorderControls}
        <PhotoReorderBar
          active={canReorder}
          showCoverBadge={true}
          ontoggle={() => (reorderEnabled = !reorderEnabled)}
        />
      {/if}

      <div
        bind:this={gridEl}
        class="photo-grid"
        {@attach photoGridReorder({
          isEnabled: () => canReorder,
          showCoverBadge: true,
          onDraggingChange: (dragging) => appState.setPhotoDragging(dragging),
          onReorder: (keys, opts) => {
            createState.reorderLocalFiles(createState.createFiles, keys);
            if (opts.focusKey) {
              requestAnimationFrame(() => focusPhotoDragHandle(gridEl, opts.focusKey!));
            }
          },
        })}
      >
        {#each createState.createFiles as item, index (item.id)}
          <div class={['photo-tile', canReorder && 'photo-tile-draggable']} data-photo-key={item.id}>
            <div class="photo-tile-img-wrap">
              <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
              <img
                src={item.previewUrl}
                alt={item.file.name}
                decoding="sync"
                draggable={false}
                onclick={() => openPhotoLightbox(index)}
              />
              <span class={['photo-badge', index === 0 && 'cover']}>
                {index === 0 ? '1 Cover' : String(index + 1)}
              </span>
              {#if canReorder}
                <button
                  type="button"
                  class="photo-drag-handle"
                  aria-label={`Reorder photo ${index + 1}`}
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
                  aria-label={`Crop photo ${index + 1}`}
                  onclick={(event) => {
                    event.stopPropagation();
                    appState.cropLocalPhoto(item, `${index + 1}. ${item.file.name}`);
                  }}
                >
                  <Icon kind="crop" class="photo-crop-icon" size={15} />
                </button>
              {/if}
            </div>
            <div class="photo-tile-actions">
              {#if index > 0}
                <button type="button" class="btn btn-secondary btn-xs" onclick={() => makeCover(index)}>
                  Cover
                </button>
              {/if}
              <button type="button" class="btn btn-danger btn-xs" onclick={() => removePhoto(index)}>
                Remove
              </button>
            </div>
          </div>
        {/each}
      </div>
    </div>
  {/if}

  <div class="video-section stack-sm">
    <span class="muted">
      {createState.createVideos.length > 0
        ? `Videos (${createState.createVideos.length} of ${maxVideos})`
        : 'Optional: add videos'}
    </span>
    <div class="video-actions-grid">
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        disabled={createState.createVideos.length >= maxVideos}
        onclick={() => openCamera('video')}
      >
        <Icon kind="video" class="btn-inline-icon" size={15} />
        <span>Record Video</span>
      </button>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        disabled={createState.createVideos.length >= maxVideos}
        onclick={() => videoFileInput?.click()}
      >+ Video Library</button>
    </div>
    <input
      bind:this={videoFileInput}
      type="file"
      accept="video/*"
      multiple
      class="hidden"
      onchange={handleVideoFiles}
    />
    {#if videoRetentionDays > 0}
      <span class="muted" style="font-size:12px">
        Videos are automatically removed from this computer {videoRetentionDays} day{videoRetentionDays === 1 ? '' : 's'} after going live.
      </span>
    {/if}
    {#if createState.createVideos.length > 0}
      <div class="video-grid">
        {#each createState.createVideos as item, index (item.id)}
          <div class="video-tile">
            <div class="video-tile-media">
              <!-- svelte-ignore a11y_media_has_caption -->
              <video src={item.previewUrl} controls playsinline preload="metadata"></video>
            </div>
            <div class="video-tile-footer">
              <span class="video-tile-name" title={item.file.name}>{item.file.name}</span>
              <button type="button" class="btn btn-danger btn-xs" onclick={() => removeVideo(index)}>
                Remove
              </button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  </div>

  <div class="stack-sm">
    <span class="muted">Sites to list on (you can change these before publishing)</span>
    <SiteChecklist
      platforms={allSites}
      selected={selectedSites}
      onchange={(next) => (createState.createPhotoPlatforms = next)}
      metaForPlatform={(id) => {
        const spec = appState.platformSpec(id);
        return spec ? `Up to ${spec.maxPhotos} photos` : null;
      }}
    />
  </div>

  <label class="field">
    <span>Optional note</span>
    <textarea
      id="create-note"
      bind:value={createState.createPhotoNote}
      placeholder="Optional note: e.g. $45, Patagonia Medium, slight scuff on back, heavy"
    ></textarea>
  </label>

  {#if showQuantity}
    <label class="field">
      <span>Quantity (eBay only)</span>
      <input
        id="create-photo-quantity"
        type="number"
        min="1"
        max="9999"
        step="1"
        inputmode="numeric"
        placeholder="1"
        value={createState.createPhotoQuantity}
        oninput={(event) => (createState.createPhotoQuantity = event.currentTarget.value)}
      />
    </label>
  {/if}

  <ShippingInputs bind:values={createState.createPhotoShipping} />

  <button
    type="submit"
    class="btn btn-primary btn-block"
    disabled={uploading || createState.createFiles.length === 0 || chosenList.length === 0}
  >{submitLabel}</button>
</form>
