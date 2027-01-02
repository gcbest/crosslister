<script lang="ts">
  import { overlays } from '../state/overlays.svelte.ts';
</script>

<div id="toast-container" class="toast-container" aria-live="polite">
  {#each overlays.toasts as toast (toast.id)}
    <div class={`toast ${toast.kind === 'success' ? 'ok' : toast.kind}`}>{toast.message}</div>
  {/each}
</div>

<style>
  .toast-container {
    position: fixed;
    top: calc(64px + env(safe-area-inset-top));
    left: 50%;
    transform: translateX(-50%);
    width: calc(100% - 28px);
    max-width: 460px;
    z-index: 70;
    display: flex;
    flex-direction: column;
    gap: 8px;
    pointer-events: none;
  }

  .toast {
    background: var(--text);
    color: var(--bg);
    padding: 10px 14px;
    border-radius: var(--radius-sm);
    font-size: 13px;
    font-weight: 600;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.2);
    pointer-events: auto;
  }

  .toast.error {
    background: var(--danger);
    color: #ffffff;
  }

  .toast.ok {
    background: var(--ok);
    color: #ffffff;
  }
</style>
