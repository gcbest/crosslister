import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ImapError } from '../src/gmail-imap.ts';
import { startRuntime } from '../src/index.ts';
import type { Runtime } from '../src/index.ts';
import { harness } from './helpers.ts';

function parts(gmailStart: (() => Promise<void>) | null) {
  const order: string[] = [];
  const logs: string[] = [];
  const runtime: Runtime = {
    app: {
      recover: async () => void order.push('recover'),
      start: () => void order.push('app.start'),
      catchUp: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push('catchUp');
      },
      gmailReady: async () => void order.push('gmailReady'),
    },
    socket: { start: async () => void order.push('socket.start') },
    gmail: gmailStart
      ? {
          start: () => {
            order.push('gmail.start');
            return gmailStart();
          },
        }
      : null,
    log: (message) => void logs.push(message),
  };
  return { runtime, order, logs };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('Slack, sale checks and catch-up come first; Gmail starts last, in the background', async () => {
  const { runtime, order } = parts(() => new Promise(() => {})); // a sync that never finishes
  await startRuntime(runtime);
  assert.deepEqual(order, ['recover', 'socket.start', 'app.start', 'catchUp', 'gmail.start']);
});

test('without Gmail configured, nothing is started for it', async () => {
  const { runtime, order } = parts(null);
  await startRuntime(runtime);
  assert.deepEqual(order, ['recover', 'socket.start', 'app.start', 'catchUp']);
});

test('Web-only and Slack+Web runtimes start in the expected order', async () => {
  const webOnly = parts(null);
  await startRuntime({
    ...webOnly.runtime,
    socket: null,
    web: { start: async () => void webOnly.order.push('web.start') },
  });
  assert.deepEqual(webOnly.order, ['recover', 'web.start', 'app.start']);

  const both = parts(() => new Promise(() => {}));
  await startRuntime({
    ...both.runtime,
    web: { start: async () => void both.order.push('web.start') },
  });
  assert.deepEqual(both.order, ['recover', 'socket.start', 'web.start', 'app.start', 'catchUp', 'gmail.start']);
});

test('a Gmail watcher that starts clears the old warning', async () => {
  const { runtime, order, logs } = parts(async () => {});
  await startRuntime(runtime);
  await settle();
  assert.equal(order.at(-1), 'gmailReady');
  assert.ok(logs.some((line) => /Gmail watch is running/.test(line)));
});

test('a failing Gmail start never throws out of start-up or crashes the process', async () => {
  // Fatal: reported through onFatalError instead, so not logged twice here.
  const fatal = parts(() => Promise.reject(new ImapError('Gmail IMAP login failed', true)));
  await startRuntime(fatal.runtime);
  await settle();
  assert.deepEqual(fatal.logs, []);
  assert.ok(!fatal.order.includes('gmailReady'));

  const stopped = parts(() => Promise.reject(new Error('Gmail watcher stopped')));
  await startRuntime(stopped.runtime);
  await settle();
  assert.deepEqual(stopped.logs, ['Gmail watch did not start: Gmail watcher stopped']);
});

test('a fatal Gmail error warns in Slack once, until Gmail works again', async (t) => {
  const h = await harness(t, { saleCheckIntervalMinutes: 60 });
  await h.app.gmailFailed('Gmail IMAP login failed ([AUTHENTICATIONFAILED] Invalid credentials)');
  await h.app.gmailFailed('Gmail IMAP login failed ([AUTHENTICATIONFAILED] Invalid credentials)');
  assert.equal(h.slack.posts.length, 1);
  assert.match(h.slack.posts[0]!.text, /Gmail sale-email watch stopped[\s\S]*GMAIL_APP_PASSWORD[\s\S]*every 60 min/);
  assert.equal(h.slack.posts[0]!.threadTs, undefined);

  await h.app.gmailReady();
  await h.app.gmailFailed('Gmail mailbox "sold" could not be opened');
  assert.equal(h.slack.posts.length, 2);

  // A failed post is tried again next time.
  const off = await harness(t, { saleCheckIntervalMinutes: 0 });
  off.slack.failPosts = true;
  await off.app.gmailFailed('bad password');
  off.slack.failPosts = false;
  await off.app.gmailFailed('bad password');
  assert.equal(off.slack.posts.length, 1);
  assert.match(off.slack.posts[0]!.text, /Sale checks are off[\s\S]*check sales/);
});
