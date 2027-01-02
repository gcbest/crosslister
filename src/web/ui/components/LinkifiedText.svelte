<script lang="ts">
  import { parseLinkifiedSegments } from '../lib/links.ts';
  import DraftAppLink from './DraftAppLink.svelte';

  interface Props {
    text: string;
  }

  let { text }: Props = $props();

  const segments = $derived(parseLinkifiedSegments(text));
</script>

{#each segments as seg, i (i)}{#if seg.kind === 'text'}{seg.text}{:else if seg.kind === 'draft-link'}<DraftAppLink
      platform={seg.platform}
      appUrl={seg.appUrl}
      webFallbackUrl={seg.webFallbackUrl}
      inline={true}
    />{:else}<a href={seg.url} target="_blank" rel="noopener noreferrer">{seg.url}</a>{/if}{/each}
