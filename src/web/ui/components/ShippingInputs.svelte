<script lang="ts">
  import type { ShippingInputValues } from '../lib/types.ts';

  interface Props {
    values: ShippingInputValues;
    helperText?: string;
    onfieldchange?: (field: keyof ShippingInputValues, values: ShippingInputValues) => void;
  }

  let {
    values = $bindable(),
    helperText = 'Auto-picks the cheapest shipping option on each site',
    onfieldchange,
  }: Props = $props();

  function notify(field: keyof ShippingInputValues) {
    onfieldchange?.(field, values);
  }
</script>

<div class="shipping-fields-group">
  <div class="shipping-fields-header">
    <strong>Package weight &amp; dimensions (optional)</strong>
    {#if helperText}
      <span class="muted">{helperText}</span>
    {/if}
  </div>
  <div class="grid-2">
    <label class="field">
      <span>Weight (lbs)</span>
      <input
        type="number"
        min="0"
        step="any"
        inputmode="decimal"
        placeholder="0"
        value={values.weightLbs}
        oninput={(event) => {
          values.weightLbs = event.currentTarget.value;
          notify('weightLbs');
        }}
      />
    </label>
    <label class="field">
      <span>Weight (oz)</span>
      <input
        type="number"
        min="0"
        step="any"
        inputmode="decimal"
        placeholder="0"
        value={values.weightOz}
        oninput={(event) => {
          values.weightOz = event.currentTarget.value;
          notify('weightOz');
        }}
      />
    </label>
  </div>
  <div class="grid-3">
    <label class="field">
      <span>Length (in)</span>
      <input
        type="number"
        min="0"
        step="any"
        inputmode="decimal"
        placeholder="L"
        value={values.dimL}
        oninput={(event) => {
          values.dimL = event.currentTarget.value;
          notify('dimL');
        }}
      />
    </label>
    <label class="field">
      <span>Width (in)</span>
      <input
        type="number"
        min="0"
        step="any"
        inputmode="decimal"
        placeholder="W"
        value={values.dimW}
        oninput={(event) => {
          values.dimW = event.currentTarget.value;
          notify('dimW');
        }}
      />
    </label>
    <label class="field">
      <span>Height (in)</span>
      <input
        type="number"
        min="0"
        step="any"
        inputmode="decimal"
        placeholder="H"
        value={values.dimH}
        oninput={(event) => {
          values.dimH = event.currentTarget.value;
          notify('dimH');
        }}
      />
    </label>
  </div>
</div>

<style>
  .shipping-fields-group {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }

  .shipping-fields-header {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 13px;
  }

  .shipping-fields-group :global(.field) {
    font-size: 12px;
    gap: 4px;
  }

  .shipping-fields-group :global(.field input) {
    min-height: 40px;
    padding: 8px 10px;
  }
</style>
