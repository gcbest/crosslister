<script lang="ts">
  import {
    formatDraftPrices,
    formatPackageSummary,
    formatPrice,
    listingDisplayTitle,
    stageLabel,
    statusPillClass,
  } from '../lib/format.ts';
  import { appState } from '../state/app.svelte.ts';
  import ActionsCard from './ActionsCard.svelte';
  import ActivityCard from './ActivityCard.svelte';
  import CommandCard from './CommandCard.svelte';
  import CopyIdButton from './CopyIdButton.svelte';
  import DraftEditorCard from './DraftEditorCard.svelte';
  import Icon from './Icon.svelte';
  import PhotosCard from './PhotosCard.svelte';
  import PlatformsCard from './PlatformsCard.svelte';
  import StorageCard from './StorageCard.svelte';
  import VideosCard from './VideosCard.svelte';

  interface Props {
    listingId: string;
  }

  let { listingId }: Props = $props();

  const listing = $derived(appState.listings.find((l) => l.id === listingId) ?? null);
  const title = $derived(listing ? listingDisplayTitle(listing) : '');
  const priceSummary = $derived(
    listing?.draft
      ? formatDraftPrices(listing.draft, listing.trackedPlatforms, (id) => appState.platformName(id))
      : '',
  );
  const hasCompLink = $derived(Boolean(listing?.comp && /^https:\/\//i.test(listing.comp.url)));
  const packageSummary = $derived(
    listing
      ? formatPackageSummary(
          listing.draft?.weight ?? listing.initialWeight,
          listing.draft?.dimensions ?? listing.initialDimensions,
        )
      : '',
  );
  const listingQuantity = $derived(listing?.draft?.quantity ?? listing?.initialQuantity);
  const quantitySummary = $derived(
    listingQuantity && listingQuantity > 1 ? `Qty ${listingQuantity} (eBay)` : '',
  );
  const storageChipLabel = $derived(
    listing?.storage?.description
      ? listing.storage.description
      : listing?.storage?.photo
        ? 'Storage photo'
        : '',
  );
  const templateSource = $derived(
    listing?.templateFrom
      ? appState.listings.find((l) => l.id === listing.templateFrom) ?? null
      : null,
  );
  const isClosed = $derived(
    listing ? listing.status === 'sold' || listing.status === 'delisted' || listing.status === 'cancelled' : false,
  );
  const isSold = $derived(listing?.status === 'sold');

  function jumpToStorage() {
    const card = document.getElementById('storage-card') as HTMLDetailsElement | null;
    if (card) {
      card.open = true;
      appState.setDetailSectionOpen('storage', true);
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
</script>

{#if !listing}
  <div class="card empty-state stack">
    <p>Listing not found.</p>
    <button type="button" class="btn btn-secondary" onclick={() => appState.navigate('#/')}>
      ← Back to Listings
    </button>
  </div>
{:else}
  {#key listing.id}
    <div class={['detail-stack', isSold && 'is-sold']}>
      <div class="card stack-sm detail-header-card">
        <div class="row-between">
          <button type="button" class="btn btn-secondary btn-sm" onclick={() => appState.navigate('#/')}>
            ← Back
          </button>
          <span class={`pill ${statusPillClass(listing.stage)}`}>{stageLabel(listing.stage)}</span>
        </div>
        <h2 class="detail-title">{title}</h2>
        <div class="row">
          {#if priceSummary}
            <span class="price-text">{priceSummary}</span>
          {/if}
          {#if quantitySummary}
            <span class="pill pill-muted">{quantitySummary}</span>
          {/if}
          {#if packageSummary}
            <span class="pill pill-muted">{packageSummary}</span>
          {/if}
          {#if listing.templateFrom}
            {#if templateSource}
              <button
                type="button"
                class="pill pill-muted template-origin-btn"
                title={`Created from template: ${templateSource.draft?.title || templateSource.id}`}
                onclick={() => appState.navigate(`#/listing/${encodeURIComponent(templateSource.id)}`)}
              >From template ↗</button>
            {:else}
              <span class="pill pill-muted">From template</span>
            {/if}
          {/if}
          <CopyIdButton id={listing.id} />
        </div>
        {#if storageChipLabel}
          <button
            type="button"
            class="storage-chip"
            title="Jump to storage location"
            onclick={jumpToStorage}
          >
            <Icon kind="pin" class="storage-chip-icon" size={14} />
            <span class="storage-chip-text">{storageChipLabel}</span>
          </button>
        {/if}
        {#if hasCompLink && listing.comp}
          <div class="comp-inline">
            <span class="pill pill-accent">eBay Comp</span>
            <span class="muted">
              {formatPrice(listing.comp.price)} sold{listing.comp.soldAt ? ` · ${listing.comp.soldAt}` : ''}
            </span>
            <a href={listing.comp.url} target="_blank" rel="noopener noreferrer">View comp ↗</a>
          </div>
        {/if}
      </div>

      <PlatformsCard {listing} />
      <ActionsCard {listing} />
      <PhotosCard {listing} />
      <VideosCard {listing} />

      {#if listing.draft && !isClosed}
        <DraftEditorCard {listing} />
      {/if}

      <StorageCard {listing} />

      <div class="detail-tail">
        <CommandCard {listing} />
        <ActivityCard listingId={listing.id} />
      </div>
    </div>
  {/key}
{/if}

<style>
  .detail-stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .detail-stack > :global(*) {
    order: 2;
  }

  .detail-stack > .detail-header-card {
    order: 0;
  }

  .detail-stack.is-sold > :global(#storage-card) {
    order: 1;
  }

  .detail-stack:not(.is-sold) > :global(#storage-card) {
    order: 3;
  }

  .detail-stack > .detail-tail {
    order: 4;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .detail-title {
    margin: 4px 0 0;
    font-size: 18px;
    word-break: break-word;
  }

  .comp-inline {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding-top: 4px;
    font-size: 13px;
  }

  .storage-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: flex-start;
    max-width: 100%;
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    text-align: left;
  }

  .storage-chip:hover {
    border-color: var(--accent);
  }

  .storage-chip :global(.storage-chip-icon) {
    width: 14px;
    height: 14px;
    flex-shrink: 0;
  }

  .storage-chip-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .template-origin-btn {
    border: 0;
    cursor: pointer;
  }

  .template-origin-btn:hover {
    filter: brightness(0.95);
  }
</style>
