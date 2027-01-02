<script lang="ts">
  import { untrack } from 'svelte';
  import {
    formatPrice,
    mergeDraftDescription,
    parseQuantityValue,
    parseShippingValues,
    shippingTierForWeight,
  } from '../lib/format.ts';
  import type { Draft, ShippingInputValues, WebListing } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import CollapsibleCard from './CollapsibleCard.svelte';
  import ShippingInputs from './ShippingInputs.svelte';

  interface Props {
    listing: WebListing;
  }

  let { listing }: Props = $props();

  let title = $state('');
  let price = $state('');
  let quantity = $state('1');
  let condition = $state('Good');
  let shippingTier = $state('medium');
  let brand = $state('');
  let categoryHint = $state('');
  let description = $state('');
  let platformPrices = $state<Record<string, string>>({});
  let shippingValues = $state<ShippingInputValues>({
    weightLbs: '',
    weightOz: '',
    dimL: '',
    dimW: '',
    dimH: '',
  });

  let dirty = $state(false);
  let serverChanged = $state(false);
  let lastSyncedJson = '';
  let editGen = 0;
  let saving = $state(false);
  let formEl: HTMLFormElement | null = null;
  let titleInputEl: HTMLTextAreaElement | null = null;

  const comp = $derived(listing.comp && /^https:\/\//i.test(listing.comp.url) ? listing.comp : null);
  const compMeta = $derived.by(() => {
    if (!comp) return '';
    const parts = [`${formatPrice(comp.price)} sold`];
    if (comp.soldAt) parts.push(comp.soldAt);
    if (comp.condition) parts.push(comp.condition);
    if (comp.shippingNote) parts.push(comp.shippingNote);
    return parts.join(' · ');
  });

  const showDraftQuantity = $derived(
    listing.trackedPlatforms.includes('ebay') || Boolean(listing.draft?.quantity && listing.draft.quantity > 1),
  );
  const hasLiveOrDraft = $derived(
    listing.trackedPlatforms.some((p) => {
      const status = listing.platforms[p]?.status;
      return status === 'published' || status === 'draft';
    }),
  );

  function loadFromDraft(draft: Draft) {
    title = draft.title;
    price = String(draft.price);
    quantity = draft.quantity ? String(draft.quantity) : '1';
    condition = draft.condition;
    shippingTier = draft.shippingTier;
    brand = draft.brand || '';
    categoryHint = draft.categoryHint;
    description = mergeDraftDescription(draft);
    const pp: Record<string, string> = {};
    if (draft.platformPrices) {
      for (const [p, val] of Object.entries(draft.platformPrices)) {
        if (val !== undefined && val !== null) pp[p] = String(val);
      }
    }
    for (const p of listing.trackedPlatforms) {
      if (!Object.hasOwn(pp, p)) {
        const val = draft.platformPrices?.[p];
        pp[p] = val !== undefined && val !== null ? String(val) : '';
      }
    }
    platformPrices = pp;
    shippingValues = {
      weightLbs: draft.weight ? String(draft.weight.lbs) : '',
      weightOz: draft.weight ? String(draft.weight.oz) : '',
      dimL: draft.dimensions ? String(draft.dimensions.length) : '',
      dimW: draft.dimensions ? String(draft.dimensions.width) : '',
      dimH: draft.dimensions ? String(draft.dimensions.height) : '',
    };
    dirty = false;
    serverChanged = false;
    appState.draftDirty = false;
    lastSyncedJson = JSON.stringify(draft);
    requestAnimationFrame(autoResizeTitle);
  }

  $effect(() => {
    const draft = listing.draft;
    const tracked = [...listing.trackedPlatforms];
    if (!draft) return;
    const serialized = JSON.stringify(draft);
    untrack(() => {
      if (!lastSyncedJson) {
        loadFromDraft(draft);
        return;
      }
      for (const p of tracked) {
        if (!Object.hasOwn(platformPrices, p)) {
          const val = draft.platformPrices?.[p];
          platformPrices[p] = val !== undefined && val !== null ? String(val) : '';
        }
      }
      if (serialized === lastSyncedJson) return;
      if (saving) return;
      if (dirty) {
        serverChanged = true;
      } else {
        loadFromDraft(draft);
      }
    });
  });

  $effect(() => {
    return () => {
      appState.draftDirty = false;
    };
  });

  function markDirty() {
    editGen += 1;
    dirty = true;
    appState.draftDirty = true;
  }

  function autoResizeTitle() {
    if (!titleInputEl || titleInputEl.scrollHeight === 0) return;
    titleInputEl.style.height = 'auto';
    titleInputEl.style.height = `${Math.max(44, titleInputEl.scrollHeight)}px`;
  }

  function handleTitleInput(event: Event) {
    const target = event.currentTarget as HTMLTextAreaElement;
    if (/[\r\n]/.test(target.value)) {
      const start = target.selectionStart;
      const next = target.value.replace(/[\r\n]+/g, ' ');
      const diff = target.value.length - next.length;
      target.value = next;
      if (typeof start === 'number') {
        const pos = Math.max(0, start - diff);
        target.setSelectionRange(pos, pos);
      }
    }
    title = target.value;
    markDirty();
    autoResizeTitle();
  }

  function handleShippingChange(field: keyof ShippingInputValues, values: ShippingInputValues) {
    markDirty();
    if (field === 'weightLbs' || field === 'weightOz') {
      const tier = shippingTierForWeight(values.weightLbs, values.weightOz);
      if (tier) shippingTier = tier;
    }
  }

  async function saveDraft(pushUpdate: boolean) {
    if (saving) return;
    if (pushUpdate && formEl && !formEl.reportValidity()) return;
    const shipping = parseShippingValues(shippingValues);
    if (shipping.error) {
      overlays.showToast(shipping.error, 'error');
      return;
    }
    const quantityResult = showDraftQuantity ? parseQuantityValue(quantity) : { quantity: null };
    if (quantityResult.error) {
      overlays.showToast(quantityResult.error, 'error');
      return;
    }

    const ppPayload: Record<string, number | null> = {};
    for (const platform of listing.trackedPlatforms) {
      const raw = (platformPrices[platform] ?? '').trim();
      ppPayload[platform] = raw === '' ? null : Number(raw);
    }

    const payload = {
      title,
      price: Number(price),
      platformPrices: ppPayload,
      ...(showDraftQuantity ? { quantity: quantityResult.quantity ?? 1 } : {}),
      condition,
      shippingTier,
      weight: shipping.weight,
      dimensions: shipping.dimensions,
      brand,
      categoryHint,
      flaws: '',
      description,
    };

    saving = true;
    const startGen = editGen;
    try {
      const res = await appState.api<{ listing?: WebListing }>(
        `/api/listings/${encodeURIComponent(listing.id)}/draft`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (res.listing) {
        if (res.listing.draft) {
          lastSyncedJson = JSON.stringify(res.listing.draft);
        }
        appState.upsertSingleListing(res.listing);
      }
      if (editGen === startGen) {
        if (res.listing?.draft) {
          loadFromDraft(res.listing.draft);
        } else {
          dirty = false;
          serverChanged = false;
          appState.draftDirty = false;
        }
      }
      if (pushUpdate) {
        await appState.sendCommand(listing.id, 'update');
      } else {
        overlays.showToast('Draft saved.', 'ok');
      }
    } catch (error) {
      overlays.showToast(error instanceof Error ? error.message : 'Save failed.', 'error');
    } finally {
      saving = false;
    }
  }
</script>

<CollapsibleCard
  sectionKey="draft"
  title="Draft Details"
  bodyClass="stack"
  ontoggle={(open) => {
    if (open) requestAnimationFrame(autoResizeTitle);
  }}
>
  <form
    bind:this={formEl}
    class="stack"
    onsubmit={(event) => {
      event.preventDefault();
      void saveDraft(false);
    }}
  >
    {#if comp}
      <div class="comp-box">
        <div class="row-between">
          <span class="pill pill-accent">eBay Sold Comp</span>
          <span class="muted">{compMeta}</span>
        </div>
        <div class="comp-title">{comp.title}</div>
        <a class="comp-url" href={comp.url} target="_blank" rel="noopener noreferrer">{comp.url}</a>
        <div class="muted">Pulled from eBay sold listings; similar values are used on other sites.</div>
      </div>
    {/if}

    <div id="draft-stale-banner" class={['notice-banner', !serverChanged && 'hidden']}>
      <span>Draft changed on the server.</span>
      <button
        type="button"
        class="btn btn-secondary btn-xs"
        onclick={() => {
          if (listing.draft) loadFromDraft(listing.draft);
        }}
      >Reload</button>
    </div>

    <label class="field">
      <span>Title <span>{title.length}/80</span></span>
      <textarea
        bind:this={titleInputEl}
        class="title-textarea"
        rows="2"
        maxlength="80"
        required
        value={title}
        onkeydown={(event) => {
          if (event.key === 'Enter') event.preventDefault();
        }}
        oninput={handleTitleInput}
      ></textarea>
    </label>

    <div class="grid-2">
      <label class="field">
        <span>Base price ($)</span>
        <input
          type="number"
          step="0.01"
          min="0.01"
          inputmode="decimal"
          required
          value={price}
          oninput={(event) => {
            price = event.currentTarget.value;
            markDirty();
          }}
        />
      </label>
      <label class="field">
        <span>Condition</span>
        <select bind:value={condition} onchange={markDirty}>
          {#each appState.config?.conditions ?? [] as c (c)}
            <option value={c}>{c}</option>
          {/each}
        </select>
      </label>
    </div>

    {#if showDraftQuantity}
      <label class="field">
        <span>Quantity (eBay only)</span>
        <input
          type="number"
          min="1"
          max="9999"
          step="1"
          inputmode="numeric"
          placeholder="1"
          value={quantity}
          oninput={(event) => {
            quantity = event.currentTarget.value;
            markDirty();
          }}
        />
      </label>
    {/if}

    {#if listing.trackedPlatforms.length > 0}
      <div class="grid-2">
        {#each listing.trackedPlatforms as platform (platform)}
          <label class="field">
            <span>{appState.platformName(platform)} price ($)</span>
            <input
              type="number"
              step="0.01"
              min="0.01"
              inputmode="decimal"
              placeholder={`Same (${formatPrice(listing.draft?.price)})`}
              value={platformPrices[platform] ?? ''}
              oninput={(event) => {
                platformPrices[platform] = (event.currentTarget as HTMLInputElement).value;
                markDirty();
              }}
            />
          </label>
        {/each}
      </div>
    {/if}

    <div class="grid-2">
      <label class="field">
        <span>Brand</span>
        <input type="text" placeholder="Optional" bind:value={brand} oninput={markDirty} />
      </label>
      <label class="field">
        <span>Shipping tier</span>
        <select bind:value={shippingTier} onchange={markDirty}>
          {#each appState.config?.shippingTiers ?? [] as tier (tier)}
            <option value={tier}>{tier}</option>
          {/each}
        </select>
      </label>
    </div>

    <ShippingInputs bind:values={shippingValues} onfieldchange={handleShippingChange} />

    <label class="field">
      <span>Category</span>
      <input type="text" required bind:value={categoryHint} oninput={markDirty} />
    </label>

    <label class="field">
      <span>Description</span>
      <textarea
        placeholder="Optional (skipped when saving drafts)"
        bind:value={description}
        oninput={markDirty}
      ></textarea>
    </label>

    <div class="row">
      <button type="submit" class="btn btn-primary" style="flex:1" disabled={saving}>
        Save Changes
      </button>
      {#if hasLiveOrDraft}
        <button
          type="button"
          class="btn btn-secondary"
          style="flex:1"
          disabled={saving}
          onclick={() => void saveDraft(true)}
        >Save &amp; Push to Sites</button>
      {/if}
    </div>
  </form>
</CollapsibleCard>

<style>
  .comp-box {
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--surface-alt);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .comp-title {
    font-weight: 600;
    font-size: 14px;
    word-break: break-word;
  }

  .comp-url {
    font-size: 13px;
    word-break: break-all;
  }
</style>
