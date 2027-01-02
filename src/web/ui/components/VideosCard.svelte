<script lang="ts">
  import { isListingUpdating } from '../lib/format.ts';
  import type { WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import CollapsibleCard from './CollapsibleCard.svelte';
  import Icon from './Icon.svelte';

  interface Props {
    listing: WebListing;
  }

  let { listing }: Props = $props();

  let addVideoInputEl = $state<HTMLInputElement | null>(null);

  const videos = $derived(listing.videos || []);
  const isClosed = $derived(
    listing.status === 'sold' || listing.status === 'delisted' || listing.status === 'cancelled',
  );
  const busy = $derived(listing.status === 'publishing' || isListingUpdating(listing));
  const canAddVideos = $derived(
    !isClosed &&
      !busy &&
      !(listing.status === 'drafting' && listing.importFrom) &&
      videos.length < appState.maxVideosLimit(),
  );
  const canRemoveVideos = $derived(!busy);
  const retentionDays = $derived(appState.config?.pruneLiveVideosDays ?? 3);

  async function handleFileAdd(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length > 0) {
      await appState.uploadListingVideos(listing.id, files);
    }
  }
</script>

<CollapsibleCard id="videos-card" sectionKey="videos" title={`Videos (${videos.length})`}>
  {#if canAddVideos}
    <div class="video-actions-grid">
      <button
        type="button"
        class="btn btn-primary btn-sm"
        onclick={() =>
          overlays.openMultiShotCamera({
            existingCount: listing.photos.length,
            existingVideoCount: videos.length,
            maxPhotos: appState.maxPhotosLimit(),
            maxVideos: appState.maxVideosLimit(),
            allowVideo: true,
            initialMode: 'video',
            onDone: (files) => void appState.uploadListingCapturedMedia(listing.id, files),
          })}
      >
        <Icon kind="video" class="btn-inline-icon" size={15} />
        <span>Record Video</span>
      </button>
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        onclick={() => addVideoInputEl?.click()}
      >+ Library</button>
    </div>
  {/if}

  {#if retentionDays > 0}
    <p class="muted" style="margin:0;font-size:12px">
      Local videos are automatically removed {retentionDays} day{retentionDays === 1 ? '' : 's'} after this listing goes live.
    </p>
  {/if}

  <input
    bind:this={addVideoInputEl}
    type="file"
    accept="video/*"
    multiple
    class="hidden"
    onchange={handleFileAdd}
  />

  {#if videos.length > 0}
    <div class="video-grid">
      {#each videos as video (video.filename)}
        <div class="video-tile">
          <div class="video-tile-media">
            <!-- svelte-ignore a11y_media_has_caption -->
            <video src={video.url} controls playsinline preload="metadata"></video>
          </div>
          <div class="video-tile-footer">
            <span class="video-tile-name" title={video.filename}>{video.filename}</span>
            {#if canRemoveVideos}
              <button
                type="button"
                class="btn btn-danger btn-xs"
                onclick={() => void appState.deleteListingVideo(listing.id, video.filename)}
              >Remove</button>
            {/if}
          </div>
        </div>
      {/each}
    </div>
  {:else}
    <p class="muted">No videos saved.</p>
  {/if}
</CollapsibleCard>
