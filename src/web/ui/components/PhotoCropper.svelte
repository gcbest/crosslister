<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { CROP_ASPECT_PRESETS, clamp01, fitAspectBox } from '../lib/cropper.ts';
  import type { CropperSession } from '../lib/types.ts';
  import { overlays } from '../state/overlays.svelte.ts';

  const session = $derived(overlays.cropper);
  const HANDLE_DIRS = ['nw', 'ne', 'sw', 'se', 'n', 's', 'w', 'e'] as const;

  let stageEl: HTMLDivElement | null = null;
  let imgEl = $state<HTMLImageElement | null>(null);
  let saveBtnEl: HTMLButtonElement | null = null;

  let ready = $state(false);
  let errorText = $state('');
  let saving = $state(false);
  let activeRatio = $state<number | null>(null);
  let naturalWidth = $state(0);
  let naturalHeight = $state(0);
  let displayW = $state(0);
  let displayH = $state(0);
  let crop = $state({ x: 0, y: 0, w: 1, h: 1 });

  interface CropDrag {
    pointerId: number;
    mode: string;
    startX: number;
    startY: number;
    startCrop: { x: number; y: number; w: number; h: number };
  }

  let drag: CropDrag | null = null;
  let returnFocus: HTMLElement | null = null;
  let activeSession: CropperSession | null = null;
  let openRaf: number | null = null;
  let layoutRaf: number | null = null;
  let focusRaf: number | null = null;

  const dimsLabel = $derived.by(() => {
    if (errorText) return 'Error';
    if (!ready || !naturalWidth || !naturalHeight) return 'Loading…';
    const pxW = Math.max(1, Math.round(crop.w * naturalWidth));
    const pxH = Math.max(1, Math.round(crop.h * naturalHeight));
    return `${pxW} × ${pxH} px`;
  });

  function layoutFrame() {
    if (!naturalWidth || !naturalHeight || !stageEl) return;
    const availW = Math.max(120, stageEl.clientWidth - 40);
    const availH = Math.max(120, stageEl.clientHeight - 40);
    const scale = Math.min(availW / naturalWidth, availH / naturalHeight, 1);
    displayW = Math.max(1, Math.round(naturalWidth * scale));
    displayH = Math.max(1, Math.round(naturalHeight * scale));
  }

  function applyAspectPreset(ratio: number | null) {
    const prevRatio = activeRatio;
    activeRatio = ratio;
    if (!naturalWidth || !naturalHeight) return;
    if (ratio === null) {
      if (prevRatio !== null) {
        crop = { x: 0, y: 0, w: 1, h: 1 };
      }
      return;
    }
    const cx = crop.x + crop.w / 2;
    const cy = crop.y + crop.h / 2;
    const fitted = fitAspectBox(crop.w, crop.h, ratio, naturalWidth, naturalHeight);
    crop = {
      x: Math.min(1 - fitted.w, Math.max(0, cx - fitted.w / 2)),
      y: Math.min(1 - fitted.h, Math.max(0, cy - fitted.h / 2)),
      w: fitted.w,
      h: fitted.h,
    };
  }

  function handleImgLoad() {
    const current = session;
    if (!current || current !== activeSession || !imgEl) return;
    if (!imgEl.naturalWidth || !imgEl.naturalHeight) {
      errorText = 'Could not load photo dimensions.';
      return;
    }
    naturalWidth = imgEl.naturalWidth;
    naturalHeight = imgEl.naturalHeight;
    ready = true;
    errorText = '';
    if (stageEl && stageEl.clientWidth > 0 && stageEl.clientHeight > 0) {
      layoutFrame();
    } else {
      if (layoutRaf !== null) cancelAnimationFrame(layoutRaf);
      layoutRaf = requestAnimationFrame(() => {
        layoutRaf = null;
        if (activeSession !== current) return;
        layoutFrame();
      });
    }
    if (focusRaf !== null) cancelAnimationFrame(focusRaf);
    focusRaf = requestAnimationFrame(() => {
      focusRaf = null;
      if (activeSession !== current) return;
      try {
        saveBtnEl?.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    });
  }

  function handleImgError() {
    if (!session) return;
    errorText = 'Could not load photo for cropping.';
  }

  function onPointerMove(event: PointerEvent) {
    if (!drag || event.pointerId !== drag.pointerId || !displayW || !displayH) return;
    event.preventDefault();
    const dx = (event.clientX - drag.startX) / displayW;
    const dy = (event.clientY - drag.startY) / displayH;
    const start = drag.startCrop;
    const minW = Math.min(1, Math.max(16 / naturalWidth, 32 / displayW));
    const minH = Math.min(1, Math.max(16 / naturalHeight, 32 / displayH));

    if (drag.mode === 'move') {
      crop = {
        x: Math.min(1 - start.w, Math.max(0, start.x + dx)),
        y: Math.min(1 - start.h, Math.max(0, start.y + dy)),
        w: start.w,
        h: start.h,
      };
      return;
    }

    let left = start.x;
    let right = start.x + start.w;
    let top = start.y;
    let bottom = start.y + start.h;
    const dir = drag.mode;

    if (dir.includes('w')) left = Math.min(right - minW, Math.max(0, start.x + dx));
    if (dir.includes('e')) right = Math.max(left + minW, Math.min(1, start.x + start.w + dx));
    if (dir.includes('n')) top = Math.min(bottom - minH, Math.max(0, start.y + dy));
    if (dir.includes('s')) bottom = Math.max(top + minH, Math.min(1, start.y + start.h + dy));

    let nextW = right - left;
    let nextH = bottom - top;

    if (activeRatio !== null) {
      const targetNormRatio = activeRatio / (naturalWidth / naturalHeight);
      const isVerticalEdge = dir === 'n' || dir === 's';
      const isHorizontalEdge = dir === 'w' || dir === 'e';
      if (isVerticalEdge) {
        nextW = nextH * targetNormRatio;
        const cx = (start.x + start.x + start.w) / 2;
        if (nextW > 1) {
          nextW = 1;
          nextH = nextW / targetNormRatio;
        }
        left = Math.min(1 - nextW, Math.max(0, cx - nextW / 2));
        right = left + nextW;
        if (dir.includes('n')) top = bottom - nextH;
        else bottom = top + nextH;
      } else if (isHorizontalEdge) {
        nextH = nextW / targetNormRatio;
        const cy = (start.y + start.y + start.h) / 2;
        if (nextH > 1) {
          nextH = 1;
          nextW = nextH * targetNormRatio;
        }
        top = Math.min(1 - nextH, Math.max(0, cy - nextH / 2));
        bottom = top + nextH;
        if (dir.includes('w')) left = right - nextW;
        else right = left + nextW;
      } else {
        nextH = nextW / targetNormRatio;
        if (dir.includes('n')) {
          if (bottom - nextH < 0) {
            nextH = bottom;
            nextW = nextH * targetNormRatio;
          }
          top = bottom - nextH;
        } else {
          if (top + nextH > 1) {
            nextH = 1 - top;
            nextW = nextH * targetNormRatio;
          }
          bottom = top + nextH;
        }
        if (dir.includes('w')) {
          left = Math.max(0, right - nextW);
        } else {
          right = Math.min(1, left + nextW);
        }
      }
      if (right - left < minW || bottom - top < minH) {
        return;
      }
    }

    const clampedLeft = clamp01(left);
    const clampedTop = clamp01(top);
    crop = {
      x: clampedLeft,
      y: clampedTop,
      w: Math.min(1 - clampedLeft, Math.max(minW, right - left)),
      h: Math.min(1 - clampedTop, Math.max(minH, bottom - top)),
    };
  }

  function endDrag() {
    if (!drag) return;
    drag = null;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
  }

  function handleBoxPointerDown(event: PointerEvent) {
    if (saving || !naturalWidth || event.button > 0) return;
    const target = event.target as Element | null;
    const handle = target?.closest?.('.crop-handle') as HTMLElement | null;
    const mode = handle?.dataset.dir || 'move';
    event.preventDefault();
    event.stopPropagation();
    drag = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      startCrop: { ...crop },
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
  }

  function close() {
    if (saving) return;
    endDrag();
    overlays.closePhotoCropper();
  }

  async function save() {
    const current = session;
    if (!current || current !== activeSession || saving || !naturalWidth || !naturalHeight || !imgEl) return;
    const sx = Math.max(0, Math.min(naturalWidth - 1, Math.round(crop.x * naturalWidth)));
    const sy = Math.max(0, Math.min(naturalHeight - 1, Math.round(crop.y * naturalHeight)));
    const sw = Math.max(1, Math.min(naturalWidth - sx, Math.round(crop.w * naturalWidth)));
    const sh = Math.max(1, Math.min(naturalHeight - sy, Math.round(crop.h * naturalHeight)));

    saving = true;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Could not initialize canvas.');
      ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, sw, sh);

      const isPng = current.mimeType === 'image/png' || /\.png$/i.test(current.filename || '');
      const outType = isPng ? 'image/png' : 'image/jpeg';
      const outExt = isPng ? 'png' : 'jpg';
      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (result) => (result ? resolve(result) : reject(new Error('Could not encode cropped image.'))),
          outType,
          isPng ? undefined : 0.92,
        );
      });
      if (current !== activeSession) return;
      const baseName = (current.filename || 'photo').replace(/\.[^.]*$/, '');
      const outName = `${baseName || 'photo'}.${outExt}`;
      const file = new File([blob], outName, { type: outType, lastModified: Date.now() });
      const ok = await current.onSave(file);
      if (current !== activeSession) return;
      if (ok !== false) {
        endDrag();
        overlays.closePhotoCropper();
      }
    } catch (error) {
      if (current === activeSession) {
        overlays.showToast(error instanceof Error ? error.message : 'Could not crop photo.', 'error');
      }
    } finally {
      if (current === activeSession) {
        saving = false;
      }
    }
  }

  function cleanupSession() {
    if (openRaf !== null) {
      cancelAnimationFrame(openRaf);
      openRaf = null;
    }
    if (layoutRaf !== null) {
      cancelAnimationFrame(layoutRaf);
      layoutRaf = null;
    }
    if (focusRaf !== null) {
      cancelAnimationFrame(focusRaf);
      focusRaf = null;
    }
    activeSession = null;
    saving = false;
    endDrag();
    document.body.classList.remove('crop-open');
    const toRestore = returnFocus;
    returnFocus = null;
    if (toRestore?.isConnected && typeof toRestore.focus === 'function') {
      try {
        toRestore.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
  }

  function handleDocumentKeydown(event: KeyboardEvent) {
    if (!session || saving) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }

  function handleWindowResize() {
    if (session) layoutFrame();
  }

  $effect(() => {
    const current = session;
    if (!current) {
      if (activeSession) untrack(() => cleanupSession());
      return;
    }
    if (current === activeSession) return;
    untrack(() => {
      if (activeSession) cleanupSession();
      activeSession = current;
      const focused = document.activeElement as HTMLElement | null;
      if (focused && focused !== document.body) returnFocus = focused;
      ready = false;
      errorText = '';
      saving = false;
      activeRatio = null;
      naturalWidth = 0;
      naturalHeight = 0;
      displayW = 0;
      displayH = 0;
      crop = { x: 0, y: 0, w: 1, h: 1 };
      document.body.classList.add('crop-open');
      openRaf = requestAnimationFrame(() => {
        openRaf = null;
        if (activeSession !== current) return;
        if (imgEl && imgEl.complete && imgEl.naturalWidth > 0 && !ready) {
          handleImgLoad();
        }
      });
    });
  });

  onMount(() => {
    return () => {
      if (activeSession) cleanupSession();
    };
  });
</script>

<svelte:document onkeydown={handleDocumentKeydown} />
<svelte:window onresize={handleWindowResize} />

<div
  id="crop-overlay"
  class={['crop-overlay', !session && 'hidden']}
  role="dialog"
  aria-modal="true"
  aria-label="Crop photo"
>
  <div class="crop-topbar">
    <div class="crop-title-group">
      <h2 class="crop-title">{session?.title || 'Crop Photo'}</h2>
      <span class="crop-dims">{dimsLabel}</span>
    </div>
    <button type="button" class="btn btn-ghost btn-sm" disabled={saving} onclick={close}>Close</button>
  </div>

  <div bind:this={stageEl} class="crop-stage">
    {#if session}
      {#if errorText}
        <p class="crop-error">{errorText}</p>
      {:else if !ready}
        <p class="crop-loading">Loading photo…</p>
      {/if}

      <div
        class={['crop-frame', !ready && 'hidden']}
        style:width={displayW ? `${displayW}px` : undefined}
        style:height={displayH ? `${displayH}px` : undefined}
      >
        <img
          bind:this={imgEl}
          class="crop-image"
          src={session.src}
          alt={session.filename || 'Photo to crop'}
          draggable={false}
          style:width={displayW ? `${displayW}px` : undefined}
          style:height={displayH ? `${displayH}px` : undefined}
          onload={handleImgLoad}
          onerror={handleImgError}
        />
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          class="crop-box"
          style:left={`${crop.x * displayW}px`}
          style:top={`${crop.y * displayH}px`}
          style:width={`${crop.w * displayW}px`}
          style:height={`${crop.h * displayH}px`}
          onpointerdown={handleBoxPointerDown}
        >
          <div class="crop-grid"></div>
          {#each HANDLE_DIRS as dir (dir)}
            <button
              type="button"
              class={`crop-handle crop-handle-${dir}`}
              data-dir={dir}
              aria-label={`Resize crop ${dir}`}
            ></button>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <div class="crop-controls">
    <div class="crop-aspect-row" role="group" aria-label="Aspect ratio">
      {#each CROP_ASPECT_PRESETS as preset (preset.label)}
        <button
          type="button"
          class={['crop-aspect-btn', activeRatio === preset.ratio && 'active']}
          disabled={saving || !ready}
          onclick={() => applyAspectPreset(preset.ratio)}
        >{preset.label}</button>
      {/each}
    </div>
    <div class="crop-actions">
      <button type="button" class="btn btn-secondary btn-sm" disabled={saving} onclick={close}>
        Cancel
      </button>
      <button
        bind:this={saveBtnEl}
        type="button"
        class="btn btn-primary btn-sm"
        disabled={saving || !ready}
        onclick={() => void save()}
      >{saving ? 'Saving…' : 'Save Crop'}</button>
    </div>
  </div>
</div>

<style>
  .crop-overlay {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: #0b1120;
    color: #f8fafc;
    display: flex;
    flex-direction: column;
    padding: max(12px, env(safe-area-inset-top)) 0 max(16px, env(safe-area-inset-bottom));
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .crop-topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 0 16px 12px;
    flex-shrink: 0;
  }

  .crop-title-group {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .crop-title {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    color: #f8fafc;
  }

  .crop-dims {
    font-size: 12px;
    color: #94a3b8;
    font-variant-numeric: tabular-nums;
  }

  .crop-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    overflow: hidden;
  }

  .crop-frame {
    position: relative;
    display: inline-block;
    line-height: 0;
    touch-action: none;
  }

  .crop-image {
    display: block;
    max-width: 100%;
    max-height: 100%;
    width: auto;
    height: auto;
    pointer-events: none;
    -webkit-user-drag: none;
    user-select: none;
  }

  .crop-box {
    position: absolute;
    box-sizing: border-box;
    border: 2px solid #ffffff;
    box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.58);
    cursor: move;
    touch-action: none;
  }

  .crop-grid {
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image:
      linear-gradient(to right, rgba(255, 255, 255, 0.35) 1px, transparent 1px),
      linear-gradient(to bottom, rgba(255, 255, 255, 0.35) 1px, transparent 1px);
    background-size: 33.3333% 33.3333%;
  }

  .crop-handle {
    position: absolute;
    width: 28px;
    height: 28px;
    padding: 0;
    border: 0;
    background: transparent;
    touch-action: none;
    z-index: 2;
  }

  .crop-handle::after {
    content: '';
    position: absolute;
    box-sizing: border-box;
    border-color: #ffffff;
    border-style: solid;
    border-width: 0;
  }

  .crop-handle-nw {
    top: -12px;
    left: -12px;
    cursor: nwse-resize;
  }
  .crop-handle-nw::after {
    top: 10px;
    left: 10px;
    width: 14px;
    height: 14px;
    border-top-width: 3px;
    border-left-width: 3px;
  }

  .crop-handle-ne {
    top: -12px;
    right: -12px;
    cursor: nesw-resize;
  }
  .crop-handle-ne::after {
    top: 10px;
    right: 10px;
    width: 14px;
    height: 14px;
    border-top-width: 3px;
    border-right-width: 3px;
  }

  .crop-handle-sw {
    bottom: -12px;
    left: -12px;
    cursor: nesw-resize;
  }
  .crop-handle-sw::after {
    bottom: 10px;
    left: 10px;
    width: 14px;
    height: 14px;
    border-bottom-width: 3px;
    border-left-width: 3px;
  }

  .crop-handle-se {
    bottom: -12px;
    right: -12px;
    cursor: nwse-resize;
  }
  .crop-handle-se::after {
    bottom: 10px;
    right: 10px;
    width: 14px;
    height: 14px;
    border-bottom-width: 3px;
    border-right-width: 3px;
  }

  .crop-handle-n {
    top: -12px;
    left: 50%;
    transform: translateX(-50%);
    width: 40px;
    cursor: ns-resize;
  }
  .crop-handle-n::after {
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    width: 20px;
    height: 4px;
    background: #ffffff;
    border-radius: 2px;
  }

  .crop-handle-s {
    bottom: -12px;
    left: 50%;
    transform: translateX(-50%);
    width: 40px;
    cursor: ns-resize;
  }
  .crop-handle-s::after {
    bottom: 10px;
    left: 50%;
    transform: translateX(-50%);
    width: 20px;
    height: 4px;
    background: #ffffff;
    border-radius: 2px;
  }

  .crop-handle-w {
    left: -12px;
    top: 50%;
    transform: translateY(-50%);
    height: 40px;
    cursor: ew-resize;
  }
  .crop-handle-w::after {
    left: 10px;
    top: 50%;
    transform: translateY(-50%);
    width: 4px;
    height: 20px;
    background: #ffffff;
    border-radius: 2px;
  }

  .crop-handle-e {
    right: -12px;
    top: 50%;
    transform: translateY(-50%);
    height: 40px;
    cursor: ew-resize;
  }
  .crop-handle-e::after {
    right: 10px;
    top: 50%;
    transform: translateY(-50%);
    width: 4px;
    height: 20px;
    background: #ffffff;
    border-radius: 2px;
  }

  .crop-controls {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 12px 16px 0;
    flex-shrink: 0;
  }

  .crop-aspect-row {
    display: flex;
    gap: 8px;
    justify-content: center;
    flex-wrap: wrap;
  }

  .crop-aspect-btn {
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid rgba(148, 163, 184, 0.4);
    background: rgba(255, 255, 255, 0.08);
    color: #e2e8f0;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 150ms ease, border-color 150ms ease;
  }

  .crop-aspect-btn:hover:not(:disabled):not(.active) {
    background: rgba(255, 255, 255, 0.16);
  }

  .crop-aspect-btn.active,
  .crop-aspect-btn.active:hover:not(:disabled),
  .crop-aspect-btn.active:focus-visible {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
  }

  .crop-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    max-width: 520px;
    width: 100%;
    margin: 0 auto;
  }

  .crop-loading,
  .crop-error {
    margin: auto;
    font-size: 14px;
    color: #cbd5e1;
    text-align: center;
    padding: 20px;
  }

  .crop-error {
    color: #fca5a5;
  }
</style>
