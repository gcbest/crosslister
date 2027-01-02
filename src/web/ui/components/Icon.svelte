<script lang="ts">
  export type IconKind =
    | 'camera'
    | 'library'
    | 'flip'
    | 'flash'
    | 'trash'
    | 'search'
    | 'copy'
    | 'check'
    | 'grip'
    | 'aspect-portrait'
    | 'aspect-square'
    | 'pin'
    | 'video'
    | 'crop'
    | 'chevron-left'
    | 'chevron-right';

  interface Props {
    kind: IconKind;
    class?: string;
    size?: number;
    strokeWidth?: number;
  }

  let { kind, class: className = '', size, strokeWidth = 2 }: Props = $props();
</script>

<svg
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={kind === 'crop' ? 2.2 : kind === 'chevron-left' || kind === 'chevron-right' ? 2.4 : strokeWidth}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
  focusable="false"
  class={className || undefined}
  width={size}
  height={size}
  style={size ? `width:${size}px;height:${size}px` : undefined}
>
  {#if kind === 'camera'}
    <path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" />
    <circle cx="12" cy="13" r="3" />
  {:else if kind === 'library'}
    <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
    <circle cx="8.5" cy="8.5" r="1.5" />
    <polyline points="21 15 16 10 5 21" />
  {:else if kind === 'flip'}
    <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
    <path d="M3 3v5h5" />
    <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
    <path d="M16 16h5v5" />
  {:else if kind === 'flash'}
    <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
  {:else if kind === 'trash'}
    <polyline points="3 6 5 6 21 6" />
    <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    <path d="M10 11v6" />
    <path d="M14 11v6" />
    <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
  {:else if kind === 'search'}
    <circle cx="11" cy="11" r="7" />
    <line x1="21" y1="21" x2="16.65" y2="16.65" />
  {:else if kind === 'copy'}
    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  {:else if kind === 'check'}
    <polyline points="20 6 9 17 4 12" />
  {:else if kind === 'grip'}
    <circle cx="9" cy="6" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="15" cy="6" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="9" cy="12" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="15" cy="12" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="9" cy="18" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="15" cy="18" r="1.5" fill="currentColor" stroke="none" />
  {:else if kind === 'aspect-portrait'}
    <rect x="6" y="3" width="12" height="18" rx="2" ry="2" />
  {:else if kind === 'aspect-square'}
    <rect x="4" y="4" width="16" height="16" rx="2" ry="2" />
  {:else if kind === 'pin'}
    <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" />
    <circle cx="12" cy="10" r="3" />
  {:else if kind === 'video'}
    <polygon points="23 7 16 12 23 17 23 7" />
    <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
  {:else if kind === 'crop'}
    <path d="M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2" />
  {:else if kind === 'chevron-left'}
    <path d="M15 18l-6-6 6-6" />
  {:else if kind === 'chevron-right'}
    <path d="M9 6l6 6-6 6" />
  {/if}
</svg>
