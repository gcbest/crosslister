import type { Attachment } from 'svelte/attachments';

export interface PhotoGridReorderParams {
  isEnabled: () => boolean;
  showCoverBadge?: boolean;
  onReorder: (keys: string[], opts: { source: 'drag' | 'keyboard'; focusKey?: string }) => void;
  onDraggingChange?: (dragging: boolean) => void;
}

export function focusPhotoDragHandle(container: ParentNode | null, key: string): void {
  if (!container || !key) return;
  for (const tile of container.querySelectorAll<HTMLElement>('.photo-tile')) {
    if (tile.dataset.photoKey === key) {
      const handle = tile.querySelector<HTMLButtonElement>('.photo-drag-handle');
      if (handle && !handle.disabled) handle.focus();
      return;
    }
  }
}

function syncGridBadges(gridEl: HTMLElement, showCoverBadge: boolean): void {
  const tiles = Array.from(gridEl.querySelectorAll<HTMLElement>('.photo-tile'));
  tiles.forEach((tile, index) => {
    const badge = tile.querySelector('.photo-badge');
    if (!badge) return;
    const isCover = showCoverBadge && index === 0;
    const nextText = isCover ? '1 Cover' : String(index + 1);
    badge.classList.toggle('cover', isCover);
    const tn = badge.firstChild;
    if (tn && tn.nodeType === Node.TEXT_NODE) {
      tn.nodeValue = nextText;
    } else {
      badge.textContent = nextText;
    }
  });
}

/**
 * Pointer + keyboard drag-and-drop reorder attachment for `.photo-grid`.
 * Restores DOM tile nodes to their exact pre-drag order before calling `onReorder`
 * so Svelte's keyed `{#each}` always owns the authoritative DOM mutation.
 */
export function photoGridReorder(params: PhotoGridReorderParams): Attachment<HTMLElement> {
  return (gridEl: HTMLElement) => {
    let suppressClickUntil = 0;

    const onClickCapture = (event: MouseEvent) => {
      if (Date.now() < suppressClickUntil) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const onKeydown = (event: KeyboardEvent) => {
      if (!params.isEnabled()) return;
      const target = event.target as Element | null;
      const handle = target?.closest?.('.photo-drag-handle') as HTMLButtonElement | null;
      if (!handle || handle.disabled) return;
      const tile = handle.closest('.photo-tile') as HTMLElement | null;
      if (!tile || !gridEl.contains(tile)) return;
      const tiles = Array.from(gridEl.querySelectorAll<HTMLElement>('.photo-tile'));
      const fromIndex = tiles.indexOf(tile);
      if (fromIndex === -1 || tiles.length < 2) return;

      let toIndex = fromIndex;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') toIndex = Math.max(0, fromIndex - 1);
      else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') toIndex = Math.min(tiles.length - 1, fromIndex + 1);
      else if (event.key === 'Home') toIndex = 0;
      else if (event.key === 'End') toIndex = tiles.length - 1;
      else return;

      if (toIndex === fromIndex) return;
      event.preventDefault();
      const keys = tiles.map((t) => t.dataset.photoKey ?? '');
      const moved = keys.splice(fromIndex, 1)[0];
      if (!moved) return;
      keys.splice(toIndex, 0, moved);
      params.onReorder(keys, { source: 'keyboard', focusKey: moved });
    };

    let isDragging = false;
    let activeCleanup: (() => void) | null = null;

    const onPointerDown = (event: PointerEvent) => {
      if (!params.isEnabled()) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (isDragging || activeCleanup) return;
      const target = event.target as Element | null;
      const tile = target?.closest?.('.photo-tile') as HTMLElement | null;
      if (!tile || !gridEl.contains(tile)) return;
      const tiles = Array.from(gridEl.querySelectorAll<HTMLElement>('.photo-tile'));
      if (tiles.length < 2) return;

      const handle = target?.closest?.('.photo-drag-handle') as HTMLButtonElement | null;
      if (handle) {
        if (handle.disabled) return;
      } else {
        const inWrap = target?.closest?.('.photo-tile-img-wrap');
        if (!inWrap || target?.closest?.('button')) return;
      }

      const showCoverBadge = params.showCoverBadge ?? true;
      const pointerId = event.pointerId;
      const isTouch = event.pointerType === 'touch';
      const captureTarget = handle ?? tile;
      const startX = event.clientX;
      const startY = event.clientY;
      let lastX = startX;
      let lastY = startY;
      let active = false;
      let finished = false;
      let pressTimer: ReturnType<typeof setTimeout> | null = null;
      let scrollRaf: number | null = null;
      let ghost: HTMLElement | null = null;
      let offsetX = 0;
      let offsetY = 0;
      let ghostOriginLeft = 0;
      let ghostOriginTop = 0;
      let originalNodes: HTMLElement[] = [];
      let originalOrder: string[] = [];

      const readOrder = () =>
        Array.from(gridEl.querySelectorAll<HTMLElement>('.photo-tile')).map((t) => t.dataset.photoKey ?? '');

      const restoreDomOrder = () => {
        for (const node of originalNodes) {
          if (node.parentElement === gridEl) gridEl.append(node);
        }
        syncGridBadges(gridEl, showCoverBadge);
      };

      const updateGhostPosition = () => {
        if (!ghost) return;
        const dx = lastX - offsetX - ghostOriginLeft;
        const dy = lastY - offsetY - ghostOriginTop;
        ghost.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.04)`;
      };

      const findTargetTile = (): HTMLElement | null => {
        const gridRect = gridEl.getBoundingClientRect();
        if (
          lastX < gridRect.left - 48 ||
          lastX > gridRect.right + 48 ||
          lastY < gridRect.top - 48 ||
          lastY > gridRect.bottom + 48
        ) {
          return null;
        }
        const relX = lastX - gridRect.left;
        const relY = lastY - gridRect.top;
        const currentTiles = Array.from(gridEl.querySelectorAll<HTMLElement>('.photo-tile'));
        for (const candidate of currentTiles) {
          const left = candidate.offsetLeft;
          const top = candidate.offsetTop;
          const right = left + candidate.offsetWidth;
          const bottom = top + candidate.offsetHeight;
          if (relX >= left && relX <= right && relY >= top && relY <= bottom) {
            return candidate;
          }
        }
        const clampedX = Math.max(0, Math.min(gridRect.width, relX));
        const clampedY = Math.max(0, Math.min(gridRect.height, relY));
        let best: HTMLElement | null = null;
        let bestDist = Infinity;
        for (const candidate of currentTiles) {
          const cx = candidate.offsetLeft + candidate.offsetWidth / 2;
          const cy = candidate.offsetTop + candidate.offsetHeight / 2;
          const dist = (clampedX - cx) ** 2 + (clampedY - cy) ** 2;
          if (dist < bestDist) {
            bestDist = dist;
            best = candidate;
          }
        }
        return best;
      };

      const swapIfNeeded = () => {
        const targetTile = findTargetTile();
        if (!targetTile || targetTile === tile) return;
        const currentTiles = Array.from(gridEl.querySelectorAll<HTMLElement>('.photo-tile'));
        const fromIdx = currentTiles.indexOf(tile);
        const toIdx = currentTiles.indexOf(targetTile);
        if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

        const siblings = currentTiles.filter((candidate) => candidate !== tile);
        const firstRects = new Map(siblings.map((candidate) => [candidate, candidate.getBoundingClientRect()]));

        if (fromIdx < toIdx) targetTile.after(tile);
        else targetTile.before(tile);

        syncGridBadges(gridEl, showCoverBadge);

        const movedSiblings: HTMLElement[] = [];
        for (const sibling of siblings) {
          const first = firstRects.get(sibling);
          if (!first) continue;
          const last = sibling.getBoundingClientRect();
          const dx = first.left - last.left;
          const dy = first.top - last.top;
          if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
          sibling.style.transition = 'none';
          sibling.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
          movedSiblings.push(sibling);
        }
        if (movedSiblings.length > 0) {
          void gridEl.offsetWidth;
          for (const sibling of movedSiblings) {
            sibling.style.transition = 'transform 160ms ease';
            sibling.style.transform = '';
            setTimeout(() => {
              sibling.style.transition = '';
            }, 190);
          }
        }
      };

      const autoScrollStep = () => {
        if (!active || finished) return;
        const threshold = 72;
        const vh = window.innerHeight || document.documentElement.clientHeight;
        let delta = 0;
        if (lastY < threshold) {
          delta = -Math.ceil(((threshold - lastY) / threshold) * 14);
        } else if (lastY > vh - threshold) {
          delta = Math.ceil(((lastY - (vh - threshold)) / threshold) * 14);
        }
        if (delta !== 0) {
          window.scrollBy(0, delta);
          swapIfNeeded();
        }
        scrollRaf = requestAnimationFrame(autoScrollStep);
      };

      const onTouchMove = (touchEvent: TouchEvent) => {
        if (active) touchEvent.preventDefault();
      };

      const onDragKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape' && active) {
          keyEvent.preventDefault();
          finish(true);
        }
      };

      const cancelActiveDrag = () => finish(true);

      const cleanupListeners = () => {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
        if (scrollRaf !== null) {
          cancelAnimationFrame(scrollRaf);
          scrollRaf = null;
        }
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('touchmove', onTouchMove);
        window.removeEventListener('keydown', onDragKeyDown);
        try {
          if (captureTarget.hasPointerCapture?.(pointerId)) {
            captureTarget.releasePointerCapture(pointerId);
          }
        } catch {
          // ignore
        }
        if (activeCleanup === cancelActiveDrag) activeCleanup = null;
      };

      const finish = (cancelled: boolean) => {
        if (finished) return;
        finished = true;
        cleanupListeners();
        if (!active) return;
        active = false;
        isDragging = false;
        if (ghost) {
          ghost.remove();
          ghost = null;
        }
        tile.classList.remove('is-dragging-placeholder');
        document.body.classList.remove('photo-reordering');

        const nextOrder = cancelled ? originalOrder : readOrder();
        // Always restore original DOM order before notifying Svelte so keyed {#each} stays in sync.
        restoreDomOrder();

        if (!cancelled) {
          suppressClickUntil = Date.now() + 350;
        }
        const changed =
          !cancelled &&
          nextOrder.length === originalOrder.length &&
          nextOrder.some((key, index) => key !== originalOrder[index]);

        if (changed) {
          params.onReorder(nextOrder, { source: 'drag' });
        }
        params.onDraggingChange?.(false);
      };

      const activateDrag = () => {
        if (active || finished || !tile.isConnected) return;
        active = true;
        isDragging = true;
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
        originalNodes = Array.from(gridEl.querySelectorAll<HTMLElement>('.photo-tile'));
        originalOrder = originalNodes.map((t) => t.dataset.photoKey ?? '');
        const rect = tile.getBoundingClientRect();
        offsetX = lastX - rect.left;
        offsetY = lastY - rect.top;
        ghostOriginLeft = rect.left;
        ghostOriginTop = rect.top;

        ghost = tile.cloneNode(true) as HTMLElement;
        ghost.className = 'photo-tile photo-drag-ghost';
        ghost.setAttribute('aria-hidden', 'true');
        ghost.style.width = `${rect.width}px`;
        ghost.style.height = `${rect.height}px`;
        ghost.style.left = `${rect.left}px`;
        ghost.style.top = `${rect.top}px`;
        ghost.style.transform = 'translate3d(0, 0, 0) scale(1.04)';
        document.body.append(ghost);

        tile.classList.add('is-dragging-placeholder');
        document.body.classList.add('photo-reordering');
        params.onDraggingChange?.(true);

        try {
          captureTarget.setPointerCapture?.(pointerId);
        } catch {
          // ignore
        }
        window.addEventListener('touchmove', onTouchMove, { passive: false });
        window.addEventListener('keydown', onDragKeyDown);
        updateGhostPosition();
        scrollRaf = requestAnimationFrame(autoScrollStep);
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId || finished) return;
        lastX = moveEvent.clientX;
        lastY = moveEvent.clientY;
        const dist = Math.hypot(lastX - startX, lastY - startY);

        if (!active) {
          if (handle) {
            if (dist >= 4) activateDrag();
          } else if (isTouch) {
            if (dist > 10) finish(true);
          } else if (dist >= 6) {
            activateDrag();
          }
          return;
        }

        moveEvent.preventDefault();
        updateGhostPosition();
        swapIfNeeded();
      };

      const onPointerUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        finish(false);
      };

      const onPointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return;
        finish(true);
      };

      activeCleanup = cancelActiveDrag;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);

      if (!handle && isTouch) {
        pressTimer = setTimeout(() => {
          pressTimer = null;
          if (!finished && !active) {
            try {
              navigator.vibrate?.(12);
            } catch {
              // ignore
            }
            activateDrag();
          }
        }, 180);
      }
    };

    gridEl.addEventListener('click', onClickCapture, true);
    gridEl.addEventListener('keydown', onKeydown);
    gridEl.addEventListener('pointerdown', onPointerDown);

    return () => {
      activeCleanup?.();
      gridEl.removeEventListener('click', onClickCapture, true);
      gridEl.removeEventListener('keydown', onKeydown);
      gridEl.removeEventListener('pointerdown', onPointerDown);
      document.body.classList.remove('photo-reordering');
    };
  };
}
