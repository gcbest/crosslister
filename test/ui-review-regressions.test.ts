import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { androidIntentUrl, draftAppHref, safeHttpUrl } from '../src/web/ui/lib/links.ts';

test('safeHttpUrl, androidIntentUrl, and draftAppHref reject unsafe schemes and strip fragments before #Intent', () => {
  assert.equal(safeHttpUrl('https://www.ebay.com/itm/123'), 'https://www.ebay.com/itm/123');
  assert.equal(safeHttpUrl('http://example.com/path?a=1'), 'http://example.com/path?a=1');
  assert.equal(safeHttpUrl('javascript:alert(1)'), null);
  assert.equal(safeHttpUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(safeHttpUrl('not a url'), null);
  assert.equal(safeHttpUrl(''), null);
  assert.equal(safeHttpUrl(null), null);

  assert.equal(draftAppHref('javascript:alert(1)', 'https://www.ebay.com/mys/drafts', 'com.ebay.mobile'), null);
  assert.equal(draftAppHref('data:text/html,hi'), null);
  assert.equal(draftAppHref('https://www.ebay.com/mys/drafts'), 'https://www.ebay.com/mys/drafts');

  const intent = androidIntentUrl(
    'https://www.etsy.com/your/shops/me/listing-editor/edit/12345?ref=app#section-price',
    'com.etsy.android.soe',
    'https://www.etsy.com/your/shops/me/listing-editor/edit/12345#section-price',
  );
  assert.ok(
    intent.startsWith('intent://www.etsy.com/your/shops/me/listing-editor/edit/12345?ref=app#Intent;'),
    `Expected fragment to be omitted before #Intent;, got: ${intent}`,
  );
  assert.ok(!intent.includes('#section-price#Intent;'));
  assert.ok(intent.includes('S.browser_fallback_url='));
  assert.equal(androidIntentUrl('javascript:alert(1)', 'com.ebay.mobile'), '');
});

test('photoGridReorder preserves Svelte Text nodes on badges, calls onReorder before onDraggingChange(false), and blocks multi-touch listener leaks', async () => {
  const reorderModulePath = '../src/web/ui/lib/reorder.ts';
  const { photoGridReorder } = (await import(reorderModulePath)) as {
    photoGridReorder: (params: {
      isEnabled: () => boolean;
      showCoverBadge?: boolean;
      onReorder: (keys: string[], opts: { source: 'drag' | 'keyboard'; focusKey?: string }) => void;
      onDraggingChange?: (dragging: boolean) => void;
    }) => (gridEl: unknown) => (() => void) | void;
  };
  // Minimal DOM + globals harness for photoGridReorder
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevDocument = g.document;
  const prevNode = g.Node;
  const prevRaf = g.requestAnimationFrame;
  const prevCancelRaf = g.cancelAnimationFrame;

  const winListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const addWin = (type: string, fn: (...args: unknown[]) => void) => {
    let set = winListeners.get(type);
    if (!set) {
      set = new Set();
      winListeners.set(type, set);
    }
    set.add(fn);
  };
  const removeWin = (type: string, fn: (...args: unknown[]) => void) => {
    winListeners.get(type)?.delete(fn);
  };
  const dispatchWin = (type: string, event: Record<string, unknown>) => {
    for (const fn of Array.from(winListeners.get(type) ?? [])) fn(event);
  };

  class MockClassList {
    #set = new Set<string>();
    constructor(initial: string[] = []) {
      for (const c of initial) this.#set.add(c);
    }
    add(...cls: string[]) {
      for (const c of cls) this.#set.add(c);
    }
    remove(...cls: string[]) {
      for (const c of cls) this.#set.delete(c);
    }
    toggle(c: string, force?: boolean) {
      if (force === undefined) {
        if (this.#set.has(c)) this.#set.delete(c);
        else this.#set.add(c);
      } else if (force) {
        this.#set.add(c);
      } else {
        this.#set.delete(c);
      }
    }
    contains(c: string) {
      return this.#set.has(c);
    }
  }

  class MockTextNode {
    nodeType = 3;
    nodeValue: string;
    constructor(value: string) {
      this.nodeValue = value;
    }
  }

  class MockBadge {
    classList: MockClassList;
    firstChild: MockTextNode;
    #textContentReplaced = false;
    constructor(text: string, isCover: boolean) {
      this.classList = new MockClassList(isCover ? ['photo-badge', 'cover'] : ['photo-badge']);
      this.firstChild = new MockTextNode(text);
    }
    get textContent() {
      return this.firstChild.nodeValue;
    }
    set textContent(v: string) {
      this.#textContentReplaced = true;
      this.firstChild = new MockTextNode(v);
    }
    get textContentReplaced() {
      return this.#textContentReplaced;
    }
  }

  class MockHandle {
    disabled = false;
    tile: MockTile;
    constructor(tile: MockTile) {
      this.tile = tile;
    }
    closest(sel: string) {
      if (sel === '.photo-drag-handle') return this;
      if (sel === '.photo-tile') return this.tile;
      return null;
    }
    setPointerCapture() {}
    hasPointerCapture() {
      return false;
    }
    releasePointerCapture() {}
  }

  class MockTile {
    dataset: { photoKey: string };
    badge: MockBadge;
    handle: MockHandle;
    classList = new MockClassList(['photo-tile']);
    style: Record<string, string> = {};
    isConnected = true;
    parentElement: MockGrid;
    offsetLeft: number;
    offsetTop = 0;
    offsetWidth = 100;
    offsetHeight = 100;
    constructor(grid: MockGrid, key: string, text: string, isCover: boolean, left: number) {
      this.parentElement = grid;
      this.dataset = { photoKey: key };
      this.badge = new MockBadge(text, isCover);
      this.handle = new MockHandle(this);
      this.offsetLeft = left;
    }
    querySelector(sel: string) {
      if (sel === '.photo-badge') return this.badge;
      if (sel === '.photo-drag-handle') return this.handle;
      return null;
    }
    getBoundingClientRect() {
      return { left: this.offsetLeft, top: this.offsetTop, width: this.offsetWidth, height: this.offsetHeight };
    }
    cloneNode() {
      return {
        className: '',
        style: {} as Record<string, string>,
        setAttribute() {},
        remove() {},
      };
    }
    after(other: MockTile) {
      this.parentElement.moveRelative(other, this, 'after');
    }
    before(other: MockTile) {
      this.parentElement.moveRelative(other, this, 'before');
    }
  }

  class MockGrid {
    tiles: MockTile[] = [];
    listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    offsetWidth = 220;
    addEventListener(type: string, fn: (...args: unknown[]) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (...args: unknown[]) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatch(type: string, event: Record<string, unknown>) {
      for (const fn of Array.from(this.listeners.get(type) ?? [])) fn(event);
    }
    contains(el: unknown) {
      return this.tiles.includes(el as MockTile);
    }
    querySelectorAll(sel: string) {
      return sel === '.photo-tile' ? [...this.tiles] : [];
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 220, bottom: 120, width: 220, height: 120 };
    }
    moveRelative(node: MockTile, ref: MockTile, pos: 'before' | 'after') {
      const idx = this.tiles.indexOf(node);
      if (idx !== -1) this.tiles.splice(idx, 1);
      const refIdx = this.tiles.indexOf(ref);
      this.tiles.splice(pos === 'after' ? refIdx + 1 : refIdx, 0, node);
      this.tiles.forEach((t, i) => {
        t.offsetLeft = i * 110;
      });
    }
    append(node: MockTile) {
      const idx = this.tiles.indexOf(node);
      if (idx !== -1) this.tiles.splice(idx, 1);
      this.tiles.push(node);
      this.tiles.forEach((t, i) => {
        t.offsetLeft = i * 110;
      });
    }
  }

  try {
    (globalThis as Record<string, unknown>).Node = { TEXT_NODE: 3 };
    (globalThis as Record<string, unknown>).requestAnimationFrame = () => 1;
    (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};
    (globalThis as Record<string, unknown>).window = {
      innerHeight: 800,
      scrollBy() {},
      addEventListener: addWin,
      removeEventListener: removeWin,
    };
    (globalThis as Record<string, unknown>).document = {
      documentElement: { clientHeight: 800 },
      body: {
        classList: new MockClassList(),
        append() {},
      },
    };

    const grid = new MockGrid();
    const tile1 = new MockTile(grid, 'a.jpg', '1 Cover', true, 0);
    const tile2 = new MockTile(grid, 'b.jpg', '2', false, 110);
    grid.tiles = [tile1, tile2];

    const origTextNode1 = tile1.badge.firstChild;
    const origTextNode2 = tile2.badge.firstChild;

    const callOrder: string[] = [];
    const detach = photoGridReorder({
      isEnabled: () => true,
      showCoverBadge: true,
      onDraggingChange: (dragging) => callOrder.push(`dragging:${dragging}`),
      onReorder: (keys) => callOrder.push(`reorder:${keys.join(',')}`),
    })(grid);

    // 1. Multi-touch guard: first pointerdown starts session, second pointerdown is ignored
    grid.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      pointerId: 1,
      clientX: 20,
      clientY: 20,
      target: tile1.handle,
    });
    assert.equal(winListeners.get('pointermove')?.size, 1);

    // Second concurrent pointerdown must not register duplicate window listeners
    grid.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      pointerId: 2,
      clientX: 130,
      clientY: 20,
      target: tile2.handle,
    });
    assert.equal(winListeners.get('pointermove')?.size, 1);

    // Drag tile1 across tile2
    dispatchWin('pointermove', { pointerId: 1, clientX: 30, clientY: 20, preventDefault() {} });
    dispatchWin('pointermove', { pointerId: 1, clientX: 150, clientY: 20, preventDefault() {} });

    // During drag, badges updated in place without replacing Text nodes
    assert.equal(tile2.badge.firstChild, origTextNode2);
    assert.equal(tile1.badge.firstChild, origTextNode1);
    assert.equal(tile2.badge.firstChild.nodeValue, '1 Cover');
    assert.equal(tile1.badge.firstChild.nodeValue, '2');
    assert.equal(tile1.badge.textContentReplaced, false);
    assert.equal(tile2.badge.textContentReplaced, false);

    // Drop
    dispatchWin('pointerup', { pointerId: 1 });

    // After drop, DOM restored in place without replacing Text nodes, and onReorder runs BEFORE dragging:false
    assert.equal(tile1.badge.firstChild, origTextNode1);
    assert.equal(tile2.badge.firstChild, origTextNode2);
    assert.equal(tile1.badge.firstChild.nodeValue, '1 Cover');
    assert.equal(tile2.badge.firstChild.nodeValue, '2');
    assert.deepEqual(callOrder, ['dragging:true', 'reorder:b.jpg,a.jpg', 'dragging:false']);
    assert.equal(winListeners.get('pointermove')?.size ?? 0, 0);

    if (typeof detach === 'function') detach();
  } finally {
    (globalThis as Record<string, unknown>).window = prevWindow;
    (globalThis as Record<string, unknown>).document = prevDocument;
    (globalThis as Record<string, unknown>).Node = prevNode;
    (globalThis as Record<string, unknown>).requestAnimationFrame = prevRaf;
    (globalThis as Record<string, unknown>).cancelAnimationFrame = prevCancelRaf;
  }
});

test('Svelte 5 UI components avoid bind:value on type="number" inputs and keep StorageCard persistent in DetailView', () => {
  const componentsDir = path.resolve(process.cwd(), 'src', 'web', 'ui', 'components');
  const files = readdirSync(componentsDir).filter((f) => f.endsWith('.svelte'));
  const offenders: string[] = [];

  for (const file of files) {
    const src = readFileSync(path.join(componentsDir, file), 'utf8');
    // Match any <input ...> tag that contains both type="number" and bind:value
    const inputTags = src.match(/<input\b[\s\S]*?>/g) ?? [];
    for (const tag of inputTags) {
      if (/type=["']number["']/.test(tag) && /\bbind:value\b/.test(tag)) {
        offenders.push(`${file}: ${tag.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    }
  }
  assert.deepEqual(offenders, [], `Found bind:value on <input type="number">: ${offenders.join('\n')}`);

  const detailView = readFileSync(path.join(componentsDir, 'DetailView.svelte'), 'utf8');
  const storageCardMounts = detailView.match(/<StorageCard\b/g) ?? [];
  assert.equal(storageCardMounts.length, 1, 'DetailView should mount a single persistent StorageCard instance');

  const createLinkForm = readFileSync(path.join(componentsDir, 'CreateLinkForm.svelte'), 'utf8');
  assert.ok(
    createLinkForm.includes("{#if chosen.includes('ebay')}") &&
      createLinkForm.includes('id="create-link-quantity"'),
    'CreateLinkForm should conditionally render #create-link-quantity instead of hiding it with .hidden',
  );
});
