import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { App } from './app.ts';
import { BrowseClient } from './browse-client.ts';
import { OpencodeBrowser } from './browser.ts';
import { ConfigError, loadConfig, loadEnvFile, PROJECT_ROOT } from './config.ts';
import { checkSellerSessionViaBrowse, createDecisionPublishers } from './decision-publisher.ts';
import { OpencodeDraftWriter } from './draft.ts';
import { EbayApiClient } from './ebay-api.ts';
import { findBrowseBin, findEbaySoldCompViaBrowse } from './ebay-comp.ts';
import { checkEbaySalesViaBrowse, listEbayActiveListingsViaBrowse } from './ebay-sales.ts';
import { checkEtsySalesViaBrowse, listEtsyActiveListingsViaBrowse } from './etsy-sales.ts';
import { checkMercariSalesViaBrowse, listMercariActiveListingsViaBrowse } from './mercari-sales.ts';
import { GeminiDecisionsClient } from './gemini-decisions.ts';
import { GeminiDraftWriter } from './gemini-draft.ts';
import { GmailImapWatcher, ImapError } from './gmail-imap.ts';
import { createAlertNotifier } from './notifications.ts';
import { OpencodeCli } from './opencode.ts';
import { formatReport, hasFailure, localChecks, runPreflight } from './preflight.ts';
import { JobQueue } from './queue.ts';
import { fetchRemoteImage } from './remote-images.ts';
import { ListingStore } from './store.ts';
import { SelectorHealer, SelectorStore } from './selector-healer.ts';
import type { Logger, Poster } from './types.ts';
import { ActivityLog } from './web/activity.ts';
import { WebPushManager } from './web/push.ts';
import { WebServer } from './web/server.ts';

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

/** What `startRuntime` needs, so the start-up order can be tested without Gmail, Web or Chrome. */
export interface Runtime {
  app: Pick<App, 'recover' | 'start' | 'gmailReady'>;
  web: { start(): Promise<void> };
  gmail: { start(): Promise<void> } | null;
  log: Logger;
}

/**
 * Brings the app up. The Web UI and sale checks come first and are never held up by Gmail: Gmail
 * starts in the background, so a network outage at boot or a slow mailbox sync cannot delay the
 * Web UI or sale checks. A fatal Gmail error (bad password, missing label) reaches the app through
 * the watcher's `onFatalError`; it never crashes the process, which under launchd would take the
 * Web UI down with it.
 */
export async function startRuntime({ app, web, gmail, log }: Runtime): Promise<void> {
  await app.recover();
  await web.start();
  app.start();
  if (!gmail) return;
  gmail.start().then(
    () => {
      log('Gmail watch is running.');
      return app.gmailReady();
    },
    (error: unknown) => {
      // Fatal errors are reported by onFatalError; anything else here is the watcher being stopped.
      if (!(error instanceof ImapError && error.fatal)) log(`Gmail watch did not start: ${error instanceof Error ? error.message : String(error)}`);
    },
  ).catch((error: unknown) => log(`Gmail start-up handling failed: ${error instanceof Error ? error.message : String(error)}`));
}

/** True if `pid` appears to be another copy of this app (ignores recycled PIDs after a reboot). */
function isSameAppProcess(pid: number): boolean {
  try {
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 }).trim();
    if (!command) return false;
    return command.includes('src/index.ts') || command.includes(PROJECT_ROOT);
  } catch {
    return true;
  }
}

/** Two copies would fight over the store and Chrome. */
function takeLock(file: string): () => void {
  let pid = NaN;
  try {
    pid = Number(readFileSync(file, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 0);
      if (isSameAppProcess(pid)) {
        throw new ConfigError(`Already running as process ${pid}. (If not, delete ${file}.)`);
      }
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'EPERM' && Number.isInteger(pid) && pid > 0 && isSameAppProcess(pid)) {
      throw new ConfigError(`Already running. (If not, delete ${file}.)`);
    }
  }
  writeFileSync(file, String(process.pid));
  return () => rmSync(file, { force: true });
}

async function main(): Promise<void> {
  loadEnvFile(path.join(PROJECT_ROOT, '.env'));
  if (process.argv.slice(2).some((argument) => argument === '--check' || argument === '--doctor')) {
    const results = await runPreflight();
    console.log(formatReport(results));
    process.exitCode = hasFailure(results) ? 1 : 0;
    return;
  }
  const config = loadConfig();
  mkdirSync(config.dataDir, { recursive: true });
  const releaseLock = takeLock(path.join(config.dataDir, 'app.lock'));
  process.on('exit', releaseLock);

  const store = new ListingStore(path.join(config.dataDir, 'listings.json'));
  await store.load();
  const queue = new JobQueue();
  const runner = new OpencodeCli(config.opencodeBin, PROJECT_ROOT, log);
  const activity = new ActivityLog({ file: path.join(config.dataDir, 'activity.json'), log });
  await activity.load();

  const directPublishers =
    config.geminiDecisions.enabled && config.geminiDecisions.apiKey
      ? createDecisionPublishers({
          decisions: new GeminiDecisionsClient({
            apiKey: config.geminiDecisions.apiKey,
            model: config.geminiDecisions.model,
            log,
          }),
          minConfidence: config.geminiDecisions.minConfidence,
          log,
        })
      : undefined;
  const browseBin = findBrowseBin();
  const browseClient = browseBin ? new BrowseClient({ bin: browseBin, log }) : undefined;
  const ebayApi = config.ebayApi
    ? new EbayApiClient({ ...config.ebayApi, timeoutMs: config.compTimeoutMs, log })
    : undefined;
  const webPush = await WebPushManager.load(path.join(config.dataDir, 'web-push.json'), {
    subject: config.gmail?.user ? `mailto:${config.gmail.user}` : 'mailto:crosslister@localhost',
    log,
  });
  const notify = createAlertNotifier(config.alerts, log, {
    sendWebPush: (alert) => webPush.sendAlert(alert),
  });
  const post: Poster = async (text, listingId) => {
    activity.record({ role: 'bot', text, ...(listingId ? { listingId } : {}) });
  };
  const selectorStore = config.selfHealSelectors
    ? new SelectorStore(path.join(config.dataDir, 'selectors'), log)
    : undefined;
  const selectorHealer = selectorStore
    ? new SelectorHealer({
        store: selectorStore,
        runner,
        models: config.draftModels,
        timeoutMs: config.compTimeoutMs,
        post,
        log,
      })
    : undefined;

  const opencodeDrafts = new OpencodeDraftWriter(runner, {
    models: config.draftModels,
    timeoutMs: config.draftTimeoutMs,
    platforms: config.platforms,
    log,
  });
  const drafts =
    config.geminiDraft.enabled && config.geminiDraft.apiKey
      ? new GeminiDraftWriter({
          apiKey: config.geminiDraft.apiKey,
          models: config.geminiDraft.models,
          timeoutMs: config.draftTimeoutMs,
          platforms: config.platforms,
          fallback: opencodeDrafts,
          log,
        })
      : opencodeDrafts;

  const app = new App(
    {
      platforms: config.platforms,
      publishMode: config.publishMode,
      saleCheckIntervalMinutes: config.saleCheckIntervalMinutes,
      saleCheckTimes: config.saleCheckTimes,
      statusSyncIntervalMinutes: config.statusSyncIntervalMinutes,
      dryRun: config.autoDelistDryRun,
      watchUntrackedSales: config.watchUntrackedSales,
      dataDir: config.dataDir,
      photoMaxDimension: config.photoMaxDimension,
      photoJpegQuality: config.photoJpegQuality,
      pruneClosedPhotosDays: config.pruneClosedPhotosDays,
      pruneLiveVideosDays: config.pruneLiveVideosDays,
    },
    {
      post,
      store,
      queue,
      log,
      drafts,
      browser: new OpencodeBrowser(runner, {
        models: config.browserModels,
        timeoutMs: config.browserTimeoutMs,
        compTimeoutMs: config.compTimeoutMs,
        minSiteGapMs: 2500,
        compFinder: (item, note) => findEbaySoldCompViaBrowse(item, note, { timeoutMs: config.compTimeoutMs, log }),
        ...(ebayApi ? { apiSalesCheckers: { ebay: () => ebayApi.checkSales() } } : {}),
        salesCheckers: {
          ebay: () => checkEbaySalesViaBrowse({ timeoutMs: config.compTimeoutMs, selectorStore, log }),
          mercari: () => checkMercariSalesViaBrowse({ timeoutMs: config.compTimeoutMs, selectorStore, log }),
          etsy: () => checkEtsySalesViaBrowse({ timeoutMs: config.compTimeoutMs, selectorStore, log }),
        },
        ...(ebayApi ? { apiActiveListingCheckers: { ebay: () => ebayApi.listActiveListings() } } : {}),
        activeListingCheckers: {
          ebay: () => listEbayActiveListingsViaBrowse({ timeoutMs: config.compTimeoutMs, selectorStore, log }),
          mercari: () => listMercariActiveListingsViaBrowse({ timeoutMs: config.compTimeoutMs, selectorStore, log }),
          etsy: () => listEtsyActiveListingsViaBrowse({ timeoutMs: config.compTimeoutMs, selectorStore, log }),
        },
        sessionCheckers: {
          ebay: () => checkSellerSessionViaBrowse('ebay', { log }),
          mercari: () => checkSellerSessionViaBrowse('mercari', { log }),
          etsy: () => checkSellerSessionViaBrowse('etsy', { log }),
        },
        ...(ebayApi ? { directDelisters: { ebay: (listing) => ebayApi.delist(listing) } } : {}),
        directPublishers,
        selectorHealer,
        browse: browseClient,
        log,
      }),
      images: (url) => fetchRemoteImage(url),
      onUserMessage: (event) => void activity.record({ role: 'user', ...event }),
      notify,
    },
  );
  const web = new WebServer({
    host: config.web.host,
    port: config.web.port,
    password: config.web.password,
    tls: config.web.tls,
    dataDir: config.dataDir,
    gmailEnabled: Boolean(config.gmail),
    webPush,
    app,
    store,
    queue,
    activity,
    log,
  });
  const gmail = config.gmail
    ? new GmailImapWatcher({
        ...config.gmail,
        getCursor: () => store.gmailCursor,
        setCursor: (cursor) => store.setGmailCursor(cursor),
        onSaleEmail: (email) => app.handleSaleEmail(email),
        onFatalError: (error) =>
          void app
            .gmailFailed(error.message)
            .catch((err: unknown) => log(`Gmail fatal-error handling failed: ${err instanceof Error ? err.message : String(err)}`)),
        log,
      })
    : null;

  let stopping = false;
  const shutDown = async (signal: string) => {
    if (stopping) process.exit(1); // second Ctrl-C: leave now
    stopping = true;
    log(`${signal}: shutting down`);
    const stopWeb = web.stop();
    gmail?.stop();
    app.stop();
    queue.stop();
    runner.stop();
    await Promise.race([Promise.allSettled([app.idle(), stopWeb]), new Promise((resolve) => setTimeout(resolve, 15_000))]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutDown('SIGINT'));
  process.on('SIGTERM', () => void shutDown('SIGTERM'));
  process.on('SIGHUP', () => {
    web.reloadTls();
  });
  process.on('SIGUSR2', () => {
    web.reloadUi();
  });
  const uiReloadPidFile = path.join(config.dataDir, '.ui-reload.pid');
  writeFileSync(uiReloadPidFile, String(process.pid));
  process.on('exit', () => rmSync(uiReloadPidFile, { force: true }));

  // Listing can wait for a fix, so problems here are reported without holding up the Web UI.
  void localChecks().then((results) => {
    for (const { status, name, detail } of results) if (status !== 'pass') log(`${status.toUpperCase()} ${name}: ${detail}`);
  });

  const checks =
    config.saleCheckTimes.length > 0
      ? `daily at ${config.saleCheckTimes.join(', ')}`
      : config.saleCheckIntervalMinutes > 0
        ? `every ${config.saleCheckIntervalMinutes} min`
        : 'off';
  const statusSync =
    config.statusSyncIntervalMinutes > 0
      ? config.saleCheckTimes.length > 0
        ? `with sale checks`
        : `every ${config.statusSyncIntervalMinutes} min`
      : 'off';
  const gmailNote = config.gmail ? ` Gmail watch: ${config.gmail.mailbox} (IMAP IDLE, starting in the background).` : '';
  await startRuntime({ app, web, gmail, log });
  const urls = web.urls;
  const primary = urls.tls ?? urls.local;
  const lan = urls.lan.length > 0 ? ` | LAN: ${urls.lan.join(', ')}` : '';
  const authNote = web.authEnabled ? 'password protected' : 'no WEB_PASSWORD set';
  log(`Web UI ready: ${primary}${lan} (${authNote}).`);
  const decisionsNote = config.geminiDecisions.enabled
    ? ` Direct publish: ${config.geminiDecisions.model} (key: ${config.geminiDecisions.apiKeySource}).`
    : '';
  const directDraftNote = config.geminiDraft.enabled
    ? ` Direct draft: ${config.geminiDraft.models.join(', ')} (key: ${config.geminiDraft.apiKeySource}).`
    : '';
  const untrackedNote = config.watchUntrackedSales
    ? config.autoDelistDryRun
      ? ' Untracked sales: dry run.'
      : ' Untracked sales: auto-delist.'
    : '';
  const photoNote =
    config.photoMaxDimension > 0
      ? ` Photos: max ${config.photoMaxDimension}px q=${config.photoJpegQuality}.`
      : ' Photos: resize off.';
  const pruneNote = config.pruneClosedPhotosDays > 0 ? ` Prune closed photos: after ${config.pruneClosedPhotosDays}d.` : ' Prune closed photos: off.';
  const videoPruneNote = config.pruneLiveVideosDays > 0 ? ` Prune live videos: after ${config.pruneLiveVideosDays}d.` : ' Prune live videos: off.';
  const alertChannels: string[] = [];
  if (config.alerts.email) alertChannels.push(`email (${config.alerts.email.to})`);
  if (config.alerts.webhook) alertChannels.push('webhook');
  const alertsNote = alertChannels.length > 0 ? ` Alerts: ${alertChannels.join(', ')}.` : ' Alerts: Web UI only.';
  const ebayApiNote = config.ebayApi ? ` eBay API: ${config.ebayApi.environment}.` : '';
  log(
    `Platforms: ${config.platforms.join(', ')}. Publish mode: ${config.publishMode}. Sale checks: ${checks}. Status sync: ${statusSync}.${photoNote}${pruneNote}${videoPruneNote}${directDraftNote}${decisionsNote}${ebayApiNote}${gmailNote}${alertsNote}${config.autoDelistDryRun ? ' Automatic delisting is a dry run.' : ''}${untrackedNote}`,
  );
}

// Only when run directly, so tests can import `startRuntime`.
if (import.meta.main) {
  main().catch((error: unknown) => {
    if (error instanceof ConfigError) console.error(error.message);
    else console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exit(1);
  });
}
