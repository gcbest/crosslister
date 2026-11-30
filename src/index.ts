import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { App } from './app.ts';
import { OpencodeBrowser } from './browser.ts';
import { ConfigError, loadConfig, loadEnvFile, PROJECT_ROOT } from './config.ts';
import { OpencodeDraftWriter } from './draft.ts';
import { OpencodeCli } from './opencode.ts';
import { formatReport, hasFailure, localChecks, runPreflight } from './preflight.ts';
import { JobQueue } from './queue.ts';
import { SlackApi } from './slack-api.ts';
import { SlackSocket } from './slack-socket.ts';
import { ListingStore } from './store.ts';

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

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
      drafts: new OpencodeDraftWriter(runner, { model: config.draftModel, timeoutMs: config.draftTimeoutMs }),
      browser: new OpencodeBrowser(runner, { model: config.browserModel, timeoutMs: config.browserTimeoutMs }),
    },
  );
  const socket = new SlackSocket({
    appToken: config.slackAppToken,
    onEvent: (payload) => app.handleEvent(payload),
    onReconnect: () => app.catchUp(),
    log,
  });

  let stopping = false;
  const shutDown = async (signal: string) => {
    if (stopping) process.exit(1); // second Ctrl-C: leave now
    stopping = true;
    log(`${signal}: shutting down`);
    socket.stop();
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

  await app.recover();
  await socket.start();
  app.start();
  const checks = config.saleCheckIntervalMinutes > 0 ? `every ${config.saleCheckIntervalMinutes} min` : 'off';
  log(`Listening in ${config.slackChannelId}. Publish mode: ${config.publishMode}. Sale checks: ${checks}.${config.autoDelistDryRun ? ' Automatic delisting is a dry run.' : ''}`);
  await app.catchUp();
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) console.error(error.message);
  else console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exit(1);
});
