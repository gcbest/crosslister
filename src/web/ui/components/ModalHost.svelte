<script lang="ts">
  import { listingDisplayTitle } from '../lib/format.ts';
  import {
    getCurrentPushEndpoint,
    getPushSupport,
    subscribeBrowserPush,
    unsubscribeBrowserPush,
  } from '../lib/push.ts';
  import type { PushSupportState } from '../lib/push.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';

  const modal = $derived(overlays.modal);
  const listing = $derived(
    modal && 'listingId' in modal
      ? appState.listings.find((l) => l.id === modal.listingId) ?? null
      : null,
  );

  // Drop Price modal state
  let dropUnit = $state<'$' | '%'>('$');
  let dropTarget = $state('all');
  let dropAmount = $state('');
  let dropInputEl = $state<HTMLInputElement | null>(null);
  let dropFormEl = $state<HTMLFormElement | null>(null);

  // Mark Live modal state
  let markLiveUrl = $state('');

  // Phone Push modal state (inside Marketplace Checks)
  let pushSupport = $state<PushSupportState>('unsupported');
  let pushPermission = $state<NotificationPermission>('default');
  let pushEndpoint = $state<string | null>(null);
  let pushChecking = $state(false);
  let pushBusy = $state(false);

  // Reset modal-local form inputs when switching modal payload
  $effect(() => {
    const current = modal;
    let focusRaf: number | null = null;
    let cancelled = false;
    if (current?.kind === 'drop-price') {
      dropUnit = '$';
      dropTarget = 'all';
      dropAmount = '';
      focusRaf = requestAnimationFrame(() => {
        focusRaf = null;
        if (overlays.modal === current) dropInputEl?.focus();
      });
    } else if (current?.kind === 'mark-live') {
      markLiveUrl = '';
    } else if (current?.kind === 'marketplace-checks') {
      pushSupport = getPushSupport();
      pushPermission = typeof Notification !== 'undefined' ? Notification.permission : 'default';
      pushEndpoint = null;
      if (pushSupport === 'supported') {
        pushChecking = true;
        void getCurrentPushEndpoint().then((ep) => {
          if (cancelled) return;
          pushEndpoint = ep;
          pushChecking = false;
        });
      } else {
        pushChecking = false;
      }
    }
    return () => {
      cancelled = true;
      if (focusRaf !== null) cancelAnimationFrame(focusRaf);
    };
  });

  async function enablePushAlerts() {
    const publicKey = appState.config?.webPushPublicKey;
    if (!publicKey || pushBusy) return;
    pushBusy = true;
    try {
      const sub = await subscribeBrowserPush(publicKey);
      await appState.api('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sub),
      });
      pushEndpoint = sub.endpoint;
      pushPermission = typeof Notification !== 'undefined' ? Notification.permission : 'granted';
      overlays.showToast('Push alerts enabled on this device.', 'ok');
    } catch (err) {
      pushPermission = typeof Notification !== 'undefined' ? Notification.permission : pushPermission;
      overlays.showToast(err instanceof Error ? err.message : 'Could not enable push alerts.', 'error');
    } finally {
      pushBusy = false;
    }
  }

  async function sendTestPush() {
    if (pushBusy || !pushEndpoint) return;
    pushBusy = true;
    try {
      await appState.api('/api/push/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: pushEndpoint }),
      });
      overlays.showToast('Test push notification sent.', 'ok');
    } catch (err) {
      overlays.showToast(err instanceof Error ? err.message : 'Could not send test push.', 'error');
    } finally {
      pushBusy = false;
    }
  }

  async function disablePushAlerts() {
    if (pushBusy) return;
    pushBusy = true;
    try {
      const ep = (await unsubscribeBrowserPush()) ?? pushEndpoint;
      if (ep) {
        await appState.api('/api/push/unsubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: ep }),
        }).catch(() => {
          // Local subscription is already removed.
        });
      }
      pushEndpoint = null;
      overlays.showToast('Push alerts disabled on this device.', 'info');
    } catch (err) {
      overlays.showToast(err instanceof Error ? err.message : 'Could not disable push alerts.', 'error');
    } finally {
      pushBusy = false;
    }
  }

  // Close listing-scoped modals if the listing disappears via SSE
  $effect(() => {
    if (modal && 'listingId' in modal && !listing) {
      overlays.closeModal();
    }
  });

  const modalTitle = $derived.by(() => {
    if (!modal) return '';
    switch (modal.kind) {
      case 'marketplace-checks':
        return 'Marketplace Checks';
      case 'drop-price':
        return 'Lower Price';
      case 'site-action':
        return modal.action === 'sold' ? 'Mark as Sold' : 'Delist from Sites';
      case 'discard-confirm':
        return 'Discard Draft?';
      case 'delete-listing':
        return 'Delete from List?';
      case 'mark-live':
        return `Mark ${appState.platformName(modal.platform)} as Live`;
    }
  });

  function buildDropCommand(andUpdate: boolean): string {
    const val = dropAmount.trim();
    const amountText = dropUnit === '%' ? `${val}%` : `$${val}`;
    const base = dropTarget === 'all' ? `drop ${amountText}` : `drop ${dropTarget} ${amountText}`;
    return andUpdate ? `${base}, update` : base;
  }

  async function submitDrop(andUpdate: boolean) {
    if (dropFormEl && !dropFormEl.reportValidity()) return;
    if (!listing || !dropAmount.trim()) return;
    const cmd = buildDropCommand(andUpdate);
    overlays.closeModal();
    await appState.sendCommand(listing.id, cmd);
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (
      event.key === 'Escape' &&
      modal &&
      !event.defaultPrevented &&
      !overlays.lightboxOpen &&
      !overlays.cropper &&
      !overlays.camera
    ) {
      event.preventDefault();
      overlays.closeModal();
    }
  }

  async function submitMarkLive(event: SubmitEvent) {
    event.preventDefault();
    if (!modal || modal.kind !== 'mark-live') return;
    const url = markLiveUrl.trim();
    const cmd = url ? `live ${modal.platform} ${url}` : `live ${modal.platform}`;
    overlays.closeModal();
    await appState.sendCommand(modal.listingId, cmd);
  }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<div
  id="modal-backdrop"
  class={['modal-backdrop', !modal && 'hidden']}
  role="dialog"
  aria-modal="true"
  aria-labelledby="modal-title"
  tabindex="-1"
  onclick={(event) => {
    if (event.target === event.currentTarget) overlays.closeModal();
  }}
>
  <div class="modal-sheet">
    <div class="modal-header">
      <h2 id="modal-title">{modalTitle}</h2>
      <button
        id="modal-close"
        type="button"
        class="btn btn-ghost btn-sm"
        aria-label="Close"
        onclick={() => overlays.closeModal()}
      >Close</button>
    </div>

    <div id="modal-body" class="modal-body">
      {#if modal?.kind === 'marketplace-checks'}
        {const scheduleText = $derived(appState.marketplaceChecksScheduleText())}
        <div class="stack">
          <p class="muted" style="margin:0">
            Read-only checks across all sites that pull updates into Crosslister. To send your Crosslister edits out to sites, open a listing and use "Push Edits".
          </p>
          <div class="stack-sm">
            <button
              type="button"
              class="action-btn"
              onclick={() => {
                overlays.closeModal();
                void appState.triggerStatusRefresh();
              }}
            >
              <span class="action-btn-title">Refresh Status &amp; Prices</span>
              <span class="action-btn-desc">Pull drafts you published live or prices you changed in marketplace apps into Crosslister (read-only)</span>
            </button>
            <button
              type="button"
              class="action-btn"
              onclick={() => {
                overlays.closeModal();
                void appState.triggerCheckSales();
              }}
            >
              <span class="action-btn-title">Check Sales</span>
              <span class="action-btn-desc">Check marketplaces for recent sales and auto-delist sold items on other sites</span>
            </button>
          </div>
          {#if scheduleText}
            <p class="muted" style="margin:0;font-size:12.5px">{scheduleText}</p>
          {/if}

          {#if appState.config?.webPushPublicKey}
            <div class="push-alerts-section">
              <div class="push-alerts-header">
                <span class="action-btn-title">Phone Push Alerts</span>
                {#if pushEndpoint}
                  <span class="push-status-pill">On</span>
                {/if}
              </div>
              {#if pushChecking}
                <p class="muted" style="margin:0;font-size:12.5px">Checking push status…</p>
              {:else if pushSupport === 'ios-install-required'}
                <p class="muted" style="margin:0;font-size:12.5px">
                  On iPhone/iPad, tap Share → Add to Home Screen, then open the installed app to enable push alerts.
                </p>
              {:else if pushSupport === 'insecure'}
                <p class="muted" style="margin:0;font-size:12.5px">
                  Push alerts require HTTPS (open Crosslister over HTTPS or localhost).
                </p>
              {:else if pushSupport === 'unsupported'}
                <p class="muted" style="margin:0;font-size:12.5px">
                  Push notifications are not supported in this browser.
                </p>
              {:else if pushPermission === 'denied'}
                <p class="muted" style="margin:0;font-size:12.5px">
                  Notifications are blocked for this site. Allow them in your browser or OS settings, then reopen this menu.
                </p>
              {:else if pushEndpoint}
                <p class="muted" style="margin:0;font-size:12.5px">
                  This device will receive push alerts when a site needs sign-in or a sale needs attention.
                </p>
                <div class="modal-actions">
                  <button
                    type="button"
                    class="btn btn-secondary btn-sm"
                    disabled={pushBusy}
                    onclick={() => void sendTestPush()}
                  >Send Test</button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    disabled={pushBusy}
                    onclick={() => void disablePushAlerts()}
                  >Disable</button>
                </div>
              {:else}
                <button
                  type="button"
                  class="action-btn"
                  disabled={pushBusy}
                  onclick={() => void enablePushAlerts()}
                >
                  <span class="action-btn-title">{pushBusy ? 'Enabling…' : 'Enable Push Alerts'}</span>
                  <span class="action-btn-desc">Get notified on this device when eBay, Mercari, or Etsy needs sign-in on your computer</span>
                </button>
              {/if}
            </div>
          {/if}
        </div>

      {:else if modal?.kind === 'drop-price' && listing}
        {const hasOnSite = $derived(listing.trackedPlatforms.some((p) => {
          const st = listing.platforms[p]?.status;
          return st === 'published' || st === 'draft';
        }))}
        <form
          bind:this={dropFormEl}
          class="stack"
          onsubmit={(event) => {
            event.preventDefault();
            void submitDrop(false);
          }}
        >
          <div class="stack-sm">
            <span class="muted">Amount type</span>
            <div class="chip-row">
              <button
                type="button"
                class={['chip', dropUnit === '$' && 'selected']}
                onclick={() => (dropUnit = '$')}
              >Dollar ($)</button>
              <button
                type="button"
                class={['chip', dropUnit === '%' && 'selected']}
                onclick={() => (dropUnit = '%')}
              >Percent (%)</button>
            </div>
          </div>

          <label class="field">
            <span>{dropUnit === '%' ? 'Percent off' : 'Dollars off'}</span>
            <input
              bind:this={dropInputEl}
              value={dropAmount}
              oninput={(event) => (dropAmount = event.currentTarget.value)}
              type="number"
              step="0.01"
              min="0.01"
              inputmode="decimal"
              placeholder="5"
              required
            />
          </label>

          <div class="stack-sm">
            <span class="muted">Apply to</span>
            <div class="chip-row">
              <button
                type="button"
                class={['chip', dropTarget === 'all' && 'selected']}
                onclick={() => (dropTarget = 'all')}
              >All sites</button>
              {#each listing.trackedPlatforms as p (p)}
                <button
                  type="button"
                  class={['chip', dropTarget === p && 'selected']}
                  onclick={() => (dropTarget = p)}
                >{appState.platformName(p)}</button>
              {/each}
            </div>
          </div>

          <div class="row">
            <button type="submit" class="btn btn-primary" style="flex:1">Update Draft Price</button>
            {#if hasOnSite}
              <button
                type="button"
                class="btn btn-ok"
                style="flex:1"
                onclick={() => void submitDrop(true)}
              >Lower &amp; Push to Sites</button>
            {/if}
          </div>
        </form>

      {:else if modal?.kind === 'site-action' && listing}
        {const isSold = $derived(modal.action === 'sold')}
        {const activeSites = $derived(listing.trackedPlatforms.filter((p) => {
          const st = listing.platforms[p]?.status;
          return st === 'published' || st === 'draft';
        }))}
        {const candidateSites = $derived(activeSites.length > 0 ? activeSites : listing.trackedPlatforms)}
        <div class="stack-sm">
          <p class="muted">
            {isSold
              ? 'Choose where it sold to automatically delist it from your other active site(s), or mark it sold everywhere.'
              : 'Choose a single site to take this listing down from, or delist from all active sites.'}
          </p>
          {#each candidateSites as p (p)}
            <button
              type="button"
              class="btn btn-secondary btn-block"
              onclick={() => {
                const cmd = `${modal.action} ${p}`;
                overlays.closeModal();
                void appState.sendCommand(listing.id, cmd);
              }}
            >
              {isSold ? `Sold on ${appState.platformName(p)}` : `Delist from ${appState.platformName(p)}`}
            </button>
          {/each}
          {#if candidateSites.length > 1 || isSold}
            <button
              type="button"
              class={['btn', isSold ? 'btn-primary' : 'btn-danger', 'btn-block']}
              onclick={() => {
                const cmd = modal.action;
                overlays.closeModal();
                void appState.sendCommand(listing.id, cmd);
              }}
            >
              {isSold ? 'Sold (Delist from All Sites)' : 'Delist from All Active Sites'}
            </button>
          {/if}
        </div>

      {:else if modal?.kind === 'discard-confirm' && listing}
        <div class="stack">
          <p class="muted">
            {listing.importFrom?.status === 'done'
              ? `This will cancel cross-listing. Your original ${appState.platformName(listing.importFrom.platform)} listing will be left alone.`
              : 'This will cancel the draft so it is removed from your open listings. Nothing has been posted to any site.'}
          </p>
          <div class="row">
            <button
              type="button"
              class="btn btn-secondary"
              style="flex:1"
              onclick={() => overlays.closeModal()}
            >Keep Draft</button>
            <button
              type="button"
              class="btn btn-danger"
              style="flex:1"
              onclick={() => {
                overlays.closeModal();
                void appState.sendCommand(listing.id, 'cancel');
              }}
            >Discard Draft</button>
          </div>
        </div>

      {:else if modal?.kind === 'delete-listing' && listing}
        {const title = $derived(listingDisplayTitle(listing))}
        {const onSitePlatforms = $derived(listing.trackedPlatforms.filter((p) => {
          const st = listing.platforms[p]?.status;
          return st === 'published' || st === 'draft';
        }))}
        {const onSiteNames = $derived(onSitePlatforms.map((p) => appState.platformName(p)).join(' and '))}
        <div class="stack">
          <p class="muted">
            {onSitePlatforms.length > 0
              ? `This removes "${title}" and its saved photos from Crosslister only. It will NOT delist or delete it on ${onSiteNames}, and Crosslister will stop watching it for sales.`
              : `This permanently removes "${title}" and its saved photos from Crosslister. This cannot be undone.`}
          </p>
          <div class="row">
            <button
              type="button"
              class="btn btn-secondary"
              style="flex:1"
              onclick={() => overlays.closeModal()}
            >Keep</button>
            <button
              type="button"
              class="btn btn-danger"
              style="flex:1"
              onclick={() => {
                overlays.closeModal();
                void appState.deleteListing(listing.id);
              }}
            >Delete Listing</button>
          </div>
        </div>

      {:else if modal?.kind === 'mark-live'}
        {const name = $derived(appState.platformName(modal.platform))}
        <form class="stack" onsubmit={submitMarkLive}>
          <p class="muted">
            Already published this {name} draft yourself? Mark it live now, or tap "Checks" → "Refresh Status &amp; Prices" to pull newly live listings &amp; price changes automatically.
          </p>
          <label class="field">
            <span>Listing URL (optional)</span>
            <input type="url" bind:value={markLiveUrl} placeholder={`Optional live ${name} URL`} />
          </label>
          <button type="submit" class="btn btn-ok btn-block">Mark {name} as Live</button>
        </form>
      {/if}
    </div>
  </div>
</div>

<style>
  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: rgba(15, 23, 42, 0.55);
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding: 12px;
  }

  @media (min-width: 600px) {
    .modal-backdrop {
      align-items: center;
    }
  }

  .modal-sheet {
    width: 100%;
    max-width: 460px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 16px;
    padding-bottom: calc(16px + env(safe-area-inset-bottom));
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.25);
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
  }

  .modal-header h2 {
    margin: 0;
    font-size: 17px;
  }

  .push-alerts-section {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-top: 12px;
    border-top: 1px solid var(--border);
  }

  .push-alerts-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .push-status-pill {
    font-size: 11px;
    font-weight: 600;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--ok-bg, rgba(22, 163, 74, 0.14));
    color: var(--ok, #16a34a);
  }
</style>
