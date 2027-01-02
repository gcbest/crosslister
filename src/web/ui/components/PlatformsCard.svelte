<script lang="ts">
  import {
    formatPrice,
    formatSiteList,
    isListingUpdating,
    isPlatformSelectableForPublish,
    platformStatusLabel,
    statusPillClass,
  } from '../lib/format.ts';
  import { safeHttpUrl } from '../lib/links.ts';
  import type { Platform, WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import CollapsibleCard from './CollapsibleCard.svelte';
  import DraftAppLink from './DraftAppLink.svelte';
  import LinkifiedText from './LinkifiedText.svelte';

  interface Props {
    listing: WebListing;
  }

  let { listing }: Props = $props();

  const isClosed = $derived(
    listing.status === 'sold' || listing.status === 'delisted' || listing.status === 'cancelled',
  );
  const canPublish = $derived(Boolean(listing.draft && listing.open && !isClosed));
  const busy = $derived(listing.status === 'publishing' || isListingUpdating(listing));
  const displayPlatforms = $derived(
    canPublish ? appState.orderedAllPlatforms(listing.trackedPlatforms) : listing.trackedPlatforms,
  );
  const selectable = $derived<Platform[]>(
    canPublish ? displayPlatforms.filter((p) => isPlatformSelectableForPublish(listing.platforms[p])) : [],
  );
  const selected = $derived<Platform[]>(
    canPublish ? appState.getSelectedSites(listing, selectable) : [],
  );
  const selectedSet = $derived(new Set(selected));
  const selectedCount = $derived(selectable.filter((p) => selectedSet.has(p)).length);
  const allChecked = $derived(selectable.length > 0 && selectedCount === selectable.length);
  const someChecked = $derived(selectedCount > 0 && selectedCount < selectable.length);

  const selectedList = $derived(selectable.filter((p) => selectedSet.has(p)));
  const draftTargets = $derived(selectedList.filter((p) => listing.platforms[p]?.status !== 'draft'));
  const liveTargets = $derived(selectedList);
  const defaultMode = $derived(
    listing.importFrom ? listing.mode : (appState.config?.publishMode ?? 'draft'),
  );

  const draftBtnTitle = $derived(
    draftTargets.length === 0
      ? 'Save as Draft'
      : draftTargets.length === 1
        ? `Save Draft on ${appState.platformName(draftTargets[0]!)}`
        : `Save Drafts (${draftTargets.length} sites)`,
  );
  const draftBtnSub = $derived(
    selectedList.length > 0 && draftTargets.length === 0
      ? 'Already saved as drafts'
      : `Private drafts, not public${defaultMode === 'draft' ? ' · Default' : ''}`,
  );
  const liveBtnTitle = $derived(
    liveTargets.length === 0
      ? 'Publish Live'
      : liveTargets.length === 1
        ? `Publish Live on ${appState.platformName(liveTargets[0]!)}`
        : `Publish Live (${liveTargets.length} sites)`,
  );
  const liveBtnSub = $derived(
    `Public listings right away${defaultMode === 'live' ? ' · Default' : ''}`,
  );
  const summaryText = $derived(
    busy
      ? listing.status === 'publishing'
        ? 'Publishing in progress…'
        : 'Pushing edits to sites…'
      : selectedList.length > 0
        ? `Selected: ${formatSiteList(selectedList, (id) => appState.platformName(id))}`
        : 'Check one or more sites above to list this item.',
  );

  function toggleAll(checked: boolean) {
    appState.setSelectedSites(listing.id, checked ? [...selectable] : []);
  }

  function toggleOne(platform: Platform, checked: boolean) {
    const next = new Set(selected);
    if (checked) next.add(platform);
    else next.delete(platform);
    appState.setSelectedSites(listing.id, [...next]);
  }
</script>

<CollapsibleCard id="platforms-card" sectionKey="platforms" title="Marketplaces">
  {#snippet meta()}
    {#if canPublish && selectable.length > 0}
      <span class="muted">Check sites to list</span>
    {/if}
  {/snippet}

  <div class="stack-sm">
    {#if listing.importFrom && listing.importFrom.status !== 'done'}
      <div class="platform-card">
        <div class="row-between">
          <strong>Importing from {appState.platformName(listing.importFrom.platform)}</strong>
          <span class={`pill ${statusPillClass(listing.importFrom.status)}`}>{listing.importFrom.status}</span>
        </div>
        <div class="platform-detail"><LinkifiedText text={listing.importFrom.url} /></div>
        {#if listing.importFrom.detail}
          <div class="platform-detail">{listing.importFrom.detail}</div>
        {/if}
      </div>
    {/if}

    {#if canPublish && selectable.length > 0}
      <div class="select-all-row">
        <label class={['check-label', busy && 'disabled']}>
          <input
            type="checkbox"
            class="site-checkbox"
            checked={allChecked}
            indeterminate={someChecked}
            disabled={busy}
            onchange={(event) => toggleAll((event.currentTarget as HTMLInputElement).checked)}
          />
          <span>Select all sites</span>
        </label>
        <span class="muted">{selectedCount} of {selectable.length} selected</span>
      </div>
    {/if}

    {#each displayPlatforms as platform (platform)}
      {const pState = $derived(listing.platforms[platform])}
      {const status = $derived(pState?.status || 'pending')}
      {const isSelectable = $derived(canPublish && isPlatformSelectableForPublish(pState))}
      {const isChecked = $derived(isSelectable && selectedSet.has(platform))}
      {const sitePrice = $derived(listing.draft
        ? (listing.draft.platformPrices?.[platform] ?? listing.draft.price)
        : null)}
      {const isSource = $derived(listing.importFrom?.platform === platform)}
      {const showDraftActions = $derived(pState?.status === 'draft' && !busy && listing.open && !isClosed)}
      {const showActiveActions = $derived(
        pState && (pState.status === 'published' || pState.status === 'draft') && !busy && listing.open)}

      <div class={['platform-card', isChecked && 'selected']}>
        {#if isSelectable}
          <label class={['platform-header-label', busy && 'disabled']}>
            <div class="row">
              <input
                type="checkbox"
                class="site-checkbox"
                checked={isChecked}
                disabled={busy}
                onchange={(event) => toggleOne(platform, (event.currentTarget as HTMLInputElement).checked)}
              />
              <strong>{appState.platformName(platform)}</strong>
              {#if isSource}<span class="pill pill-muted">Source</span>{/if}
              {#if sitePrice !== null}<span class="muted">{formatPrice(sitePrice)}</span>{/if}
            </div>
            <span class={`pill ${statusPillClass(status)}`}>{platformStatusLabel(status)}</span>
          </label>
        {:else}
          <div class="row-between">
            <div class="row">
              <strong>{appState.platformName(platform)}</strong>
              {#if isSource}<span class="pill pill-muted">Source</span>{/if}
              {#if sitePrice !== null}<span class="muted">{formatPrice(sitePrice)}</span>{/if}
            </div>
            <span class={`pill ${statusPillClass(status)}`}>{platformStatusLabel(status)}</span>
          </div>
        {/if}

        {#if pState?.status === 'draft' && pState.appUrl && safeHttpUrl(pState.appUrl)}
          <div class="platform-detail">
            <DraftAppLink {platform} appUrl={pState.appUrl} webFallbackUrl={pState.url} />
          </div>
        {:else if pState?.url}
          {const safeUrl = $derived(safeHttpUrl(pState.url))}
          {#if safeUrl}
            <div class="platform-detail">
              <a href={safeUrl} target="_blank" rel="noopener noreferrer">{safeUrl}</a>
            </div>
          {/if}
        {/if}

        {#if pState?.detail && status !== 'queued' && status !== 'publishing'}
          <div class="platform-detail">{pState.detail}</div>
        {/if}
        {#if pState?.update}
          <div class="platform-detail">
            Push status: {pState.update.status}{pState.update.detail ? ` (${pState.update.detail})` : ''}
          </div>
        {/if}
        {#if pState?.delist}
          <div class="platform-detail">
            Delist pending: {pState.delist.status}{pState.delist.detail ? ` (${pState.delist.detail})` : ''}
          </div>
        {/if}

        {#if showDraftActions || showActiveActions}
          <div class="row">
            {#if showDraftActions}
              <button
                type="button"
                class="btn btn-ok btn-xs"
                onclick={() => void appState.publishToSites(listing.id, [platform], 'live')}
              >Publish Live</button>
              <button
                type="button"
                class="btn btn-secondary btn-xs"
                onclick={() => overlays.openModal({ kind: 'mark-live', listingId: listing.id, platform })}
              >Mark Already Live…</button>
            {/if}
            {#if showActiveActions}
              {#if !isClosed}
                <button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  title={`Send your saved Crosslister edits and photos to ${appState.platformName(platform)}`}
                  onclick={() => void appState.sendCommand(listing.id, `update ${platform}`)}
                >Push Edits</button>
                <button
                  type="button"
                  class="btn btn-secondary btn-xs"
                  onclick={() => void appState.sendCommand(listing.id, `sold ${platform}`)}
                >Mark Sold</button>
              {/if}
              <button
                type="button"
                class="btn btn-danger btn-xs"
                onclick={() => void appState.sendCommand(listing.id, `delist ${platform}`)}
              >Delist</button>
            {/if}
          </div>
        {/if}
      </div>
    {/each}
  </div>

  {#if canPublish && selectable.length > 0}
    <div class="publish-bar">
      <div class="muted">{summaryText}</div>
      <div class="publish-btn-row">
        <button
          type="button"
          class={['btn', 'publish-btn', defaultMode === 'draft' ? 'btn-primary' : 'btn-secondary']}
          disabled={busy || draftTargets.length === 0}
          onclick={() => void appState.publishToSites(listing.id, draftTargets, 'draft')}
        >
          <span>{draftBtnTitle}</span>
          <span class="publish-btn-sub">{draftBtnSub}</span>
        </button>
        <button
          type="button"
          class="btn btn-ok publish-btn"
          disabled={busy || liveTargets.length === 0}
          onclick={() => void appState.publishToSites(listing.id, liveTargets, 'live')}
        >
          <span>{liveBtnTitle}</span>
          <span class="publish-btn-sub">{liveBtnSub}</span>
        </button>
      </div>
    </div>
  {/if}
</CollapsibleCard>

<style>
  .platform-card {
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--surface-alt);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
    transition: border-color 0.12s ease, background-color 0.12s ease;
  }

  .platform-card.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .platform-header-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    user-select: none;
  }

  .platform-header-label.disabled {
    cursor: not-allowed;
  }

  .platform-detail {
    font-size: 13px;
    color: var(--muted);
    word-break: break-word;
  }

  .publish-bar {
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding-top: 12px;
    margin-top: 4px;
    border-top: 1px solid var(--border);
  }

  .publish-btn-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  @media (max-width: 420px) {
    .publish-btn-row {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .publish-btn {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    min-height: 54px;
    padding: 8px 12px;
    white-space: normal;
    text-align: center;
    line-height: 1.25;
  }

  .publish-btn-sub {
    font-size: 11px;
    font-weight: 500;
    opacity: 0.85;
  }
</style>
