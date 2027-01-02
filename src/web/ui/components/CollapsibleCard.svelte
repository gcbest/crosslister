<script lang="ts">
  import type { Snippet } from 'svelte';
  import { appState } from '../state/app.svelte.ts';

  interface Props {
    id?: string;
    sectionKey: string;
    title: string;
    bodyClass?: string;
    defaultOpen?: boolean;
    forceOpen?: boolean;
    extraClass?: string;
    meta?: Snippet;
    children: Snippet;
    ontoggle?: (open: boolean) => void;
  }

  let {
    id,
    sectionKey,
    title,
    bodyClass = 'stack-sm',
    defaultOpen = true,
    forceOpen = false,
    extraClass = '',
    meta,
    children,
    ontoggle,
  }: Props = $props();

  let detailsEl: HTMLDetailsElement | null = null;
  const isOpen = $derived(forceOpen ? true : appState.getDetailSectionOpen(sectionKey, defaultOpen));

  function handleToggle() {
    if (!detailsEl) return;
    if (!forceOpen && detailsEl.open !== isOpen) {
      appState.setDetailSectionOpen(sectionKey, detailsEl.open);
    }
    ontoggle?.(detailsEl.open);
  }
</script>

<details
  {id}
  bind:this={detailsEl}
  class={['card', 'collapsible-card', extraClass || false]}
  open={isOpen}
  ontoggle={handleToggle}
>
  <summary class="collapsible-summary">
    <h3>{title}</h3>
    <span class="collapsible-summary-meta">
      {#if meta}{@render meta()}{/if}
      <span class="collapsible-chevron" aria-hidden="true">›</span>
    </span>
  </summary>
  <div class={`collapsible-body ${bodyClass}`}>
    {@render children()}
  </div>
</details>

<style>
  .collapsible-card[open] > .collapsible-body {
    margin-top: 12px;
  }

  .collapsible-summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    list-style: none;
    user-select: none;
  }

  .collapsible-summary h3 {
    margin: 0;
    font-size: 15px;
  }

  .collapsible-summary::-webkit-details-marker {
    display: none;
  }

  .collapsible-summary-meta {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .collapsible-chevron {
    display: inline-block;
    font-size: 18px;
    line-height: 1;
    color: var(--muted);
    transition: transform 0.15s ease;
  }

  .collapsible-card[open] > .collapsible-summary .collapsible-chevron {
    transform: rotate(90deg);
  }
</style>
