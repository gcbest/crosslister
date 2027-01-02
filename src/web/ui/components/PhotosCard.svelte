<script lang="ts">
  import { isCroppablePhotoName, isListingUpdating } from '../lib/format.ts';
  import { focusPhotoDragHandle, photoGridReorder } from '../lib/reorder.ts';
  import type { WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import CollapsibleCard from './CollapsibleCard.svelte';
  import Icon from './Icon.svelte';
  import PhotoReorderBar from './PhotoReorderBar.svelte';

  interface Props {
    listing: WebListing;
  }

  let { listing }: Props = $props();

  let addInputEl = $state<HTMLInputElement | null>(null);
  let gridEl = $state<HTMLDivElement | null>(null);

  const isClosed = $derived(
    listing.status === 'sold' || listing.status === 'delisted' || listing.status === 'cancelled',
  );
  const busy = $derived(listing.status === 'publishing' || isListingUpdating(listing));
  const isPhotoDrafting = $derived(listing.status === 'drafting' && !listing.importFrom);
  const canAddPhotos = $derived(
    !isClosed && !busy && !(listing.status === 'drafting' && listing.importFrom),
  );
  const canManageExisting = $derived(!isClosed && !busy && listing.status !== 'drafting');
  const isSavingOrder = $derived(appState.reorderingListingIds.includes(listing.id));
  const showReorderControls = $derived(canManageExisting && listing.photos.length > 1);
  const reorderActive = $derived(showReorderControls && appState.photoReorderEnabled);
  const canReorder = $derived(reorderActive && !isSavingOrder);

  $effect(() => {
    if (!showReorderControls && appState.photoReorderEnabled) {
      appState.photoReorderEnabled = false;
    }
  });

  async function handleFileAdd(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) {
      await appState.uploadListingPhotos(listing.id, files);
    }
  }

  function openPhotoLightbox(startIndex: number) {
    overlays.openLightbox(
      listing.photos.map((p) => ({
        url: p.url,
        caption: `${p.index}. ${p.filename}`,
        alt: p.filename,
        ...(canManageExisting && isCroppablePhotoName(p.filename)
          ? { onCrop: (idx: number) => appState.cropListingPhoto(listing.id, p, idx) }
          : {}),
      })),
      startIndex,
    );
  }
</script>

<CollapsibleCard id="photos-card" sectionKey="photos" title={`Photos (${listing.photos.length})`}>
  {#if canAddPhotos}
    <div class="row">
      <button
        type="button"
        class="btn btn-primary btn-sm"
        onclick={() =>
          overlays.openMultiShotCamera({
            existingCount: listing.photos.length,
            existingVideoCount: listing.videos?.length || 0,
            maxPhotos: appState.maxPhotosLimit(),
            maxVideos: appState.maxVideosLimit(),
            allowVideo: true,
            initialMode: 'photo',
            onDone: (files) => void appState.uploadListingCapturedMedia(listing.id, files),
          })}
      >Take Photos</button>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        onclick={() => addInputEl?.click()}
      >+ Library</button>
    </div>
  {/if}

  {#if isPhotoDrafting}
    <p class="muted" style="margin:0;font-size:13px">
      Drafting in progress — you can still add more photos now.
    </p>
  {/if}

  {#if showReorderControls}
    <PhotoReorderBar
      active={reorderActive}
      showCoverBadge={true}
      saving={isSavingOrder}
      ontoggle={() => (appState.photoReorderEnabled = !appState.photoReorderEnabled)}
    />
  {/if}

  <input
    bind:this={addInputEl}
    type="file"
    accept="image/*"
    multiple
    class="hidden"
    onchange={handleFileAdd}
  />

  {#if listing.photos.length > 0}
    <div
      bind:this={gridEl}
      class="photo-grid"
      {@attach photoGridReorder({
        isEnabled: () => canReorder,
        showCoverBadge: true,
        onDraggingChange: (dragging) => appState.setPhotoDragging(dragging),
        onReorder: (keys, opts) => {
          void appState.reorderListingPhotos(listing.id, keys).then(() => {
            if (opts.focusKey) {
              requestAnimationFrame(() => focusPhotoDragHandle(gridEl, opts.focusKey!));
            }
          });
        },
      })}
    >
      {#each listing.photos as photo, idx (photo.filename)}
        <div
          class={['photo-tile', canReorder && 'photo-tile-draggable']}
          data-photo-key={photo.filename}
        >
          <div class="photo-tile-img-wrap">
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
            <img
              src={photo.thumbUrl || photo.url}
              alt={photo.filename}
              loading="lazy"
              decoding="sync"
              draggable={false}
              onclick={() => openPhotoLightbox(idx)}
            />
            <span class={['photo-badge', photo.index === 1 && 'cover']}>
              {photo.index === 1 ? '1 Cover' : String(photo.index)}
            </span>
            {#if reorderActive}
              <button
                type="button"
                class="photo-drag-handle"
                aria-label={`Reorder photo ${photo.index}`}
                title="Drag to reorder (or use arrow keys)"
                disabled={isSavingOrder}
                onclick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
              >
                <Icon kind="grip" class="photo-drag-icon" size={16} />
              </button>
            {/if}
            {#if canManageExisting && !reorderActive && isCroppablePhotoName(photo.filename)}
              <button
                type="button"
                class="photo-crop-btn"
                title="Crop photo"
                aria-label={`Crop photo ${photo.index}`}
                disabled={isSavingOrder}
                onclick={(event) => {
                  event.stopPropagation();
                  appState.cropListingPhoto(listing.id, photo);
                }}
              >
                <Icon kind="crop" class="photo-crop-icon" size={15} />
              </button>
            {/if}
          </div>
          {#if canManageExisting}
            <div class="photo-tile-actions">
              {#if photo.index > 1}
                <button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  disabled={isSavingOrder}
                  onclick={() => void appState.sendCommand(listing.id, `cover ${photo.index}`)}
                >Cover</button>
              {/if}
              {#if listing.photos.length > 1}
                <button
                  type="button"
                  class="btn btn-danger btn-xs"
                  disabled={isSavingOrder}
                  onclick={() => void appState.sendCommand(listing.id, `remove photo ${photo.index}`)}
                >Remove</button>
              {/if}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {:else}
    <p class="muted">No photos saved yet.</p>
  {/if}
</CollapsibleCard>
