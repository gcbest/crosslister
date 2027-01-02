<script lang="ts">
  import { networkHelpMessage } from '../lib/api.ts';
  import type { WebAlert } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';

  let refreshingApp = $state(false);
  let runningAlertId = $state<string | null>(null);

  const sseTitle = $derived(
    appState.sseState === 'connected'
      ? 'Live updates connected'
      : appState.sseState === 'offline'
        ? 'Disconnected — reconnecting…'
        : 'Connecting…',
  );

  const networkText = $derived(
    appState.networkUnreachable ? networkHelpMessage({ short: true }) : "Can't reach Crosslister. Check your internet connection and try again.",
  );

  function handleRefreshApp() {
    if (appState.draftDirty && !window.confirm('You have unsaved draft changes. Refresh anyway?')) return;
    refreshingApp = true;
    window.location.reload();
  }

  async function handleAlertAction(alert: WebAlert) {
    const syncOnly = Array.isArray(alert.scopes) && alert.scopes.length === 1 && alert.scopes[0] === 'status sync';
    runningAlertId = alert.id;
    try {
      if (syncOnly) await appState.triggerStatusRefresh();
      else await appState.triggerCheckSales();
    } finally {
      if (runningAlertId === alert.id) runningAlertId = null;
    }
  }
</script>

<header class="topbar">
  <div class="topbar-inner">
    <button
      id="nav-home"
      type="button"
      class="brand-btn"
      aria-label="Home"
      onclick={() => appState.navigate('#/')}
    >
      <img src="/icon.svg" alt="" width="28" height="28" />
      <span class="brand-title">Crosslister</span>
      <span
        id="sse-dot"
        class={['sse-dot', appState.sseState === 'connected' && 'connected', appState.sseState === 'offline' && 'offline']}
        title={sseTitle}
      ></span>
    </button>
    <div class="topbar-actions">
      <button
        id="btn-marketplace-checks"
        type="button"
        class="btn btn-secondary btn-sm"
        aria-haspopup="dialog"
        onclick={() => overlays.openModal({ kind: 'marketplace-checks' })}
      >Checks ▾</button>
      <button
        id="btn-new"
        type="button"
        class="btn btn-primary btn-sm"
        onclick={() => appState.navigate('#/new')}
      >+ New</button>
      <button
        id="btn-logout"
        type="button"
        class={['btn btn-ghost btn-sm', !appState.config?.authEnabled && 'hidden']}
        title="Sign out"
        onclick={() => void appState.logout()}
      >Out</button>
    </div>
  </div>

  <div
    id="network-banner"
    class={['network-banner', !appState.networkUnreachable && 'hidden']}
    role="alert"
    aria-live="assertive"
  >
    <div class="network-banner-inner">
      <span id="network-banner-text">{networkText}</span>
      <button
        id="btn-retry-connection"
        type="button"
        class="btn btn-secondary btn-sm"
        disabled={appState.retryingConnection}
        onclick={() => void appState.retryConnection()}
      >{appState.retryingConnection ? 'Checking…' : 'Retry'}</button>
    </div>
  </div>

  <div
    id="alert-banner"
    class={['alert-banner', appState.alerts.length === 0 && 'hidden']}
    role="alert"
    aria-live="assertive"
  >
    <div id="alert-banner-inner" class="alert-banner-inner">
      {#if appState.alerts.length > 0}
        <div class="alert-banner-list">
          {#each appState.alerts as alert (alert.id)}
            {const syncOnly = $derived(Array.isArray(alert.scopes) && alert.scopes.length === 1 && alert.scopes[0] === 'status sync')}
            <div class="alert-banner-item">
              <div class="alert-banner-copy">
                <span class="alert-banner-title">{alert.title || 'Action required'}</span>
                {#if alert.detail}
                  <span class="alert-banner-detail">{alert.detail}</span>
                {/if}
              </div>
              {#if alert.kind === 'platform'}
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  disabled={runningAlertId === alert.id}
                  onclick={() => void handleAlertAction(alert)}
                >{syncOnly ? 'Refresh Status' : 'Check Sales'}</button>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  </div>

  <div
    id="update-banner"
    class={['update-banner', !appState.updateAvailable && 'hidden']}
    role="status"
    aria-live="polite"
  >
    <div class="update-banner-inner">
      <span>A new version of Crosslister is available.</span>
      <button
        id="btn-refresh-app"
        type="button"
        class="btn btn-primary btn-sm"
        disabled={refreshingApp}
        onclick={handleRefreshApp}
      >{refreshingApp ? 'Refreshing…' : 'Refresh'}</button>
    </div>
  </div>
</header>

<style>
  .topbar {
    position: sticky;
    top: 0;
    z-index: 30;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    padding-top: env(safe-area-inset-top);
  }

  .topbar-inner {
    max-width: 760px;
    margin: 0 auto;
    padding: 10px 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .brand-btn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    border: 0;
    background: transparent;
    padding: 4px 2px;
    cursor: pointer;
    font-weight: 700;
    font-size: 17px;
  }

  .topbar-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 6px;
  }

  .topbar-actions :global(.btn-sm) {
    white-space: nowrap;
  }

  @media (max-width: 360px) {
    .topbar-inner {
      padding: 10px 10px;
      gap: 6px;
    }

    .brand-title {
      display: none;
    }

    .topbar-actions {
      gap: 5px;
    }

    .topbar-actions :global(.btn-sm) {
      padding: 6px 8px;
      font-size: 12.5px;
    }
  }

  .network-banner {
    background: var(--warn-soft);
    border-top: 1px solid var(--border);
  }

  .network-banner-inner {
    max-width: 760px;
    margin: 0 auto;
    padding: 8px 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13px;
    font-weight: 600;
    color: var(--warn);
  }

  .network-banner-inner :global(.btn) {
    flex-shrink: 0;
  }

  .alert-banner {
    background: var(--danger-soft);
    border-top: 1px solid var(--border);
  }

  .alert-banner-inner {
    max-width: 760px;
    margin: 0 auto;
    padding: 8px 14px;
  }

  .alert-banner-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .alert-banner-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    color: var(--danger);
  }

  .alert-banner-copy {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .alert-banner-title {
    font-size: 13px;
    font-weight: 700;
    line-height: 1.3;
  }

  .alert-banner-detail {
    font-size: 12px;
    font-weight: 500;
    line-height: 1.3;
    opacity: 0.9;
    overflow-wrap: anywhere;
  }

  .alert-banner-item :global(.btn) {
    flex-shrink: 0;
  }

  .update-banner {
    background: var(--accent-soft);
    border-top: 1px solid var(--border);
  }

  .update-banner-inner {
    max-width: 760px;
    margin: 0 auto;
    padding: 8px 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 13px;
    font-weight: 600;
    color: var(--accent);
  }

  .update-banner-inner :global(.btn) {
    flex-shrink: 0;
  }

  .sse-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--warn);
    display: inline-block;
    flex-shrink: 0;
  }

  .sse-dot.connected {
    background: var(--ok);
  }

  .sse-dot.offline {
    background: var(--danger);
  }
</style>
