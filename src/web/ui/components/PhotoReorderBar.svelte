<script lang="ts">
  import Icon from './Icon.svelte';

  interface Props {
    active: boolean;
    showCoverBadge?: boolean;
    saving?: boolean;
    ontoggle: () => void;
  }

  let { active, showCoverBadge = true, saving = false, ontoggle }: Props = $props();

  const hintText = $derived(
    saving
      ? 'Saving photo order…'
      : active
        ? showCoverBadge
          ? 'Drag photos to reorder · First photo is the cover'
          : 'Drag photos to reorder'
        : showCoverBadge
          ? 'First photo is the cover'
          : 'Tap a photo to preview',
  );
</script>

<div class="photo-reorder-bar">
  <p class="photo-reorder-hint">{hintText}</p>
  <button
    type="button"
    class={[
      'btn',
      active ? 'btn-primary' : 'btn-secondary',
      'btn-xs',
      'photo-reorder-toggle',
      active && 'active',
    ]}
    aria-pressed={active ? 'true' : 'false'}
    title={active ? 'Finish reordering photos' : 'Enable drag-and-drop photo reordering'}
    disabled={saving}
    onclick={ontoggle}
  >
    {#if !active}
      <Icon kind="grip" class="photo-reorder-toggle-icon" size={14} />
    {/if}
    <span>{active ? 'Done' : 'Reorder'}</span>
  </button>
</div>

<style>
  .photo-reorder-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .photo-reorder-hint {
    margin: 0;
    font-size: 12px;
    color: var(--muted);
    flex: 1;
    min-width: 0;
  }

  .photo-reorder-toggle {
    flex-shrink: 0;
  }

  .photo-reorder-toggle :global(.photo-reorder-toggle-icon) {
    width: 14px;
    height: 14px;
    pointer-events: none;
  }
</style>
