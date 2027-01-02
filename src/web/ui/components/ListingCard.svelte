<script lang="ts">
  import {
    formatDraftPrices,
    isListingDeletable,
    listingDisplayTitle,
    platformStatusLabel,
    stageLabel,
    statusPillClass,
  } from '../lib/format.ts';
  import type { WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import Icon from './Icon.svelte';

  interface Props {
    listing: WebListing;
  }

  let { listing }: Props = $props();

  const cover = $derived(listing.photos[0] ?? null);
  const title = $derived(listingDisplayTitle(listing));
  const priceText = $derived(
    listing.draft
      ? formatDraftPrices(listing.draft, listing.trackedPlatforms, (id) => appState.platformName(id))
      : '',
  );
  const storageText = $derived(
    listing.storage?.description
      ? listing.storage.description
      : listing.storage?.photo
        ? 'Storage photo saved'
        : '',
  );
  const deletable = $derived(isListingDeletable(listing));
  const photoSummary = $derived(
    `${listing.photos.length} photo${listing.photos.length === 1 ? '' : 's'}${
      listing.videos?.length ? ` · ${listing.videos.length} video${listing.videos.length === 1 ? '' : 's'}` : ''
    }`,
  );
</script>

<div class="listing-card">
  <button
    type="button"
    class="listing-card-main"
    onclick={() => appState.navigate(`#/listing/${encodeURIComponent(listing.id)}`)}
  >
    {#if cover}
      <img
        src={cover.thumbUrl || cover.url}
        alt=""
        class="listing-thumb"
        width="72"
        height="72"
        loading="lazy"
        decoding="sync"
      />
    {:else}
      <div class="listing-thumb">{listing.importFrom ? 'Link' : 'No photo'}</div>
    {/if}

    <div class="listing-body">
      <div class="listing-title">{title}</div>
      <div class="listing-meta">
        {#if priceText}
          <span class="price-text">{priceText}</span>
        {/if}
        <span class="muted">{photoSummary}</span>
      </div>
      {#if storageText}
        <div class="listing-storage">
          <Icon kind="pin" class="listing-storage-icon" size={13} />
          <span class="listing-storage-text">{storageText}</span>
        </div>
      {/if}
      <div class="row">
        <span class={`pill ${statusPillClass(listing.stage)}`}>{stageLabel(listing.stage)}</span>
        {#each listing.trackedPlatforms as platform (platform)}
          {const pState = $derived(listing.platforms[platform])}
          {const status = $derived(pState?.status || 'pending')}
          {const label = $derived(`${appState.platformName(platform)}: ${platformStatusLabel(status)}${
            pState?.update ? ' (updating)' : ''
          }${pState?.delist ? ' (delist owed)' : ''}`)}
          <span class={`pill ${statusPillClass(status)}`}>{label}</span>
        {/each}
      </div>
    </div>
  </button>

  {#if deletable}
    <button
      type="button"
      class="listing-card-delete"
      aria-label={`Delete ${title}`}
      title="Delete from list"
      onclick={(event) => {
        event.stopPropagation();
        overlays.openModal({ kind: 'delete-listing', listingId: listing.id });
      }}
    >
      <Icon kind="trash" class="listing-delete-icon" size={18} />
    </button>
  {/if}
</div>

<style>
  .listing-card {
    display: flex;
    align-items: stretch;
    width: 100%;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: var(--shadow);
    overflow: hidden;
  }

  .listing-card-main {
    flex: 1;
    min-width: 0;
    display: flex;
    gap: 12px;
    align-items: flex-start;
    text-align: left;
    background: transparent;
    border: 0;
    padding: 12px;
    color: inherit;
    cursor: pointer;
  }

  .listing-card-delete {
    flex-shrink: 0;
    align-self: flex-start;
    width: 40px;
    height: 40px;
    margin: 8px 8px 0 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: 10px;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
  }

  .listing-card-delete:hover,
  .listing-card-delete:focus-visible {
    color: var(--danger);
    background: color-mix(in srgb, var(--danger) 10%, transparent);
    border-color: color-mix(in srgb, var(--danger) 28%, transparent);
  }

  .listing-card-delete :global(.listing-delete-icon) {
    width: 18px;
    height: 18px;
  }

  .listing-thumb {
    width: 72px;
    height: 72px;
    border-radius: 10px;
    object-fit: cover;
    background: var(--surface-alt);
    border: 1px solid var(--border);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--muted);
    font-size: 12px;
  }

  .listing-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .listing-title {
    font-weight: 700;
    font-size: 15px;
    overflow: hidden;
    text-overflow: ellipsis;
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    word-break: break-word;
  }

  .listing-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .listing-storage {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12.5px;
    color: var(--accent);
    min-width: 0;
    max-width: 100%;
  }

  .listing-storage :global(.listing-storage-icon) {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
  }

  .listing-storage-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
