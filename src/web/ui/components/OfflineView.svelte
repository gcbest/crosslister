<script lang="ts">
  import { appState } from '../state/app.svelte.ts';

  interface Props {
    visible: boolean;
  }

  let { visible }: Props = $props();
  let checking = $state(false);

  async function handleRetry() {
    if (checking) return;
    checking = true;
    try {
      await appState.boot();
    } finally {
      checking = false;
    }
  }
</script>

<main id="offline-view" class={['login-view', !visible && 'hidden']}>
  <section class="login-card" role="alert">
    <img src="/icon.svg" alt="Crosslister" class="login-icon" width="56" height="56" />
    <h1 id="offline-title">Can't Reach Crosslister</h1>
    <p id="offline-message" class="muted">{appState.offlineMessage}</p>
    <div class="offline-actions">
      <button
        id="offline-retry"
        type="button"
        class="btn btn-primary btn-block"
        disabled={checking}
        onclick={handleRetry}
      >
        {checking ? 'Checking…' : 'Try Again'}
      </button>
    </div>
  </section>
</main>
