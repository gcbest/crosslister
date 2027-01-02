<script lang="ts">
  import { matchesListingSearch } from '../lib/search.ts';
  import { appState } from '../state/app.svelte.ts';
  import Icon from './Icon.svelte';
  import ListingCard from './ListingCard.svelte';

  let searchInputEl: HTMLInputElement | null = null;

  const openListings = $derived(appState.listings.filter((l) => l.open));
  const closedListings = $derived(appState.listings.filter((l) => !l.open));
  const soldListings = $derived(closedListings.filter((l) => l.status === 'sold'));
  const otherClosedListings = $derived(closedListings.filter((l) => l.status !== 'sold'));

  const baseItems = $derived(
    appState.homeTab === 'open'
      ? openListings
      : appState.showDelistedCancelled
        ? closedListings
        : soldListings,
  );

  const trimmedQuery = $derived(appState.searchQuery.trim());
  const getPlatformName = (id: Parameters<typeof appState.platformName>[0]) => appState.platformName(id);

  const openMatches = $derived(
    trimmedQuery
      ? openListings.filter((l) => matchesListingSearch(l, trimmedQuery, getPlatformName))
      : openListings,
  );

  const closedMatches = $derived(
    trimmedQuery
      ? closedListings.filter((l) => matchesListingSearch(l, trimmedQuery, getPlatformName))
      : closedListings,
  );

  const soldMatches = $derived(closedMatches.filter((l) => l.status === 'sold'));

  const items = $derived(
    appState.homeTab === 'open'
      ? openMatches
      : appState.showDelistedCancelled
        ? closedMatches
        : soldMatches,
  );

  const scopeLabel = $derived(
    appState.homeTab === 'open'
      ? 'open listing'
      : appState.showDelistedCancelled
        ? 'closed listing'
        : 'sold listing',
  );

  const openMatchesCount = $derived(trimmedQuery ? openMatches.length : 0);
  const soldMatchesCount = $derived(trimmedQuery ? soldMatches.length : 0);
  const otherClosedMatchesCount = $derived(trimmedQuery ? closedMatches.length - soldMatches.length : 0);
  const totalClosedMatches = $derived(trimmedQuery ? closedMatches.length : 0);

  function clearSearch() {
    appState.searchQuery = '';
    searchInputEl?.focus();
  }

  function handleSearchKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && appState.searchQuery) {
      event.preventDefault();
      appState.searchQuery = '';
    }
  }
</script>

<div class="summary-bar">
  <span class="pill pill-accent">{openListings.length} Open</span>
  <span class="pill pill-ok">{soldListings.length} Sold</span>
  <span
    id="queue-pill"
    class={['pill pill-warn pulsing', appState.queueSize === 0 && 'hidden']}
  >Browser jobs: {appState.queueSize}</span>
  {#if appState.config}
    <span class="pill pill-muted">Mode: {appState.config.publishMode}</span>
    {#if appState.config.dryRun}
      <span class="pill pill-warn">Delist Dry Run</span>
    {/if}
    {#if appState.config.gmailEnabled}
      <span class="pill pill-ok">Gmail Watch</span>
    {/if}
  {/if}
</div>

<div class="segmented">
  <button
    type="button"
    class={['seg-btn', appState.homeTab === 'open' && 'active']}
    onclick={() => (appState.homeTab = 'open')}
  >Open ({openListings.length})</button>
  <button
    type="button"
    class={['seg-btn', appState.homeTab === 'sold' && 'active']}
    onclick={() => (appState.homeTab = 'sold')}
  >Sold ({soldListings.length})</button>
</div>

{#if appState.homeTab === 'sold'}
  <div class="sold-filter-bar">
    <label class="check-label sold-filter-label">
      <input
        type="checkbox"
        class="site-checkbox"
        bind:checked={appState.showDelistedCancelled}
      />
      <span>Include delisted &amp; cancelled ({otherClosedListings.length})</span>
    </label>
  </div>
{/if}

<div class="search-bar">
  <Icon kind="search" class="search-icon" size={18} />
  <input
    id="listing-search-input"
    bind:this={searchInputEl}
    bind:value={appState.searchQuery}
    type="search"
    class="search-input"
    placeholder="Search by keyword (title, brand, storage, site…)"
    autocomplete="off"
    spellcheck={false}
    aria-label="Search listings by keyword"
    onkeydown={handleSearchKeydown}
  />
  <button
    id="listing-search-clear"
    type="button"
    class={['search-clear', !appState.searchQuery && 'hidden']}
    aria-label="Clear search"
    title="Clear search"
    onclick={clearSearch}
  >×</button>
</div>

<div id="home-list-region" class="stack-sm">
  {#if items.length === 0}
    {#if trimmedQuery}
      <div class="card empty-state stack">
        <p>No {scopeLabel}s match "{trimmedQuery}".</p>
        <div class="row" style="justify-content:center;flex-wrap:wrap">
          {#if appState.homeTab === 'open' && totalClosedMatches > 0}
            <button
              type="button"
              class="btn btn-primary btn-sm"
              onclick={() => {
                appState.homeTab = 'sold';
                if (otherClosedMatchesCount > 0) appState.showDelistedCancelled = true;
              }}
            >
              {soldMatchesCount > 0
                ? `Show ${totalClosedMatches} match${totalClosedMatches === 1 ? '' : 'es'} in Sold`
                : `Show ${otherClosedMatchesCount} delisted/cancelled match${otherClosedMatchesCount === 1 ? '' : 'es'}`}
            </button>
          {:else if appState.homeTab === 'sold'}
            {#if !appState.showDelistedCancelled && otherClosedMatchesCount > 0}
              <button
                type="button"
                class="btn btn-primary btn-sm"
                onclick={() => (appState.showDelistedCancelled = true)}
              >Include {otherClosedMatchesCount} delisted/cancelled match{otherClosedMatchesCount === 1 ? '' : 'es'}</button>
            {/if}
            {#if openMatchesCount > 0}
              <button
                type="button"
                class={[
                  'btn',
                  !appState.showDelistedCancelled && otherClosedMatchesCount > 0 ? 'btn-secondary' : 'btn-primary',
                  'btn-sm',
                ]}
                onclick={() => (appState.homeTab = 'open')}
              >Show {openMatchesCount} match{openMatchesCount === 1 ? '' : 'es'} in Open</button>
            {/if}
          {/if}
          <button type="button" class="btn btn-secondary btn-sm" onclick={clearSearch}>Clear search</button>
        </div>
      </div>
    {:else if appState.homeTab === 'open'}
      <div class="card empty-state stack">
        <p>No open listings right now. Snap photos or paste an existing listing link to start.</p>
        <button type="button" class="btn btn-primary" onclick={() => appState.navigate('#/new')}>
          + New Listing
        </button>
      </div>
    {:else}
      <div class="card empty-state stack">
        <p>
          {appState.showDelistedCancelled
            ? 'No sold, delisted, or cancelled listings yet.'
            : 'No sold listings yet.'}
        </p>
        {#if !appState.showDelistedCancelled && otherClosedListings.length > 0}
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            onclick={() => (appState.showDelistedCancelled = true)}
          >Show {otherClosedListings.length} delisted / cancelled</button>
        {/if}
      </div>
    {/if}
  {:else}
    {#if trimmedQuery}
      <div class="search-meta">
        <span class="muted">
          Showing {items.length} of {baseItems.length} {scopeLabel}{baseItems.length === 1 ? '' : 's'} for "{trimmedQuery}"
        </span>
        {#if appState.homeTab === 'open' && totalClosedMatches > 0}
          <button
            type="button"
            class="btn btn-ghost btn-xs search-meta-action"
            onclick={() => {
              appState.homeTab = 'sold';
              if (otherClosedMatchesCount > 0) appState.showDelistedCancelled = true;
            }}
          >+ {totalClosedMatches} in Sold</button>
        {:else if appState.homeTab === 'sold' && !appState.showDelistedCancelled && otherClosedMatchesCount > 0}
          <button
            type="button"
            class="btn btn-ghost btn-xs search-meta-action"
            onclick={() => (appState.showDelistedCancelled = true)}
          >+ {otherClosedMatchesCount} delisted/cancelled</button>
        {:else if appState.homeTab === 'sold' && openMatchesCount > 0}
          <button
            type="button"
            class="btn btn-ghost btn-xs search-meta-action"
            onclick={() => (appState.homeTab = 'open')}
          >+ {openMatchesCount} in Open</button>
        {/if}
      </div>
    {/if}
    <div class="stack-sm">
      {#each items as listing (listing.id)}
        <ListingCard {listing} />
      {/each}
    </div>
  {/if}
</div>

<style>
  .summary-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }

  .sold-filter-bar {
    display: flex;
    align-items: center;
    padding: 2px 4px;
  }

  .sold-filter-label {
    font-size: 13px;
    font-weight: 500;
    color: var(--muted);
    gap: 8px;
  }

  .sold-filter-label :global(.site-checkbox) {
    width: 18px;
    height: 18px;
  }

  .search-bar {
    position: relative;
    display: flex;
    align-items: center;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    box-shadow: var(--shadow);
    transition: border-color 0.12s ease, box-shadow 0.12s ease;
  }

  .search-bar:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 22%, transparent);
  }

  .search-bar :global(.search-icon) {
    position: absolute;
    left: 12px;
    width: 18px;
    height: 18px;
    color: var(--muted);
    pointer-events: none;
    flex-shrink: 0;
  }

  .search-clear {
    position: absolute;
    right: 6px;
    width: 32px;
    height: 32px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--muted);
    font-size: 20px;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .search-clear:hover,
  .search-clear:focus-visible {
    color: var(--text);
    background: var(--surface-alt);
  }

  .search-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    padding: 0 2px;
  }

  .search-meta-action {
    color: var(--accent);
  }
</style>
