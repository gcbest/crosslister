import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { App } from '../src/app.ts';
import { JobQueue } from '../src/queue.ts';
import { ListingStore } from '../src/store.ts';
import type { Draft, Listing } from '../src/types.ts';
import { ActivityLog } from '../src/web/activity.ts';
import { WebServer } from '../src/web/server.ts';

const DEFAULT_CHROME_BIN = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const DEFAULT_OUT_DIR = path.resolve(process.cwd(), 'data', 'verify-ui');

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

class CdpClient {
  readonly #ws: WebSocket;
  #nextId = 1;
  readonly #pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  readonly #listeners = new Map<string, ((params: Record<string, unknown>) => void)[]>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as CdpMessage;
      if (msg.id !== undefined) {
        const entry = this.#pending.get(msg.id);
        if (!entry) return;
        this.#pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result ?? {});
      } else if (msg.method) {
        const handlers = this.#listeners.get(msg.method);
        if (handlers) for (const fn of handlers) fn(msg.params ?? {});
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting to Chrome DevTools.')), 10_000);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('WebSocket error connecting to Chrome DevTools.'));
      });
    });
    return new CdpClient(ws);
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): void {
    const list = this.#listeners.get(method) ?? [];
    list.push(handler);
    this.#listeners.set(method, list);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, 15_000);
      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    const exc = res['exceptionDetails'] as { text?: string; exception?: { description?: string } } | undefined;
    if (exc) throw new Error(exc.exception?.description || exc.text || 'Evaluation failed');
    const remote = res['result'] as { value?: T } | undefined;
    return remote?.value as T;
  }

  async screenshot(outFile: string): Promise<void> {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    const data = res['data'];
    if (typeof data !== 'string') throw new Error(`No screenshot data returned for ${outFile}`);
    writeFileSync(outFile, Buffer.from(data, 'base64'));
  }

  close(): void {
    try {
      this.#ws.close();
    } catch {
      /* ignore */
    }
  }
}

function writeSampleJpeg(outFile: string, width: number, height: number, hueShift: number): void {
  const bmpFile = `${outFile}.bmp`;
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerSize = 54;
  const buf = Buffer.alloc(headerSize + pixelBytes);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(headerSize + pixelBytes, 2);
  buf.writeUInt32LE(headerSize, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelBytes, 34);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = headerSize + y * rowStride + x * 3;
      const u = x / width;
      const v = y / height;
      const stripe = Math.sin((u + hueShift) * 14) * Math.cos((v + hueShift) * 10) * 0.5 + 0.5;
      buf[o] = Math.round((u * 0.5 + stripe * 0.5) * 220 + 25);
      buf[o + 1] = Math.round((v * 0.6 + (1 - stripe) * 0.4) * 200 + 30);
      buf[o + 2] = Math.round(((1 - u) * 0.4 + stripe * 0.6) * 210 + 30);
    }
  }
  writeFileSync(bmpFile, buf);
  execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', bmpFile, '--out', outFile], {
    stdio: 'ignore',
  });
  rmSync(bmpFile, { force: true });
}

async function waitFor<T>(fn: () => Promise<T | null | false>, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function checkLayout(cdp: CdpClient, viewName: string): Promise<CheckResult[]> {
  const report = await cdp.eval<{
    overflow: boolean;
    scrollWidth: number;
    innerWidth: number;
    issues: string[];
    tileCount: number;
    buttonCount: number;
    cropBtnCount: number;
  }>(`(() => {
    const issues = [];
    const scrollWidth = document.documentElement.scrollWidth;
    const innerWidth = window.innerWidth;
    const overflow = scrollWidth > innerWidth + 1;
    if (overflow) issues.push(\`horizontal overflow (\${scrollWidth}px > \${innerWidth}px)\`);

    const tiles = Array.from(document.querySelectorAll('.photo-tile'));
    let buttonCount = 0;
    let cropBtnCount = 0;

    for (const [ti, tile] of tiles.entries()) {
      const tr = tile.getBoundingClientRect();
      const actionBtns = Array.from(tile.querySelectorAll('.photo-tile-actions button')).filter(
        (b) => b.getBoundingClientRect().width > 0,
      );
      buttonCount += actionBtns.length;

      for (const btn of actionBtns) {
        const br = btn.getBoundingClientRect();
        const label = (btn.textContent || '').trim();
        if (br.right > tr.right + 1 || br.left < tr.left - 1) {
          issues.push(\`tile \${ti + 1} button "\${label}" overflows tile bounds (\${Math.round(br.right)} > \${Math.round(tr.right)})\`);
        }
        if (btn.scrollWidth > btn.clientWidth + 1) {
          issues.push(\`tile \${ti + 1} button "\${label}" text clipped (scrollWidth \${btn.scrollWidth} > clientWidth \${btn.clientWidth})\`);
        }
      }

      for (let i = 0; i < actionBtns.length; i++) {
        for (let j = i + 1; j < actionBtns.length; j++) {
          const a = actionBtns[i].getBoundingClientRect();
          const b = actionBtns[j].getBoundingClientRect();
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 1 && overlapY > 1) {
            issues.push(\`tile \${ti + 1} buttons overlap: "\${actionBtns[i].textContent?.trim()}" and "\${actionBtns[j].textContent?.trim()}"\`);
          }
        }
      }

      const cropBtn = tile.querySelector('.photo-crop-btn');
      if (cropBtn) {
        cropBtnCount += 1;
        const wrap = tile.querySelector('.photo-tile-img-wrap');
        if (wrap) {
          const wr = wrap.getBoundingClientRect();
          const cr = cropBtn.getBoundingClientRect();
          if (cr.right > wr.right + 1 || cr.bottom > wr.bottom + 1 || cr.left < wr.left - 1 || cr.top < wr.top - 1) {
            issues.push(\`tile \${ti + 1} crop button outside image wrap\`);
          }
          for (const otherSel of ['.photo-badge', '.photo-drag-handle']) {
            const other = wrap.querySelector(otherSel);
            if (!other) continue;
            const or = other.getBoundingClientRect();
            const overlapX = Math.min(cr.right, or.right) - Math.max(cr.left, or.left);
            const overlapY = Math.min(cr.bottom, or.bottom) - Math.max(cr.top, or.top);
            if (overlapX > 1 && overlapY > 1) {
              issues.push(\`tile \${ti + 1} crop button overlaps \${otherSel}\`);
            }
          }
        }
      }
    }

    return { overflow, scrollWidth, innerWidth, issues, tileCount: tiles.length, buttonCount, cropBtnCount };
  })()`);

  return [
    {
      name: `${viewName} layout`,
      ok: report.issues.length === 0,
      detail:
        report.issues.length === 0
          ? `ok (${report.tileCount} tiles, ${report.buttonCount} footer btns, ${report.cropBtnCount} crop btns, ${report.scrollWidth}/${report.innerWidth}px)`
          : report.issues.join('; '),
    },
  ];
}

function parseOutDir(argv: string[]): string {
  const idx = argv.indexOf('--out');
  if (idx !== -1 && argv[idx + 1]) return path.resolve(argv[idx + 1]!);
  return DEFAULT_OUT_DIR;
}

async function main(): Promise<void> {
  const chromeBin = process.env['CHROME_BIN'] || DEFAULT_CHROME_BIN;
  if (!existsSync(chromeBin)) {
    throw new Error(`Google Chrome not found at ${chromeBin}. Set CHROME_BIN to your Chrome binary.`);
  }

  const outDir = parseOutDir(process.argv.slice(2));
  mkdirSync(outDir, { recursive: true });

  const workDir = mkdtempSync(path.join(os.tmpdir(), 'crosslister-verify-ui-'));
  const chromeProfileDir = path.join(workDir, 'chrome-profile');
  mkdirSync(chromeProfileDir, { recursive: true });

  const listingId = 'verify-sample';
  const photoDir = path.join(workDir, 'photos', listingId);
  mkdirSync(photoDir, { recursive: true });
  const photo1 = path.join(photoDir, '01-front.jpg');
  const photo2 = path.join(photoDir, '02-side.jpg');
  const photo3 = path.join(photoDir, '03-detail.jpg');
  writeSampleJpeg(photo1, 900, 900, 0.1);
  writeSampleJpeg(photo2, 1000, 750, 0.45);
  writeSampleJpeg(photo3, 800, 1000, 0.78);

  const store = new ListingStore(path.join(workDir, 'listings.json'));
  const draft: Draft = {
    title: 'Patagonia Better Sweater Quarter Zip Fleece',
    description: 'Clean pre-owned pullover in great shape. No holes or stains.',
    price: 48,
    condition: 'Good',
    category: 'Clothing',
    brand: 'Patagonia',
    size: 'M',
    color: 'Navy',
    shipping: 'Ground Advantage',
    weightOz: 14,
  };
  const now = new Date().toISOString();
  const sampleListing: Listing = {
    id: listingId,
    note: 'Patagonia M navy fleece',
    photos: [photo1, photo2, photo3],
    draft,
    status: 'review',
    platforms: {
      ebay: { status: 'pending', attempts: 0, updatedAt: now },
      mercari: { status: 'pending', attempts: 0, updatedAt: now },
      etsy: { status: 'pending', attempts: 0, updatedAt: now },
    },
    createdAt: now,
    updatedAt: now,
  };
  await store.insert(sampleListing);

  const queue = new JobQueue();
  const activity = new ActivityLog({ file: path.join(workDir, 'activity.json') });
  const app = new App(
    {
      publishMode: 'draft',
      saleCheckIntervalMinutes: 0,
      dryRun: true,
      dataDir: workDir,
    },
    {
      post: async (text, id) => {
        activity.record({ role: 'bot', text, ...(id ? { listingId: id } : {}) });
      },
      store,
      queue,
      drafts: {
        draft: async () => draft,
        revise: async () => ({ draft, summary: 'No changes' }),
      },
      browser: {
        publish: async () => ({ ok: true, url: 'https://example.com/item' }),
        delist: async () => ({ ok: true }),
      },
      log: () => {},
      onUserMessage: (event) => void activity.record({ role: 'user', ...event }),
    },
  );
  const server = new WebServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: workDir,
    gmailEnabled: false,
    app,
    store,
    queue,
    activity,
    heartbeatMs: 0,
  });

  let authServer: WebServer | null = null;
  let chromeProc: ReturnType<typeof spawn> | null = null;
  let cdp: CdpClient | null = null;
  const consoleErrors: string[] = [];
  const results: CheckResult[] = [];
  const savedScreenshots: string[] = [];

  try {
    await server.start();
    const baseUrl = `http://127.0.0.1:${server.port}`;

    chromeProc = spawn(
      chromeBin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        '--remote-debugging-port=0',
        `--user-data-dir=${chromeProfileDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );

    const wsBase = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for Chrome DevTools URL.')), 10_000);
      let stderr = '';
      chromeProc!.stderr?.on('data', (chunk) => {
        stderr += String(chunk);
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      });
      chromeProc!.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code}: ${stderr.slice(0, 300)}`));
      });
    });

    const portMatch = /:(\d+)\//.exec(wsBase);
    if (!portMatch) throw new Error(`Could not parse Chrome debugging port from ${wsBase}`);
    const targetsRes = await fetch(`http://127.0.0.1:${portMatch[1]}/json/list`);
    const targets = (await targetsRes.json()) as { type: string; webSocketDebuggerUrl?: string }[];
    const pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!pageTarget?.webSocketDebuggerUrl) throw new Error('No Chrome page target found.');

    cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('DOM.enable');
    await cdp.send('Runtime.enable');

    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params['exceptionDetails'] as { text?: string; exception?: { description?: string } } | undefined;
      consoleErrors.push(details?.exception?.description || details?.text || 'Uncaught exception');
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params['type'] === 'error') {
        const args = (params['args'] as { value?: unknown; description?: string }[] | undefined) ?? [];
        consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? '')).join(' '));
      }
    });

    const snap = async (filename: string) => {
      const file = path.join(outDir, filename);
      await cdp!.screenshot(file);
      savedScreenshots.push(file);
    };

    // --- Mobile viewport (iPhone 14-ish: 390x844 @2x) ---
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send('Page.navigate', { url: baseUrl });
    await waitFor(
      () => cdp!.eval<boolean>(`!document.getElementById('app-view')?.classList.contains('hidden') && document.body.innerText.includes('Patagonia')`),
      'home view',
    );
    await new Promise((r) => setTimeout(r, 250));
    await snap('01-mobile-home.png');
    results.push(...(await checkLayout(cdp, 'mobile-home')));

    // Scroll down on home view, open the listing detail page, and verify it starts at the top
    const scrolledHomeY = await cdp.eval<number>(`(() => {
      const region = document.getElementById('home-list-region');
      if (region) region.style.minHeight = '1800px';
      window.scrollTo(0, 600);
      return Math.round(window.scrollY);
    })()`);
    await cdp.eval(`document.querySelector('.listing-card-main')?.click();`);
    await waitFor(() => cdp!.eval<boolean>(`document.querySelectorAll('.photo-tile').length === 3`), 'detail photo grid');
    const detailScrollY = await cdp.eval<number>(`Math.round(window.scrollY)`);
    results.push({
      name: 'mobile-detail opens at top',
      ok: scrolledHomeY >= 400 && detailScrollY === 0,
      detail: `homeScrollY=${scrolledHomeY}, detailScrollY=${detailScrollY}`,
    });

    // Scroll to the photos card on detail view
    await cdp.eval(`document.getElementById('photos-card')?.scrollIntoView({ block: 'center' });`);
    await new Promise((r) => setTimeout(r, 300));
    await snap('02-mobile-detail-photos.png');
    results.push(...(await checkLayout(cdp, 'mobile-detail-photos')));

    // Open interactive cropper on photo 2 and pick 1:1
    await cdp.eval(`document.querySelectorAll('.photo-crop-btn')[1].click();`);
    await waitFor(
      () => cdp!.eval<boolean>(`!document.getElementById('crop-overlay')?.classList.contains('hidden') && !document.querySelector('.crop-frame')?.classList.contains('hidden')`),
      'photo cropper open',
    );
    await cdp.eval(`Array.from(document.querySelectorAll('.crop-aspect-btn')).find(b => b.textContent.trim() === '1:1')?.click();`);
    await new Promise((r) => setTimeout(r, 200));
    const cropBoxCheck = await cdp.eval<{ ok: boolean; detail: string }>(`(() => {
      const box = document.querySelector('.crop-box');
      if (!box) return { ok: false, detail: 'missing .crop-box' };
      const r = box.getBoundingClientRect();
      const inView = r.width >= 40 && r.height >= 40 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
      const ratio = r.width / r.height;
      const square = Math.abs(ratio - 1) < 0.05;
      return {
        ok: inView && square,
        detail: \`\${Math.round(r.width)}x\${Math.round(r.height)}px (ratio \${ratio.toFixed(2)})\`,
      };
    })()`);
    results.push({ name: 'mobile-cropper 1:1', ok: cropBoxCheck.ok, detail: cropBoxCheck.detail });
    await snap('03-mobile-cropper.png');
    await cdp.eval(`Array.from(document.querySelectorAll('.crop-aspect-btn')).find(b => b.textContent.trim() === 'Free')?.click();`);
    await new Promise((r) => setTimeout(r, 150));
    const freeBoxCheck = await cdp.eval<{ ok: boolean; detail: string }>(`(() => {
      const box = document.querySelector('.crop-box');
      const img = document.querySelector('.crop-image');
      if (!box || !img) return { ok: false, detail: 'missing .crop-box or .crop-image' };
      const br = box.getBoundingClientRect();
      const ir = img.getBoundingClientRect();
      const full =
        Math.abs(br.width - ir.width) <= 2 &&
        Math.abs(br.height - ir.height) <= 2 &&
        Math.abs(br.left - ir.left) <= 2 &&
        Math.abs(br.top - ir.top) <= 2;
      return {
        ok: full,
        detail: \`\${Math.round(br.width)}x\${Math.round(br.height)}px vs img \${Math.round(ir.width)}x\${Math.round(ir.height)}px\`,
      };
    })()`);
    results.push({ name: 'mobile-cropper Free resets full', ok: freeBoxCheck.ok, detail: freeBoxCheck.detail });
    await cdp.eval(`document.querySelector('.crop-actions .btn-secondary')?.click();`);
    await new Promise((r) => setTimeout(r, 150));

    // Open New Listing view and attach 2 photos via CDP
    await cdp.eval(`document.getElementById('btn-new')?.click();`);
    await waitFor(() => cdp!.eval<boolean>(`Boolean(document.querySelector('input[type="file"][multiple]'))`), 'new listing file input');
    const doc = await cdp.send('DOM.getDocument', { depth: -1 });
    const rootNodeId = (doc['root'] as { nodeId: number }).nodeId;
    const inputQuery = await cdp.send('DOM.querySelector', {
      nodeId: rootNodeId,
      selector: 'input[type="file"][multiple]',
    });
    const inputNodeId = inputQuery['nodeId'] as number;
    if (!inputNodeId) throw new Error('Could not find file input on New Listing view.');
    await cdp.send('DOM.setFileInputFiles', { nodeId: inputNodeId, files: [photo1, photo2] });
    await waitFor(() => cdp!.eval<boolean>(`document.querySelectorAll('.photo-tile').length === 2`), 'staged new-listing photos');
    await new Promise((r) => setTimeout(r, 250));
    await snap('04-mobile-new-listing.png');
    results.push(...(await checkLayout(cdp, 'mobile-new-listing')));

    // --- Desktop viewport (1280x800) ---
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.eval(`location.hash = '#/listing/${listingId}';`);
    await waitFor(() => cdp!.eval<boolean>(`document.querySelectorAll('.photo-tile').length === 3`), 'desktop detail photo grid');
    await cdp.eval(`document.getElementById('photos-card')?.scrollIntoView({ block: 'center' });`);
    await new Promise((r) => setTimeout(r, 300));
    await snap('05-desktop-detail-photos.png');
    results.push(...(await checkLayout(cdp, 'desktop-detail-photos')));

    // --- Password-protected login & delayed authenticated reload regression check ---
    authServer = new WebServer({
      host: '127.0.0.1',
      port: 0,
      password: 'verify-test-password',
      dataDir: workDir,
      gmailEnabled: false,
      app,
      store,
      queue,
      activity,
      heartbeatMs: 0,
    });
    await authServer.start();
    const authBaseUrl = `http://127.0.0.1:${authServer.port}`;

    await cdp.send('Page.navigate', { url: authBaseUrl });
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `(() => { const el = document.getElementById('login-view'); return Boolean(el && !el.classList.contains('hidden')); })()`,
        ),
      'auth login view',
    );
    const loginViewState = await cdp.eval<{ loginVisible: boolean; appHidden: boolean; offlineHidden: boolean }>(`(() => {
      const loginEl = document.getElementById('login-view');
      const appEl = document.getElementById('app-view');
      const offlineEl = document.getElementById('offline-view');
      return {
        loginVisible: Boolean(loginEl && !loginEl.classList.contains('hidden')),
        appHidden: Boolean(appEl && appEl.classList.contains('hidden')),
        offlineHidden: Boolean(offlineEl && offlineEl.classList.contains('hidden')),
      };
    })()`);
    results.push({
      name: 'auth-unauthenticated-login',
      ok: loginViewState.loginVisible && loginViewState.appHidden && loginViewState.offlineHidden,
      detail: `login=${loginViewState.loginVisible}, appHidden=${loginViewState.appHidden}, offlineHidden=${loginViewState.offlineHidden}`,
    });

    await cdp.eval(`(() => {
      const input = document.getElementById('login-password');
      input.value = 'verify-test-password';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('login-submit').click();
    })()`);
    await waitFor(
      () =>
        cdp!.eval<boolean>(
          `(() => {
            const appEl = document.getElementById('app-view');
            const loginEl = document.getElementById('login-view');
            return Boolean(appEl && !appEl.classList.contains('hidden') && loginEl && loginEl.classList.contains('hidden') && document.body.innerText.includes('Patagonia'));
          })()`,
        ),
      'auth login submit',
    );
    results.push({
      name: 'auth-login-submit',
      ok: true,
      detail: 'authenticated into app view with login hidden',
    });

    const probe = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const state = {
          stateFetchDelayed: false,
          observerSamples: 0,
          loginEverVisible: false,
          offlineEverVisible: false,
          multiScreenOverlap: false,
        };
        window.__bootFlashCheck = state;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
          if (rawUrl.includes('/api/state')) {
            state.stateFetchDelayed = true;
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
          return origFetch(...args);
        };
        const sample = () => {
          const loginEl = document.getElementById('login-view');
          const offlineEl = document.getElementById('offline-view');
          const appEl = document.getElementById('app-view');
          if (loginEl || appEl) state.observerSamples += 1;
          const loginVisible = Boolean(loginEl && loginEl.classList.contains('login-view') && !loginEl.classList.contains('hidden'));
          const offlineVisible = Boolean(offlineEl && offlineEl.classList.contains('login-view') && !offlineEl.classList.contains('hidden'));
          const appVisible = Boolean(appEl && appEl.classList.contains('app-shell') && !appEl.classList.contains('hidden'));
          if (loginVisible) state.loginEverVisible = true;
          if (offlineVisible) state.offlineEverVisible = true;
          if (Number(loginVisible) + Number(offlineVisible) + Number(appVisible) > 1) {
            state.multiScreenOverlap = true;
          }
        };
        const observer = new MutationObserver(sample);
        observer.observe(document, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class'],
        });
        sample();
      })()`,
    });
    const probeId = typeof probe['identifier'] === 'string' ? probe['identifier'] : null;
    try {
      await cdp.send('Page.reload');
      await waitFor(
        () =>
          cdp!.eval<boolean>(
            `Boolean(window.__bootFlashCheck?.stateFetchDelayed) && !document.getElementById('app-view')?.classList.contains('hidden') && document.body.innerText.includes('Patagonia')`,
          ),
        'authenticated reload with delayed /api/state',
      );
      const flashReport = await cdp.eval<{
        stateFetchDelayed: boolean;
        observerSamples: number;
        loginEverVisible: boolean;
        offlineEverVisible: boolean;
        multiScreenOverlap: boolean;
      }>(`window.__bootFlashCheck`);
      results.push({
        name: 'auth-reload no login flash',
        ok:
          flashReport.stateFetchDelayed &&
          flashReport.observerSamples > 0 &&
          !flashReport.loginEverVisible &&
          !flashReport.offlineEverVisible &&
          !flashReport.multiScreenOverlap,
        detail: `delayed=${flashReport.stateFetchDelayed}, samples=${flashReport.observerSamples}, loginFlash=${flashReport.loginEverVisible}, offlineFlash=${flashReport.offlineEverVisible}, overlap=${flashReport.multiScreenOverlap}`,
      });
    } finally {
      if (probeId) {
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: probeId }).catch(() => {});
      }
    }

    results.push({
      name: 'console/page errors',
      ok: consoleErrors.length === 0,
      detail: consoleErrors.length === 0 ? '0 errors' : consoleErrors.join(' | '),
    });
  } finally {
    cdp?.close();
    if (chromeProc && chromeProc.exitCode === null && !chromeProc.killed) {
      const exited = new Promise<void>((resolve) => {
        chromeProc!.once('exit', () => resolve());
        setTimeout(resolve, 2000);
      });
      chromeProc.kill('SIGTERM');
      await exited;
    }
    app.stop();
    await authServer?.stop().catch(() => {});
    await server.stop().catch(() => {});
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  }

  console.log('\nVisual UI Verification Report:');
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed += 1;
    console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: ${r.detail}`);
  }
  console.log(`\nScreenshots saved to ${outDir}:`);
  for (const f of savedScreenshots) console.log(`  ${f}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
