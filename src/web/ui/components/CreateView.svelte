<script lang="ts">
  import type { CreateTab } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { createState } from '../state/create.svelte.ts';
  import CreateLinkForm from './CreateLinkForm.svelte';
  import CreatePhotosForm from './CreatePhotosForm.svelte';
  import CreateTemplateForm from './CreateTemplateForm.svelte';

  function switchTab(tab: CreateTab) {
    createState.createTab = tab;
    appState.photoReorderEnabled = false;
    if (tab !== 'template' && location.hash.startsWith('#/new?')) {
      history.replaceState(null, '', '#/new');
      appState.route = { name: 'new', templateId: null };
    }
  }
</script>

<div class="row-between">
  <button type="button" class="btn btn-secondary btn-sm" onclick={() => appState.navigate('#/')}>← Back</button>
  <strong>New Listing</strong>
  <span style="width:64px"></span>
</div>

<div class="segmented">
  <button
    type="button"
    class={['seg-btn', createState.createTab === 'photos' && 'active']}
    onclick={() => switchTab('photos')}
  >From Photos</button>
  <button
    type="button"
    class={['seg-btn', createState.createTab === 'link' && 'active']}
    onclick={() => switchTab('link')}
  >From Link</button>
  <button
    type="button"
    class={['seg-btn', createState.createTab === 'template' && 'active']}
    onclick={() => switchTab('template')}
  >From Template</button>
</div>

{#if createState.createTab === 'photos'}
  <CreatePhotosForm />
{:else if createState.createTab === 'link'}
  <CreateLinkForm />
{:else}
  <CreateTemplateForm />
{/if}
