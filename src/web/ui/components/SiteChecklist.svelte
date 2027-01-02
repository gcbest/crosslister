<script lang="ts">
  import type { Platform } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';

  interface Props {
    platforms: Platform[];
    selected: Platform[];
    disabledIds?: Platform[];
    disabledLabel?: string;
    metaForPlatform?: (id: Platform, isDisabled: boolean) => string | null;
    onchange: (next: Platform[]) => void;
  }

  let {
    platforms,
    selected,
    disabledIds = [],
    disabledLabel = 'Unavailable',
    metaForPlatform,
    onchange,
  }: Props = $props();

  const disabledSet = $derived(new Set(disabledIds));
  const selectedSet = $derived(new Set(selected));
  const selectable = $derived(platforms.filter((id) => !disabledSet.has(id)));
  const selectedCount = $derived(selectable.filter((id) => selectedSet.has(id)).length);
  const allChecked = $derived(selectable.length > 0 && selectedCount === selectable.length);
  const someChecked = $derived(selectedCount > 0 && selectedCount < selectable.length);

  function toggleAll(checked: boolean) {
    const next = new Set(selected);
    if (checked) {
      for (const id of selectable) next.add(id);
    } else {
      for (const id of selectable) next.delete(id);
    }
    onchange([...next]);
  }

  function toggleOne(id: Platform, checked: boolean) {
    const next = new Set(selected);
    if (checked) next.add(id);
    else next.delete(id);
    onchange([...next]);
  }
</script>

<div class="site-checklist">
  <div class="select-all-row">
    <label class={['check-label', selectable.length === 0 && 'disabled']}>
      <input
        type="checkbox"
        class="site-checkbox"
        checked={allChecked}
        {@attach (node: HTMLInputElement) => { node.indeterminate = someChecked; }}
        disabled={selectable.length === 0}
        onchange={(event) => toggleAll((event.currentTarget as HTMLInputElement).checked)}
      />
      <span>Select all</span>
    </label>
    <span class="muted">{selectedCount} of {selectable.length} selected</span>
  </div>

  {#each platforms as id (id)}
    {const isDisabled = $derived(disabledSet.has(id))}
    {const isChecked = $derived(!isDisabled && selectedSet.has(id))}
    {const meta = $derived(metaForPlatform ? metaForPlatform(id, isDisabled) : null)}
    <label class={['site-check-item', isChecked && 'selected', isDisabled && 'disabled-site']}>
      <span class="site-check-main">
        <input
          type="checkbox"
          class="site-checkbox"
          checked={isChecked}
          disabled={isDisabled}
          onchange={(event) => toggleOne(id, (event.currentTarget as HTMLInputElement).checked)}
        />
        <strong>{appState.platformName(id)}</strong>
        {#if isDisabled}
          <span class="pill pill-muted">{disabledLabel}</span>
        {/if}
      </span>
      {#if meta}
        <span class="muted">{meta}</span>
      {/if}
    </label>
  {/each}
</div>

<style>
  .site-checklist {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .site-check-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--surface-alt);
    border: 1px solid var(--border);
    cursor: pointer;
    transition: border-color 0.12s ease, background-color 0.12s ease;
  }

  .site-check-item.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
  }

  .site-check-item.disabled-site {
    opacity: 0.6;
    cursor: not-allowed;
  }

  .site-check-main {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1;
  }
</style>
