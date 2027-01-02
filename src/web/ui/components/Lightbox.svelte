<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    LIGHTBOX_DOUBLE_TAP_DIST_PX,
    LIGHTBOX_DOUBLE_TAP_MS,
    LIGHTBOX_DOUBLE_TAP_SCALE,
    LIGHTBOX_DRAG_SLOP_PX,
    LIGHTBOX_EDGE_DAMPING,
    LIGHTBOX_ZOOM_MAX,
    LIGHTBOX_ZOOM_MIN,
    LIGHTBOX_ZOOM_STEP,
    clampLightboxZoomPan,
    resolveLightboxSwipe,
    shouldLoadLightboxSlide,
  } from '../lib/lightbox.ts';
  import { overlays } from '../state/overlays.svelte.ts';
  import Icon from './Icon.svelte';

  let lightboxEl: HTMLDivElement | null = null;
  let stageEl = $state<HTMLDivElement | null>(null);
  let trackEl: HTMLDivElement | null = null;
  let closeBtnEl: HTMLButtonElement | null = null;

  let zoom = $state({ scale: 1, x: 0, y: 0 });
  let isDragging = $state(false);
  let isPanning = $state(false);
  let isZoomInteracting = $state(false);
  let loadedUrls = $state<Record<string, boolean>>({});
  let requestedSlides = $state<Record<string, boolean>>({});
  let dragOffsetPx = $state(0);

  const open = $derived(overlays.lightboxOpen);
  const openSeq = $derived(overlays.lightboxOpenSeq);
  const items = $derived(overlays.lightboxItems);
  const index = $derived(overlays.lightboxIndex);
  const total = $derived(items.length);
  const multiple = $derived(total > 1);
  const current = $derived(items[index] ?? null);
  const isZoomed = $derived(zoom.scale > 1.001);
  const zoomPercent = $derived(`${Math.round(zoom.scale * 100)}%`);

  const trackTransform = $derived(
    dragOffsetPx
      ? `translate3d(calc(${-index * 100}% + ${dragOffsetPx}px), 0, 0)`
      : `translate3d(${-index * 100}%, 0, 0)`,
  );

  interface DragState {
    kind: 'touch' | 'pointer';
    mode: 'pan' | 'swipe';
    pointerId: number | null;
    startX: number;
    startY: number;
    startZoomX: number;
    startZoomY: number;
    startTime: number;
    dx: number;
    dy: number;
    axis: 'x' | 'y' | null;
    moved: boolean;
  }

  interface PinchState {
    startDistance: number;
    startScale: number;
    anchorU: number;
    anchorV: number;
  }

  let drag: DragState | null = null;
  let pinch: PinchState | null = null;
  let lastTap: { time: number; x: number; y: number } | null = null;
  let lastTouchZoomAt = 0;
  let suppressBackdropClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;
  let pointerCleanup: (() => void) | null = null;
  let returnFocus: HTMLElement | null = null;
  let lastOpenSeq = 0;
  let zoomResetSeq = 0;
  let lastActiveUrl: string | null = null;
  let lastActiveIndex = -1;

  function getActiveImage(): HTMLImageElement | null {
    const slide = trackEl?.children[index];
    return slide ? slide.querySelector('img') : null;
  }

  function getImageCenter(img: HTMLImageElement | null): { cx: number; cy: number } {
    if (!img) {
      const stageRect = stageEl?.getBoundingClientRect();
      return {
        cx: (stageRect?.left ?? 0) + (stageRect?.width ?? 0) / 2,
        cy: (stageRect?.top ?? 0) + (stageRect?.height ?? 0) / 2,
      };
    }
    const rect = img.getBoundingClientRect();
    return {
      cx: rect.left + rect.width / 2 - zoom.x,
      cy: rect.top + rect.height / 2 - zoom.y,
    };
  }

  function applyZoom(scale: number, tx: number, ty: number, { interactive = false } = {}) {
    const img = getActiveImage();
    zoom = clampLightboxZoomPan(
      scale,
      tx,
      ty,
      img?.offsetWidth || 0,
      img?.offsetHeight || 0,
      stageEl?.clientWidth || 0,
      stageEl?.clientHeight || 0,
    );
    isZoomInteracting = interactive;
  }

  function resetZoom({ immediate = false } = {}) {
    const token = ++zoomResetSeq;
    if (immediate) isZoomInteracting = true;
    zoom = { scale: 1, x: 0, y: 0 };
    pinch = null;
    lastTap = null;
    isPanning = false;
    if (immediate) {
      void tick().then(() => {
        if (token !== zoomResetSeq) return;
        void stageEl?.offsetWidth;
        requestAnimationFrame(() => {
          if (token !== zoomResetSeq) return;
          isZoomInteracting = false;
        });
      });
    }
  }

  function setZoomAtPoint(
    nextScale: number,
    clientX?: number,
    clientY?: number,
    { interactive = false } = {},
  ) {
    const img = getActiveImage();
    const { scale, x, y } = zoom;
    const clampedScale = Math.min(LIGHTBOX_ZOOM_MAX, Math.max(LIGHTBOX_ZOOM_MIN, nextScale));
    if (clampedScale <= 1.001) {
      applyZoom(1, 0, 0, { interactive });
      return;
    }
    let ox = 0;
    let oy = 0;
    if (typeof clientX === 'number' && typeof clientY === 'number' && Number.isFinite(clientX) && Number.isFinite(clientY)) {
      const { cx, cy } = getImageCenter(img);
      ox = clientX - cx;
      oy = clientY - cy;
    }
    const u = (ox - x) / scale;
    const v = (oy - y) / scale;
    applyZoom(clampedScale, ox - u * clampedScale, oy - v * clampedScale, { interactive });
  }

  function stepZoom(delta: number) {
    if (!open) return;
    setZoomAtPoint(Math.round((zoom.scale + delta) * 100) / 100, undefined, undefined, { interactive: false });
  }

  function toggleZoomAtPoint(clientX: number, clientY: number) {
    if (!open) return;
    if (zoom.scale > 1.05) {
      applyZoom(1, 0, 0, { interactive: false });
    } else {
      setZoomAtPoint(LIGHTBOX_DOUBLE_TAP_SCALE, clientX, clientY, { interactive: false });
    }
  }

  function goToIndex(nextIndex: number) {
    if (!open || total === 0) return;
    const clamped = Math.min(total - 1, Math.max(0, Number.isFinite(nextIndex) ? Math.trunc(nextIndex) : index));
    if (clamped !== index) resetZoom({ immediate: true });
    overlays.lightboxIndex = clamped;
    dragOffsetPx = 0;
  }

  function step(delta: number) {
    goToIndex(index + delta);
  }

  function clearClickSuppression() {
    if (suppressTimer) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
    suppressBackdropClick = false;
  }

  function armClickSuppression() {
    clearClickSuppression();
    suppressBackdropClick = true;
    suppressTimer = setTimeout(() => {
      suppressTimer = null;
      suppressBackdropClick = false;
    }, 400);
  }

  function detachPointerListeners() {
    const cleanup = pointerCleanup;
    pointerCleanup = null;
    cleanup?.();
  }

  function isControlTarget(target: EventTarget | null): boolean {
    return Boolean((target as Element | null)?.closest?.('.lightbox-nav, button'));
  }

  function getTouchPairMetrics(touches: TouchList) {
    const a = touches[0]!;
    const b = touches[1]!;
    return {
      distance: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
      midX: (a.clientX + b.clientX) / 2,
      midY: (a.clientY + b.clientY) / 2,
    };
  }

  function beginDrag(kind: 'touch' | 'pointer', x: number, y: number, pointerId: number | null = null) {
    clearClickSuppression();
    const mode = zoom.scale > 1.001 ? 'pan' : 'swipe';
    drag = {
      kind,
      mode,
      pointerId,
      startX: x,
      startY: y,
      startZoomX: zoom.x,
      startZoomY: zoom.y,
      startTime: performance.now(),
      dx: 0,
      dy: 0,
      axis: null,
      moved: false,
    };
    if (mode === 'pan') isPanning = true;
  }

  function moveDrag(x: number, y: number): boolean {
    if (!drag) return false;
    drag.dx = x - drag.startX;
    drag.dy = y - drag.startY;
    if (Math.abs(drag.dx) > LIGHTBOX_DRAG_SLOP_PX || Math.abs(drag.dy) > LIGHTBOX_DRAG_SLOP_PX) {
      drag.moved = true;
    }

    if (drag.mode === 'pan') {
      applyZoom(zoom.scale, drag.startZoomX + drag.dx, drag.startZoomY + drag.dy, { interactive: true });
      return true;
    }

    if (!drag.axis) {
      if (Math.abs(drag.dx) <= LIGHTBOX_DRAG_SLOP_PX && Math.abs(drag.dy) <= LIGHTBOX_DRAG_SLOP_PX) return false;
      drag.axis = Math.abs(drag.dx) > Math.abs(drag.dy) ? 'x' : 'y';
    }
    if (drag.axis !== 'x') return false;

    const pastStart = drag.dx > 0 && index === 0;
    const pastEnd = drag.dx < 0 && index === total - 1;
    dragOffsetPx = total <= 1 || pastStart || pastEnd ? drag.dx * LIGHTBOX_EDGE_DAMPING : drag.dx;
    isDragging = true;
    return true;
  }

  function endDrag(cancelled = false) {
    const active = drag;
    drag = null;
    isDragging = false;
    isPanning = false;
    isZoomInteracting = false;
    dragOffsetPx = 0;
    if (!active) return;
    if (active.mode === 'pan') {
      if (active.moved) armClickSuppression();
      return;
    }
    if (active.axis === 'x') armClickSuppression();
    if (!open) return;
    let nextIndex = index;
    if (!cancelled && active.axis === 'x') {
      nextIndex = resolveLightboxSwipe(
        active.dx,
        performance.now() - active.startTime,
        stageEl?.clientWidth || 0,
        index,
        total,
      );
    }
    goToIndex(nextIndex);
  }

  function handleKeydown(event: KeyboardEvent) {
    if (!open || event.defaultPrevented || overlays.cropper) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      overlays.closeLightbox();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      step(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      step(1);
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      stepZoom(LIGHTBOX_ZOOM_STEP);
    } else if (event.key === '-' || event.key === '_') {
      event.preventDefault();
      stepZoom(-LIGHTBOX_ZOOM_STEP);
    } else if (event.key === '0') {
      event.preventDefault();
      applyZoom(1, 0, 0, { interactive: false });
    }
  }

  function handleBackdropClick(event: MouseEvent) {
    if (!open) return;
    if (suppressBackdropClick) {
      clearClickSuppression();
      return;
    }
    const target = event.target as Element | null;
    const isBackdrop =
      target === lightboxEl ||
      target === stageEl ||
      target === trackEl ||
      Boolean(target?.classList?.contains('lightbox-slide')) ||
      Boolean(target?.classList?.contains('lightbox-topbar'));
    if (isBackdrop) overlays.closeLightbox();
  }

  function handlePointerDown(event: PointerEvent) {
    if (!open || event.pointerType === 'touch' || event.button !== 0) return;
    if (isControlTarget(event.target)) return;
    if (event.pointerType === 'mouse') event.preventDefault();

    detachPointerListeners();
    const pointerId = event.pointerId;
    beginDrag('pointer', event.clientX, event.clientY, pointerId);

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId || drag?.kind !== 'pointer') return;
      if (moveDrag(moveEvent.clientX, moveEvent.clientY)) moveEvent.preventDefault();
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      detachPointerListeners();
      if (drag?.kind === 'pointer') {
        moveDrag(upEvent.clientX, upEvent.clientY);
        endDrag(false);
      }
    };
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return;
      detachPointerListeners();
      if (drag?.kind === 'pointer') endDrag(true);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    pointerCleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
  }

  // Track open/re-open/close transitions, body scroll lock, and focus restoration
  $effect(() => {
    const isOpen = open;
    const seq = openSeq;
    untrack(() => {
      if (isOpen && seq !== lastOpenSeq) {
        const wasAlreadyOpen = lastOpenSeq !== 0;
        lastOpenSeq = seq;
        if (!wasAlreadyOpen) {
          const active = document.activeElement as HTMLElement | null;
          returnFocus = active && active !== document.body && !lightboxEl?.contains(active) ? active : null;
        }
        detachPointerListeners();
        drag = null;
        pinch = null;
        clearClickSuppression();
        loadedUrls = {};
        requestedSlides = {};
        lastActiveIndex = index;
        lastActiveUrl = current?.url ?? null;
        resetZoom({ immediate: true });
        isDragging = true;
        dragOffsetPx = 0;
        document.body.classList.add('lightbox-open');
        requestAnimationFrame(() => {
          if (!open || overlays.lightboxOpenSeq !== seq) return;
          isDragging = false;
          try {
            closeBtnEl?.focus({ preventScroll: true });
          } catch {
            closeBtnEl?.focus();
          }
        });
      } else if (!isOpen && lastOpenSeq !== 0) {
        lastOpenSeq = 0;
        lastActiveIndex = -1;
        lastActiveUrl = null;
        detachPointerListeners();
        drag = null;
        pinch = null;
        clearClickSuppression();
        resetZoom({ immediate: true });
        document.body.classList.remove('lightbox-open');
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
    });
  });

  // Monotonically record requested slides so swiping away never unloads already-loaded images
  $effect(() => {
    if (!open) return;
    const curIndex = index;
    const curItems = items;
    untrack(() => {
      for (let i = 0; i < curItems.length; i += 1) {
        const item = curItems[i];
        if (!item || !shouldLoadLightboxSlide(i, curIndex)) continue;
        const key = `${i}-${item.url}`;
        if (!requestedSlides[key]) requestedSlides[key] = true;
      }
    });
  });

  // Reset zoom if the active slide image URL changes in place (e.g. after cropping)
  $effect(() => {
    if (!open) return;
    const curIndex = index;
    const curUrl = current?.url ?? null;
    untrack(() => {
      if (lastActiveIndex === curIndex && lastActiveUrl && curUrl && curUrl !== lastActiveUrl) {
        resetZoom({ immediate: true });
      }
      lastActiveIndex = curIndex;
      lastActiveUrl = curUrl;
    });
  });

  $effect(() => {
    const el = stageEl;
    if (!el) return;

    const onTouchStart = (event: TouchEvent) => {
      if (!open) return;
      if (event.touches.length === 2) {
        const pendingOffset = dragOffsetPx;
        if (drag?.kind === 'touch') endDrag(true);
        const { distance, midX, midY } = getTouchPairMetrics(event.touches);
        const img = getActiveImage();
        const { cx: rawCx, cy } = getImageCenter(img);
        const cx = rawCx - pendingOffset;
        const ox = midX - cx;
        const oy = midY - cy;
        pinch = {
          startDistance: Math.max(1, distance),
          startScale: zoom.scale,
          anchorU: (ox - zoom.x) / zoom.scale,
          anchorV: (oy - zoom.y) / zoom.scale,
        };
        lastTap = null;
        return;
      }
      if (event.touches.length !== 1) {
        if (drag?.kind === 'touch') endDrag(true);
        pinch = null;
        return;
      }
      if (isControlTarget(event.target)) return;
      const touch = event.touches[0];
      if (touch) beginDrag('touch', touch.clientX, touch.clientY);
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!open) return;
      if (event.touches.length === 2 && pinch) {
        if (event.cancelable) event.preventDefault();
        const { distance, midX, midY } = getTouchPairMetrics(event.touches);
        const nextScale = Math.min(
          LIGHTBOX_ZOOM_MAX,
          Math.max(LIGHTBOX_ZOOM_MIN, pinch.startScale * (distance / pinch.startDistance)),
        );
        const img = getActiveImage();
        const { cx, cy } = getImageCenter(img);
        const ox = midX - cx;
        const oy = midY - cy;
        applyZoom(nextScale, ox - pinch.anchorU * nextScale, oy - pinch.anchorV * nextScale, {
          interactive: true,
        });
        return;
      }
      if (!drag || drag.kind !== 'touch') return;
      if (event.touches.length > 1) {
        endDrag(true);
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      if (moveDrag(touch.clientX, touch.clientY) && event.cancelable) event.preventDefault();
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (pinch && event.touches.length < 2) {
        pinch = null;
        isZoomInteracting = false;
        armClickSuppression();
        if (event.touches.length === 1 && zoom.scale > 1.001) {
          const remaining = event.touches[0];
          if (remaining) beginDrag('touch', remaining.clientX, remaining.clientY);
        }
        return;
      }
      if (drag?.kind !== 'touch') return;
      if (event.touches.length > 0) return;
      const touch = event.changedTouches?.[0];
      if (touch) moveDrag(touch.clientX, touch.clientY);
      const wasTap = !drag.moved && touch && Boolean((event.target as Element | null)?.closest?.('.lightbox-img'));
      endDrag(false);
      if (wasTap && touch) {
        const now = performance.now();
        const prev = lastTap;
        if (
          prev &&
          now - prev.time <= LIGHTBOX_DOUBLE_TAP_MS &&
          Math.hypot(touch.clientX - prev.x, touch.clientY - prev.y) <= LIGHTBOX_DOUBLE_TAP_DIST_PX
        ) {
          lastTap = null;
          lastTouchZoomAt = now;
          armClickSuppression();
          toggleZoomAtPoint(touch.clientX, touch.clientY);
        } else {
          lastTap = { time: now, x: touch.clientX, y: touch.clientY };
        }
      }
    };

    const onTouchCancel = () => {
      pinch = null;
      isZoomInteracting = false;
      if (drag?.kind === 'touch') endDrag(true);
    };

    const onWheel = (event: WheelEvent) => {
      if (!open) return;
      if (isControlTarget(event.target)) return;
      event.preventDefault();
      const intensity = event.ctrlKey ? 0.01 : 0.002;
      const factor = Math.exp(-event.deltaY * intensity);
      setZoomAtPoint(zoom.scale * factor, event.clientX, event.clientY, { interactive: true });
    };

    const onDblClick = (event: MouseEvent) => {
      if (!open) return;
      if (isControlTarget(event.target)) return;
      if (!(event.target as Element | null)?.closest?.('.lightbox-img')) return;
      if (performance.now() - lastTouchZoomAt < 500) return;
      event.preventDefault();
      toggleZoomAtPoint(event.clientX, event.clientY);
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd);
    el.addEventListener('touchcancel', onTouchCancel);
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('dblclick', onDblClick);
    return () => {
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchCancel);
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('dblclick', onDblClick);
      detachPointerListeners();
      clearClickSuppression();
      document.body.classList.remove('lightbox-open');
    };
  });

  function markLoaded(slideKey: string) {
    if (!loadedUrls[slideKey]) loadedUrls[slideKey] = true;
  }
</script>

<svelte:document onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
<div
  id="lightbox"
  bind:this={lightboxEl}
  class={['lightbox', !open && 'hidden']}
  role="dialog"
  aria-modal="true"
  aria-label="Photo preview"
  tabindex="-1"
  onpointerdown={() => {
    if (suppressBackdropClick && !drag) clearClickSuppression();
  }}
  onclick={handleBackdropClick}
>
  <div class="lightbox-topbar">
    <span id="lightbox-counter" class={['lightbox-counter', !multiple && 'hidden']} aria-live="polite">
      {multiple ? `${index + 1} / ${total}` : ''}
    </span>
    <div class="lightbox-zoom-controls" role="group" aria-label="Zoom controls">
      <button
        id="lightbox-zoom-out"
        type="button"
        class="lightbox-zoom-btn"
        aria-label="Zoom out"
        disabled={zoom.scale <= LIGHTBOX_ZOOM_MIN + 0.001}
        onclick={() => stepZoom(-LIGHTBOX_ZOOM_STEP)}
      >&minus;</button>
      <button
        id="lightbox-zoom-reset"
        type="button"
        class="lightbox-zoom-btn lightbox-zoom-level"
        aria-label={isZoomed ? `Reset zoom (${zoomPercent})` : 'Zoom level 100%'}
        disabled={!isZoomed}
        onclick={() => applyZoom(1, 0, 0, { interactive: false })}
      >{zoomPercent}</button>
      <button
        id="lightbox-zoom-in"
        type="button"
        class="lightbox-zoom-btn"
        aria-label="Zoom in"
        disabled={zoom.scale >= LIGHTBOX_ZOOM_MAX - 0.001}
        onclick={() => stepZoom(LIGHTBOX_ZOOM_STEP)}
      >+</button>
    </div>
    <button
      id="lightbox-crop"
      type="button"
      class={['lightbox-crop-btn', typeof current?.onCrop !== 'function' && 'hidden']}
      aria-label="Crop photo"
      onclick={() => {
        if (current?.onCrop) current.onCrop(index);
      }}
    >Crop</button>
    <button
      id="lightbox-close"
      bind:this={closeBtnEl}
      type="button"
      class="lightbox-close"
      aria-label="Close"
      onclick={() => overlays.closeLightbox()}
    >&times;</button>
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    id="lightbox-stage"
    bind:this={stageEl}
    class={['lightbox-stage', isZoomed && 'is-zoomed', isPanning && 'is-panning', isZoomInteracting && 'is-zoom-interacting']}
    onpointerdown={handlePointerDown}
  >
    <button
      id="lightbox-prev"
      type="button"
      class={['lightbox-nav lightbox-prev', !multiple && 'hidden']}
      aria-label="Previous photo"
      disabled={index === 0}
      onclick={() => step(-1)}
    >
      <Icon kind="chevron-left" size={22} />
    </button>

    <div
      id="lightbox-track"
      bind:this={trackEl}
      class={['lightbox-track', isDragging && 'is-dragging']}
      style:transform={open ? trackTransform : ''}
    >
      {#if open}
        {#each items as item, slideIndex (`${slideIndex}-${item.url}`)}
          {const slideKey = $derived(`${slideIndex}-${item.url}`)}
          {const loadNow = $derived(Boolean(requestedSlides[slideKey]) || shouldLoadLightboxSlide(slideIndex, index))}
          {const isActive = $derived(slideIndex === index)}
          {const imgTransform = $derived(
            isActive && zoom.scale > 1.001
              ? `translate3d(${zoom.x.toFixed(2)}px, ${zoom.y.toFixed(2)}px, 0) scale(${zoom.scale.toFixed(4)})`
              : '')}
          <div class="lightbox-slide" aria-hidden={isActive ? 'false' : 'true'}>
            <img
              class={['lightbox-img', Boolean(loadedUrls[slideKey]) && 'is-loaded']}
              src={loadNow ? item.url : undefined}
              data-src={item.url}
              alt={item.alt || item.caption || 'Listing photo'}
              draggable={false}
              decoding="sync"
              style:transform={imgTransform}
              {@attach (node: HTMLImageElement) => {
                if (!loadNow) return;
                if (node.getAttribute('src') && node.complete && node.naturalWidth > 0) {
                  untrack(() => markLoaded(slideKey));
                }
              }}
              onload={() => markLoaded(slideKey)}
              onerror={() => markLoaded(slideKey)}
            />
          </div>
        {/each}
      {/if}
    </div>

    <button
      id="lightbox-next"
      type="button"
      class={['lightbox-nav lightbox-next', !multiple && 'hidden']}
      aria-label="Next photo"
      disabled={index >= total - 1}
      onclick={() => step(1)}
    >
      <Icon kind="chevron-right" size={22} />
    </button>
  </div>

  <p id="lightbox-caption" class="lightbox-caption">{current?.caption || ''}</p>
</div>

<style>
  .lightbox {
    position: fixed;
    inset: 0;
    z-index: 60;
    background: rgba(0, 0, 0, 0.94);
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: calc(12px + env(safe-area-inset-top)) 0 calc(16px + env(safe-area-inset-bottom));
    gap: 10px;
    overscroll-behavior: contain;
    user-select: none;
    -webkit-user-select: none;
  }

  .lightbox-topbar {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 0 16px;
    flex-shrink: 0;
    box-sizing: border-box;
  }

  .lightbox-counter {
    color: #e2e8f0;
    font-size: 14px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .lightbox-zoom-controls {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    background: rgba(255, 255, 255, 0.14);
    border-radius: 999px;
    padding: 2px;
    gap: 2px;
    flex-shrink: 0;
  }

  .lightbox-zoom-btn {
    min-width: 34px;
    height: 36px;
    padding: 0 6px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: #ffffff;
    font-size: 18px;
    font-weight: 600;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 150ms ease, opacity 150ms ease;
  }

  .lightbox-zoom-level {
    min-width: 52px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }

  .lightbox-zoom-btn:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.22);
  }

  .lightbox-zoom-btn:focus-visible {
    outline: 2px solid #ffffff;
    outline-offset: 2px;
  }

  .lightbox-zoom-btn:disabled {
    opacity: 0.35;
    cursor: default;
  }

  .lightbox-crop-btn {
    height: 40px;
    padding: 0 14px;
    border-radius: 999px;
    border: 0;
    background: rgba(255, 255, 255, 0.16);
    color: #ffffff;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
    transition: background-color 150ms ease;
  }

  .lightbox-crop-btn:hover {
    background: rgba(255, 255, 255, 0.26);
  }

  .lightbox-close {
    width: 44px;
    height: 44px;
    flex-shrink: 0;
    border: 0;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.16);
    color: #ffffff;
    font-size: 26px;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }

  .lightbox-close:hover {
    background: rgba(255, 255, 255, 0.26);
  }

  .lightbox-close:focus-visible {
    outline: 2px solid #ffffff;
    outline-offset: 2px;
  }

  .lightbox-stage {
    position: relative;
    flex: 1;
    width: 100%;
    min-height: 0;
    overflow: hidden;
    display: flex;
    align-items: center;
    touch-action: pan-y;
  }

  .lightbox-stage.is-zoomed {
    touch-action: none;
    cursor: grab;
  }

  .lightbox-stage.is-panning {
    cursor: grabbing;
  }

  .lightbox-track {
    display: flex;
    flex: 0 0 100%;
    width: 100%;
    min-width: 0;
    height: 100%;
    transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
  }

  .lightbox-track.is-dragging {
    will-change: transform;
    transition: none;
  }

  .lightbox-slide {
    flex: 0 0 100%;
    width: 100%;
    min-width: 0;
    height: 100%;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 8px 16px;
    box-sizing: border-box;
  }

  .lightbox-img {
    width: auto;
    height: auto;
    min-width: 0;
    min-height: 0;
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 8px;
    opacity: 0;
    transform-origin: center center;
    transition: opacity 120ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
    user-select: none;
    -webkit-user-select: none;
    -webkit-user-drag: none;
  }

  .lightbox-stage.is-zoom-interacting .lightbox-img {
    will-change: transform;
    transition: opacity 120ms ease;
  }

  .lightbox-img.is-loaded {
    opacity: 1;
  }

  @media (hover: hover) {
    .lightbox-stage:not(.is-zoomed) .lightbox-img.is-loaded {
      cursor: zoom-in;
    }
  }

  .lightbox-nav {
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    z-index: 2;
    width: 38px;
    height: 38px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: rgba(255, 255, 255, 0.16);
    color: #ffffff;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background-color 150ms ease, opacity 150ms ease;
  }

  .lightbox-nav :global(svg) {
    display: block;
    pointer-events: none;
  }

  .lightbox-prev {
    left: 10px;
  }

  .lightbox-next {
    right: 10px;
  }

  .lightbox-nav:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.28);
  }

  .lightbox-nav:focus-visible {
    outline: 2px solid #ffffff;
    outline-offset: 2px;
  }

  .lightbox-nav:disabled {
    opacity: 0.25;
    cursor: default;
  }

  .lightbox-caption {
    color: #e2e8f0;
    font-size: 13px;
    margin: 0;
    text-align: center;
    padding: 0 16px;
    flex-shrink: 0;
    min-height: 1.4em;
    max-width: 100%;
    box-sizing: border-box;
    overflow-wrap: anywhere;
  }

  @media (min-width: 640px) {
    .lightbox-slide {
      padding: 8px 64px;
    }

    .lightbox-nav {
      width: 44px;
      height: 44px;
    }

    .lightbox-prev {
      left: 14px;
    }

    .lightbox-next {
      right: 14px;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .lightbox-track,
    .lightbox-img {
      transition: none;
    }
  }
</style>
