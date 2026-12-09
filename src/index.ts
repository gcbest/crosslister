import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { App } from './app.ts';
import { OpencodeBrowser } from './browser.ts';
import { ConfigError, loadConfig, loadEnvFile, PROJECT_ROOT } from './config.ts';
import { OpencodeDraftWriter } from './draft.ts';
import { GmailImapWatcher, ImapError } from './gmail-imap.ts';
import { OpencodeCli } from './opencode.ts';
import { formatReport, hasFailure, localChecks, runPreflight } from './preflight.ts';
import { JobQueue } from './queue.ts';
import { fetchRemoteImage } from './remote-images.ts';
import { SlackApi } from './slack-api.ts';
import { SlackSocket } from './slack-socket.ts';
import { ListingStore } from './store.ts';
import type { Logger } from './types.ts';

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

/** What `startRuntime` needs, so the start-up order can be tested without Slack, Gmail or Chrome. */
export interface Runtime {
  app: Pick<App, 'recover' | 'start' | 'catchUp' | 'gmailReady'>;
  socket: { start(): Promise<void> };
  gmail: { start(): Promise<void> } | null;
  log: Logger;
}

/**
 * Brings the app up. Slack comes first and catch-up is never held up by Gmail: Gmail starts in the
 * background, so a network outage at boot or a slow mailbox sync cannot delay Slack or sale checks.
 * A fatal Gmail error (bad password, missing label) reaches the app through the watcher's
 * `onFatalError`; it never crashes the process, which under launchd would take Slack down with it.
 */
export async function startRuntime({ app, socket, gmail, log }: Runtime): Promise<void> {
  await app.recover();
  await socket.start();
  app.start();
  await app.catchUp();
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

/** Two copies would both answer Slack and fight over Chrome. */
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
  const slack = new SlackApi(config.slackBotToken);
  const runner = new OpencodeCli(config.opencodeBin, PROJECT_ROOT, log);
  const { userId } = await slack.authTest();

  const app = new App(
    {
      channelId: config.slackChannelId,
      botUserId: userId,
      allowedUserIds: config.allowedUserIds,
      platforms: config.platforms,
      publishMode: config.publishMode,
      saleCheckIntervalMinutes: config.saleCheckIntervalMinutes,
      dryRun: config.autoDelistDryRun,
      dataDir: config.dataDir,
    },
    {
      slack,
      store,
      queue,
      log,
      drafts: new OpencodeDraftWriter(runner, { model: config.draftModel, timeoutMs: config.draftTimeoutMs, platforms: config.platforms }),
      browser: new OpencodeBrowser(runner, { model: config.browserModel, timeoutMs: config.browserTimeoutMs }),
      // Photos of listings posted as links: marketplace image hosts only, and never with the Slack token.
      images: (url) => fetchRemoteImage(url),
    },
  );
  const socket = new SlackSocket({
    appToken: config.slackAppToken,
    onEvent: (payload) => app.handleEvent(payload),
    onReconnect: () => app.catchUp(),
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
    socket.stop();
    gmail?.stop();
    app.stop();
    queue.stop();
    runner.stop();
    await Promise.race([app.idle(), new Promise((resolve) => setTimeout(resolve, 15_000))]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutDown('SIGINT'));
  process.on('SIGTERM', () => void shutDown('SIGTERM'));

  // Listing can wait for a fix, so problems here are reported without holding up Slack.
  void localChecks().then((results) => {
    for (const { status, name, detail } of results) if (status !== 'pass') log(`${status.toUpperCase()} ${name}: ${detail}`);
  });

  const checks = config.saleCheckIntervalMinutes > 0 ? `every ${config.saleCheckIntervalMinutes} min` : 'off';
  const gmailNote = config.gmail ? ` Gmail watch: ${config.gmail.mailbox} (IMAP IDLE, starting in the background).` : '';
  await startRuntime({ app, socket, gmail, log });
  log(
    `Listening in ${config.slackChannelId}. Platforms: ${config.platforms.join(', ')}. Publish mode: ${config.publishMode}. Sale checks: ${checks}.${gmailNote}${config.autoDelistDryRun ? ' Automatic delisting is a dry run.' : ''}`,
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
