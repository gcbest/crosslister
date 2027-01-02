<script lang="ts">
  import type { WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import CollapsibleCard from './CollapsibleCard.svelte';

  interface Props {
    listing: WebListing;
  }

  let { listing }: Props = $props();

  let commandText = $state('');
  let sending = $state(false);

  async function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    const text = commandText.trim();
    if (!text || sending) return;
    sending = true;
    try {
      await appState.sendCommand(listing.id, text);
      commandText = '';
    } finally {
      sending = false;
    }
  }
</script>

<CollapsibleCard sectionKey="command" title="Command / AI Edit">
  <form class="command-form" onsubmit={handleSubmit}>
    <input
      type="text"
      bind:value={commandText}
      placeholder='AI edit or command (e.g. "drop 10%", "mention original box")'
    />
    <button type="submit" class="btn btn-primary" disabled={sending}>
      {sending ? '…' : 'Send'}
    </button>
  </form>
</CollapsibleCard>

<style>
  .command-form {
    display: flex;
    gap: 8px;
  }

  .command-form input {
    flex: 1;
    min-width: 0;
    min-height: 44px;
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface-alt);
    font-size: 16px;
  }
</style>
