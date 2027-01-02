<script lang="ts">
  import { copyText } from '../lib/api.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import Icon from './Icon.svelte';

  interface Props {
    id: string;
  }

  let { id }: Props = $props();

  let copied = $state(false);
  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    return () => {
      if (resetTimer) {
        clearTimeout(resetTimer);
        resetTimer = null;
      }
    };
  });

  async function handleCopy() {
    const ok = await copyText(id);
    if (!ok) {
      overlays.showToast('Could not copy ID.', 'error');
      return;
    }
    overlays.showToast(`Copied ID: ${id}`, 'ok', 2200);
    copied = true;
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      resetTimer = null;
      copied = false;
    }, 1800);
  }
</script>

<button
  type="button"
  class={['copy-id-btn', copied && 'copied']}
  aria-label={`Copy item ID ${id}`}
  title="Copy item ID"
  onclick={handleCopy}
>
  <span>{copied ? 'Copied' : `ID ${id}`}</span>
  <span class="copy-id-icon-wrap">
    <Icon kind={copied ? 'check' : 'copy'} class="copy-id-icon" size={13} />
  </span>
</button>

<style>
  .copy-id-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: 28px;
    padding: 2px 8px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface-alt);
    color: var(--muted);
    font-size: 12px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1.2;
    cursor: pointer;
    transition: border-color 0.12s ease, color 0.12s ease, background-color 0.12s ease, transform 0.08s ease;
  }

  .copy-id-btn:hover,
  .copy-id-btn:focus-visible {
    color: var(--text);
    border-color: var(--accent);
  }

  .copy-id-btn:active {
    transform: scale(0.97);
  }

  .copy-id-btn.copied {
    color: var(--ok);
    border-color: transparent;
    background: var(--ok-soft);
  }

  .copy-id-icon-wrap {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .copy-id-btn :global(.copy-id-icon) {
    width: 13px;
    height: 13px;
    flex-shrink: 0;
  }
</style>
