<script lang="ts">
  import { untrack } from 'svelte';
  import type { WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import CollapsibleCard from './CollapsibleCard.svelte';

  interface Props {
    listing: WebListing;
  }

  let { listing }: Props = $props();

  let description = $state('');
  let stagedFile = $state<{ file: File; previewUrl: string } | null>(null);
  let removePending = $state(false);
  let dirty = $state(false);
  let serverChanged = $state(false);
  let saving = $state(false);
  let lastSyncedJson = '';
  let editGen = 0;
  let fileInputEl: HTMLInputElement | null = null;

  const isSold = $derived(listing.status === 'sold');
  const savedStorage = $derived(listing.storage ?? null);
  const activeSavedPhoto = $derived(!removePending ? savedStorage?.photo ?? null : null);
  const hasPhoto = $derived(Boolean(stagedFile || activeSavedPhoto));
  const suggestions = $derived(appState.collectStorageSuggestions());
  const datalistId = $derived(`storage-suggestions-${listing.id.replace(/[^a-z0-9_-]/gi, '')}`);

  function revokeStaged() {
    if (stagedFile?.previewUrl) {
      URL.revokeObjectURL(stagedFile.previewUrl);
    }
    stagedFile = null;
  }

  function loadFromServer() {
    revokeStaged();
    removePending = false;
    description = listing.storage?.description || '';
    dirty = false;
    serverChanged = false;
    lastSyncedJson = JSON.stringify(listing.storage ?? null);
  }

  $effect(() => {
    const serialized = JSON.stringify(listing.storage ?? null);
    untrack(() => {
      if (!lastSyncedJson) {
        loadFromServer();
        return;
      }
      if (serialized === lastSyncedJson) return;
      if (saving) return;
      if (dirty) {
        serverChanged = true;
      } else {
        loadFromServer();
      }
    });
  });

  $effect(() => {
    return () => {
      if (stagedFile?.previewUrl) {
        URL.revokeObjectURL(stagedFile.previewUrl);
      }
    };
  });

  function stagePhoto(file: File) {
    revokeStaged();
    stagedFile = { file, previewUrl: URL.createObjectURL(file) };
    removePending = false;
    editGen += 1;
    dirty = true;
  }

  function handleFileChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) stagePhoto(file);
  }

  function handleRemovePhoto() {
    revokeStaged();
    if (savedStorage?.photo) removePending = true;
    editGen += 1;
    dirty = true;
  }

  async function handleSave(event: SubmitEvent) {
    event.preventDefault();
    if (saving) return;
    saving = true;
    const startGen = editGen;
    const stagedAtSave = stagedFile;
    try {
      const trimmedDesc = description.trim();
      let res: { listing?: WebListing };
      if (stagedAtSave) {
        const fd = new FormData();
        fd.append('description', trimmedDesc);
        fd.append('photo', stagedAtSave.file, stagedAtSave.file.name);
        res = await appState.api<{ listing?: WebListing }>(
          `/api/listings/${encodeURIComponent(listing.id)}/storage`,
          { method: 'PUT', body: fd },
        );
      } else {
        res = await appState.api<{ listing?: WebListing }>(
          `/api/listings/${encodeURIComponent(listing.id)}/storage`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              description: trimmedDesc,
              ...(removePending ? { removePhoto: true } : {}),
            }),
          },
        );
      }
      if (stagedAtSave && stagedFile === stagedAtSave) {
        revokeStaged();
      }
      if (res.listing) {
        lastSyncedJson = JSON.stringify(res.listing.storage ?? null);
        appState.upsertSingleListing(res.listing);
      }
      if (editGen === startGen) {
        removePending = false;
        dirty = false;
        serverChanged = false;
        if (res.listing) {
          description = res.listing.storage?.description || '';
        }
      }
      overlays.showToast(
        res.listing?.storage ? 'Storage location saved.' : 'Storage location cleared.',
        'ok',
      );
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Save failed.', 'error');
    } finally {
      saving = false;
    }
  }

  async function handleClear() {
    if (saving) return;
    saving = true;
    const startGen = editGen;
    try {
      const res = await appState.api<{ listing?: WebListing }>(
        `/api/listings/${encodeURIComponent(listing.id)}/storage`,
        { method: 'DELETE' },
      );
      if (res.listing) {
        lastSyncedJson = JSON.stringify(res.listing.storage ?? null);
        appState.upsertSingleListing(res.listing);
      }
      if (editGen === startGen) {
        revokeStaged();
        removePending = false;
        dirty = false;
        serverChanged = false;
        description = '';
      }
      overlays.showToast('Storage location cleared.', 'ok');
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Clear failed.', 'error');
    } finally {
      saving = false;
    }
  }
</script>

<CollapsibleCard
  id="storage-card"
  sectionKey="storage"
  title="Storage Location"
  defaultOpen={true}
  forceOpen={isSold}
  extraClass={isSold && savedStorage ? 'storage-card-sold' : ''}
>
  {#snippet meta()}
    {#if savedStorage}
      <span class="pill pill-ok">Saved</span>
    {:else}
      <span class="pill pill-muted">Private</span>
    {/if}
  {/snippet}

  <form class="stack-sm" onsubmit={handleSave}>
    <div id="storage-stale-banner" class={['notice-banner', !serverChanged && 'hidden']}>
      <span>Storage location changed on the server.</span>
      <button type="button" class="btn btn-secondary btn-xs" onclick={loadFromServer}>Reload</button>
    </div>

    <p class="muted" style="margin:0;font-size:13px">
      {isSold
        ? 'Where you stored this item for packing & shipping.'
        : 'Private — never posted to marketplaces. Kept even after the item sells so you can find it fast.'}
    </p>

    {#if stagedFile}
      <div class="storage-preview-wrap">
        <div class="storage-photo-box">
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
          <img
            src={stagedFile.previewUrl}
            alt="Storage location preview"
            class="storage-photo-img"
            decoding="sync"
            onclick={() =>
              overlays.openLightbox(
                [
                  {
                    url: stagedFile!.previewUrl,
                    caption: description.trim() || 'Storage location (unsaved)',
                    alt: 'Storage location',
                  },
                ],
                0,
              )}
          />
          <span class="storage-photo-badge unsaved">Unsaved photo</span>
        </div>
      </div>
    {:else if activeSavedPhoto}
      <div class="storage-preview-wrap">
        <div class="storage-photo-box">
          <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
          <img
            src={activeSavedPhoto.thumbUrl || activeSavedPhoto.url}
            alt={savedStorage?.description || 'Storage location'}
            class="storage-photo-img"
            loading="lazy"
            decoding="sync"
            onclick={() =>
              overlays.openLightbox(
                [
                  {
                    url: activeSavedPhoto!.url,
                    caption: description.trim() || savedStorage?.description || 'Storage location',
                    alt: 'Storage location',
                  },
                ],
                0,
              )}
          />
          <span class="storage-photo-badge">Tap to zoom</span>
        </div>
      </div>
    {/if}

    <input
      bind:this={fileInputEl}
      type="file"
      accept="image/*"
      class="hidden"
      onchange={handleFileChange}
    />

    <div class="row">
      <button
        type="button"
        class="btn btn-primary btn-sm"
        onclick={() =>
          overlays.openMultiShotCamera({
            existingCount: 0,
            maxPhotos: 1,
            onDone: (files) => {
              const first = files[0];
              if (first) stagePhoto(first);
            },
          })}
      >Take Photo</button>
      <button type="button" class="btn btn-secondary btn-sm" onclick={() => fileInputEl?.click()}>
        {hasPhoto ? 'Replace Photo' : 'Choose Photo'}
      </button>
      {#if hasPhoto}
        <button type="button" class="btn btn-danger btn-sm" onclick={handleRemovePhoto}>
          Remove Photo
        </button>
      {/if}
    </div>

    <label class="field">
      <span>Where is it stored?</span>
      <input
        type="text"
        maxlength="500"
        list={datalistId}
        placeholder="e.g. Garage shelf B, clear bin #3"
        autocomplete="off"
        bind:value={description}
        oninput={() => {
          editGen += 1;
          dirty = true;
        }}
      />
      <datalist id={datalistId}>
        {#each suggestions as item (item)}
          <option value={item}></option>
        {/each}
      </datalist>
    </label>

    <div class="row">
      <button type="submit" class="btn btn-primary" style="flex:1" disabled={saving}>
        {saving ? 'Saving…' : 'Save Storage'}
      </button>
      {#if savedStorage}
        <button type="button" class="btn btn-secondary" disabled={saving} onclick={() => void handleClear()}>
          Clear
        </button>
      {/if}
    </div>
  </form>
</CollapsibleCard>

<style>
  :global(.storage-card-sold) {
    border-color: var(--ok);
    box-shadow: 0 0 0 1px var(--ok-soft), var(--shadow);
  }

  .storage-preview-wrap {
    display: flex;
  }

  .storage-photo-box {
    position: relative;
    width: 100%;
    max-width: 320px;
    border-radius: var(--radius-sm);
    overflow: hidden;
    border: 1px solid var(--border);
    background: var(--surface-alt);
  }

  .storage-photo-img {
    display: block;
    width: 100%;
    max-height: 240px;
    object-fit: cover;
    cursor: zoom-in;
  }

  .storage-photo-badge {
    position: absolute;
    bottom: 8px;
    right: 8px;
    padding: 3px 8px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.72);
    color: #ffffff;
    font-size: 11.5px;
    font-weight: 600;
    pointer-events: none;
  }

  .storage-photo-badge.unsaved {
    background: var(--warn);
    color: #0f172a;
  }
</style>
