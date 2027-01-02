<script lang="ts">
  import { draftAppHref, isMobileDevice } from '../lib/links.ts';
  import type { Platform } from '../lib/types.ts';
  import { appState } from '../state/app.svelte.ts';

  interface Props {
    platform: Platform;
    appUrl: string;
    webFallbackUrl?: string;
    inline?: boolean;
  }

  let { platform, appUrl, webFallbackUrl, inline = false }: Props = $props();

  const spec = $derived(appState.platformSpec(platform));
  const href = $derived(draftAppHref(appUrl, webFallbackUrl || appUrl, spec?.androidPackage));
  const label = $derived(`${appState.platformDraftLabel(platform)} ↗`);
  const mobile = isMobileDevice();
</script>

{#if href}
  {#if mobile}
    <a {href} class={['app-deep-link', inline && 'app-deep-link-inline']}>{label}</a>
  {:else}
    <a
      {href}
      class={['app-deep-link', inline && 'app-deep-link-inline']}
      target="_blank"
      rel="noopener noreferrer">{label}</a
    >
  {/if}
{/if}
