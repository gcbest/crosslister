<script lang="ts">
  import { isListingDeletable, isListingUpdating } from '../lib/format.ts';
  import type { WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import CollapsibleCard from './CollapsibleCard.svelte';

  interface Props {
    listing: WebListing;
  }

  interface ActionItem {
    title: string;
    description: string;
    variant?: 'default' | 'warn' | 'danger';
    onclick: () => void;
  }

  interface ActionGroup {
    label: string;
    buttons: ActionItem[];
  }

  let { listing }: Props = $props();

  const busy = $derived(listing.status === 'publishing' || isListingUpdating(listing));
  const trackedStates = $derived(
    listing.trackedPlatforms.map((p) => listing.platforms[p]).filter((s) => Boolean(s)),
  );
  const managedStates = $derived(
    listing.managedPlatforms.map((p) => listing.platforms[p]).filter((s) => Boolean(s)),
  );
  const hasOnSite = $derived(
    trackedStates.some((s) => s?.status === 'published' || s?.status === 'draft'),
  );
  const hasManagedOnSite = $derived(
    managedStates.some((s) => s?.status === 'published' || s?.status === 'draft'),
  );
  const hasDelistOwed = $derived(trackedStates.some((s) => Boolean(s?.delist)));
  const hasUpdateFailed = $derived(
    trackedStates.some((s) => s?.update && (s.update.status === 'error' || s.update.status === 'needs_human')),
  );
  const hasPublishFailed = $derived(
    trackedStates.some((s) => s?.status === 'error' || s?.status === 'needs_human'),
  );
  const isClosed = $derived(
    listing.status === 'sold' || listing.status === 'delisted' || listing.status === 'cancelled',
  );

  const groups = $derived.by<ActionGroup[]>(() => {
    const out: ActionGroup[] = [];

    const retryButtons: ActionItem[] = [];
    if (!busy && listing.status !== 'drafting') {
      if (hasDelistOwed) {
        retryButtons.push({
          title: 'Retry Delisting',
          description: 'Try taking this item off remaining sites again',
          variant: 'warn',
          onclick: () => void appState.sendCommand(listing.id, 'retry'),
        });
      } else if (hasUpdateFailed) {
        retryButtons.push({
          title: 'Retry Push',
          description: 'Retry pushing failed edits to your listings',
          variant: 'warn',
          onclick: () => void appState.sendCommand(listing.id, 'retry'),
        });
      } else if (listing.status === 'error' && listing.importFrom && listing.importFrom.status !== 'done') {
        retryButtons.push({
          title: 'Retry Import',
          description: `Try reading the ${appState.platformName(listing.importFrom.platform)} listing again`,
          variant: 'warn',
          onclick: () => void appState.sendCommand(listing.id, 'retry'),
        });
      } else if (listing.status === 'error') {
        retryButtons.push({
          title: 'Retry Drafting',
          description: 'Try generating the AI draft from your photos again',
          variant: 'warn',
          onclick: () => void appState.sendCommand(listing.id, 'retry'),
        });
      } else if (hasPublishFailed) {
        retryButtons.push({
          title: 'Retry Failed Sites',
          description: 'Retry listing on sites that failed or needed attention',
          variant: 'warn',
          onclick: () => void appState.sendCommand(listing.id, 'retry'),
        });
      }
    }
    if (retryButtons.length > 0) out.push({ label: 'Needs Attention', buttons: retryButtons });

    const manageButtons: ActionItem[] = [];
    if (listing.draft && !isClosed && listing.status !== 'drafting' && !busy) {
      if (hasOnSite) {
        manageButtons.push(
          {
            title: 'Push Edits to Sites',
            description: 'Send your saved Crosslister edits & photos out to live or draft listings',
            onclick: () => void appState.sendCommand(listing.id, 'update'),
          },
          {
            title: 'Refresh Status from Sites',
            description: 'Pull live status & price changes made in marketplace apps into Crosslister (read-only)',
            onclick: () => void appState.triggerStatusRefresh(),
          },
        );
      }
      manageButtons.push({
        title: 'Lower Price…',
        description: 'Drop the price by a dollar amount or percentage',
        onclick: () => overlays.openModal({ kind: 'drop-price', listingId: listing.id }),
      });
    }
    if (manageButtons.length > 0) out.push({ label: 'Update & Refresh', buttons: manageButtons });

    if (listing.draft) {
      out.push({
        label: 'Reuse',
        buttons: [
          {
            title: 'Use as Template',
            description: 'Create a new listing pre-filled with this item’s details and photos',
            onclick: () => appState.startFromTemplate(listing),
          },
        ],
      });
    }

    const closeButtons: ActionItem[] = [];
    if (!isClosed && listing.status !== 'drafting' && !busy && hasOnSite) {
      closeButtons.push(
        {
          title: 'Mark as Sold…',
          description: 'Record where it sold and delist from other sites',
          onclick: () => overlays.openModal({ kind: 'site-action', listingId: listing.id, action: 'sold' }),
        },
        {
          title: 'Delist from Sites…',
          description: 'Take this listing down from one or all sites',
          variant: 'danger',
          onclick: () => overlays.openModal({ kind: 'site-action', listingId: listing.id, action: 'delist' }),
        },
      );
    }

    if (!isClosed && !hasManagedOnSite) {
      if (listing.status === 'publishing' && !listing.cancelRequested) {
        closeButtons.push({
          title: 'Stop Remaining Sites',
          description: 'Cancel any sites that have not started publishing yet',
          variant: 'danger',
          onclick: () => void appState.sendCommand(listing.id, 'cancel'),
        });
      } else if (listing.status === 'drafting' && listing.importFrom && !listing.cancelRequested) {
        closeButtons.push({
          title: 'Cancel Import',
          description: 'Stop reading this link; nothing will be cross-listed',
          variant: 'danger',
          onclick: () => void appState.sendCommand(listing.id, 'cancel'),
        });
      } else if (listing.status !== 'drafting' && !busy) {
        closeButtons.push({
          title: 'Discard Draft',
          description: 'Cancel this item before listing it anywhere',
          variant: 'danger',
          onclick: () => overlays.openModal({ kind: 'discard-confirm', listingId: listing.id }),
        });
      }
    }

    if (isListingDeletable(listing)) {
      closeButtons.push({
        title: 'Delete from List',
        description: hasOnSite
          ? 'Remove from Crosslister only (does not delist on marketplaces)'
          : 'Permanently remove this listing and its saved photos from Crosslister',
        variant: 'danger',
        onclick: () => overlays.openModal({ kind: 'delete-listing', listingId: listing.id }),
      });
    }
    if (closeButtons.length > 0) {
      out.push({ label: isClosed ? 'Remove Listing' : 'Close Listing', buttons: closeButtons });
    }

    return out;
  });

  const statusNote = $derived.by(() => {
    if (listing.status === 'drafting') {
      return listing.importFrom
        ? 'Importing listing details… Actions will appear once finished.'
        : 'Finding a recently sold eBay comp and generating draft from your photos… Actions will appear once ready.';
    }
    if (listing.status === 'publishing') {
      return listing.cancelRequested ? 'Stopping after the current site finishes…' : 'Publishing in progress…';
    }
    if (isListingUpdating(listing)) {
      return 'Pushing edits to your listings…';
    }
    if (isClosed) {
      return `This listing is ${listing.status}. No further actions needed.`;
    }
    return 'No actions available right now.';
  });
</script>

<CollapsibleCard sectionKey="actions" title="Listing Actions">
  {#if groups.length === 0}
    <p class="muted" style="margin:0">{statusNote}</p>
  {:else}
    {#each groups as group (group.label)}
      <div class="action-group">
        <div class="action-group-label">{group.label}</div>
        <div class="action-list">
          {#each group.buttons as btn (btn.title)}
            <button
              type="button"
              class={[
                'action-btn',
                btn.variant === 'warn' && 'action-btn-warn',
                btn.variant === 'danger' && 'action-btn-danger',
              ]}
              onclick={btn.onclick}
            >
              <span class="action-btn-title">{btn.title}</span>
              <span class="action-btn-desc">{btn.description}</span>
            </button>
          {/each}
        </div>
      </div>
    {/each}
  {/if}
</CollapsibleCard>

<style>
  .action-group {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .action-group + .action-group {
    padding-top: 10px;
    border-top: 1px solid var(--border);
  }

  .action-group-label {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
  }

  .action-list {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }

  @media (max-width: 480px) {
    .action-list {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
