<script lang="ts">
  import { formatDateTime } from '../lib/format.ts';
  import { appState } from '../state/app.svelte.ts';
  import LinkifiedText from './LinkifiedText.svelte';

  interface Props {
    listingId?: string;
  }

  let { listingId }: Props = $props();

  let listEl = $state<HTMLDivElement | null>(null);

  const entries = $derived(
    listingId
      ? appState.activity.filter((e) => e.listingId === listingId)
      : [...appState.activity].reverse(),
  );

  $effect(() => {
    const lastId = entries.at(-1)?.id;
    if (listingId && listEl && lastId) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  });
</script>

<details
  class="card activity-card"
  ontoggle={(event) => {
    if (listingId && (event.currentTarget as HTMLDetailsElement).open && listEl) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }}
>
  <summary class="activity-summary">
    <h3>{listingId ? 'Thread & Activity Log' : 'Recent Activity & Alerts'}</h3>
    <span class="activity-summary-meta">
      <span id="activity-count" class="muted activity-count">
        {entries.length === 0 ? '' : String(entries.length)}
      </span>
      <span class="activity-chevron" aria-hidden="true">›</span>
    </span>
  </summary>
  <div id="activity-list" bind:this={listEl} class="activity-list">
    {#if entries.length === 0}
      <p class="muted">No messages yet.</p>
    {:else}
      {#each entries as entry (entry.id)}
        {const itemListing = $derived(
          !listingId && entry.listingId
            ? appState.listings.find((l) => l.id === entry.listingId) ?? null
            : null)}
        <div class={`activity-item ${entry.role}`}>
          <div class="activity-meta">
            <span>{entry.role === 'user' ? 'You' : 'Crosslister'}</span>
            <span>{formatDateTime(entry.at)}</span>
          </div>
          <div><LinkifiedText text={entry.text} /></div>
          {#if itemListing}
            <div style="margin-top:6px">
              <a href={`#/listing/${encodeURIComponent(itemListing.id)}`}>
                Open: {itemListing.draft?.title || itemListing.id}
              </a>
            </div>
          {/if}
        </div>
      {/each}
    {/if}
  </div>
</details>

<style>
  .activity-card[open] .activity-list {
    margin-top: 12px;
  }

  .activity-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    list-style: none;
    user-select: none;
  }

  .activity-summary h3 {
    margin: 0;
    font-size: 15px;
  }

  .activity-summary::-webkit-details-marker {
    display: none;
  }

  .activity-summary-meta {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .activity-count {
    font-size: 12px;
    font-weight: 600;
  }

  .activity-chevron {
    display: inline-block;
    font-size: 18px;
    line-height: 1;
    color: var(--muted);
    transition: transform 0.15s ease;
  }

  .activity-card[open] .activity-chevron {
    transform: rotate(90deg);
  }

  .activity-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: 420px;
    overflow-y: auto;
  }

  .activity-item {
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface-alt);
    font-size: 13px;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .activity-item.user {
    background: var(--accent-soft);
    border-color: transparent;
    margin-left: 16px;
  }

  .activity-meta {
    display: flex;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    color: var(--muted);
    margin-bottom: 4px;
  }
</style>
