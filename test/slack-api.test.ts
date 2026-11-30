import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SlackApi } from '../src/slack-api.ts';

interface Seen { url: string; auth: string | null; body: string; redirect?: string }

function api(handler: (seen: Seen, count: number) => Response) {
  const seen: Seen[] = [];
  const sleeps: number[] = [];
  const client = new SlackApi('xoxb-token', {
    fetch: async (url, init) => {
      const entry = { url, auth: new Headers(init?.headers).get('authorization'), body: String(init?.body ?? ''), redirect: init?.redirect };
      seen.push(entry);
      return handler(entry, seen.length);
    },
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { client, seen, sleeps };
}
const image = (body = 'img', type = 'image/png') => new Response(body, { headers: { 'content-type': type } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });

test('auth.test returns our own user id', async () => {
  const { client, seen } = api(() => Response.json({ ok: true, user_id: 'U1', bot_id: 'B1' }));
  assert.deepEqual(await client.authTest(), { userId: 'U1', botId: 'B1' });
  assert.equal(seen[0]!.url, 'https://slack.com/api/auth.test');
  assert.equal(seen[0]!.auth, 'Bearer xoxb-token');
});

test('postMessage sends channel, text and thread', async () => {
  const { client, seen } = api(() => Response.json({ ok: true }));
  await client.postMessage('C1', 'hello', '1.2');
  await client.postMessage('C1', 'top');
  const body = JSON.parse(seen[0]!.body);
  assert.equal(body.channel, 'C1');
  assert.equal(body.text, 'hello');
  assert.equal(body.thread_ts, '1.2');
  assert.equal('thread_ts' in JSON.parse(seen[1]!.body), false);
});

test('ok:false and HTTP errors throw with Slack error code', async () => {
  await assert.rejects(api(() => Response.json({ ok: false, error: 'not_in_channel' })).client.postMessage('C', 'x'), /not_in_channel/);
  await assert.rejects(api(() => new Response('', { status: 500 })).client.postMessage('C', 'x'), /http_500/);
});

test('429 waits for Retry-After, then gives up eventually', async () => {
  const limited = () => new Response('', { status: 429, headers: { 'retry-after': '7' } });
  const once = api((_, count) => (count === 1 ? limited() : Response.json({ ok: true })));
  await once.client.postMessage('C', 'x');
  assert.deepEqual(once.sleeps, [7000]);
  const always = api(limited);
  await assert.rejects(always.client.postMessage('C', 'x'), /ratelimited/);
  assert.equal(always.seen.length, 4);
});

test('download sends the token to Slack and follows Slack redirects with it', async () => {
  const { client, seen } = api((_, count) => (count === 1 ? redirect('/moved') : image()));
  const result = await client.downloadImage('https://files.slack.com/a.png');
  assert.equal(result.data.toString(), 'img');
  assert.deepEqual(seen.map((s) => [s.url, s.auth, s.redirect]), [
    ['https://files.slack.com/a.png', 'Bearer xoxb-token', 'manual'],
    ['https://files.slack.com/moved', 'Bearer xoxb-token', 'manual'],
  ]);
});

test('the token never leaves Slack, including lookalike hosts', async () => {
  for (const host of ['cdn.example.com', 'evilslack.com', 'slack.com.evil.test']) {
    const { client, seen } = api((_, count) => (count === 1 ? redirect(`https://${host}/a`) : image()));
    await client.downloadImage('https://files.slack.com/a.png');
    assert.equal(seen[1]!.auth, null, host);
  }
  const start = api(() => image());
  await assert.rejects(start.client.downloadImage('https://example.com/a.png'), /non-Slack host/);
  assert.equal(start.seen.length, 0);
});

test('refuses plain http, redirect loops, HTML logins, SVG, HTTP errors and empty files', async () => {
  const get = (handler: (s: Seen, n: number) => Response) => api(handler).client.downloadImage('https://files.slack.com/a');
  await assert.rejects(get(() => redirect('http://files.slack.com/a')), /non-HTTPS/);
  await assert.rejects(get(() => redirect('https://files.slack.com/a')), /Too many redirects/);
  await assert.rejects(get(() => image('<html>', 'text/html; charset=utf-8')), /text\/html.*files:read/);
  await assert.rejects(get(() => image('<svg/>', 'image/svg+xml')), /Expected a photo/);
  await assert.rejects(get(() => new Response('img', { status: 403, headers: { 'content-type': 'image/png' } })), /HTTP 403/);
  await assert.rejects(get(() => image('')), /empty/);
});

const form = (seen: Seen) => Object.fromEntries(new URLSearchParams(seen.body));
const at = (...seconds: number[]) => seconds.map((second) => ({ ts: `${second}.000100` }));
const seconds = (messages: Record<string, unknown>[]) => messages.map((message) => Number(String(message['ts']).split('.')[0]));

test('history is form-encoded, follows cursors, and comes back oldest first', async () => {
  const { client, seen } = api((_, count) =>
    count === 1
      ? Response.json({ ok: true, messages: at(9, 8), response_metadata: { next_cursor: 'next=' } })
      : Response.json({ ok: true, messages: [...at(7, 5), { text: 'no ts' }], response_metadata: { next_cursor: '' } }),
  );
  assert.deepEqual(seconds(await client.conversationsHistory('C1', '5.000100')), [7, 8, 9], 'strictly newer');
  assert.equal(seen[0]!.url, 'https://slack.com/api/conversations.history');
  assert.deepEqual(form(seen[0]!), { channel: 'C1', limit: '200', oldest: '5.000100' });
  assert.deepEqual(form(seen[1]!), { channel: 'C1', limit: '200', oldest: '5.000100', cursor: 'next=' });
});

test('history with a limit returns the newest and stops there', async () => {
  const { client, seen } = api(() => Response.json({ ok: true, messages: at(9), response_metadata: { next_cursor: 'more' } }));
  assert.deepEqual(seconds(await client.conversationsHistory('C1', undefined, 1)), [9]);
  assert.equal(seen.length, 1);
  assert.deepEqual(form(seen[0]!), { channel: 'C1', limit: '1' });
});

test('replies leave out the parent and anything not newer', async () => {
  const { client, seen } = api(() => Response.json({ ok: true, messages: at(1, 5, 6, 7) }));
  assert.deepEqual(seconds(await client.conversationsReplies('C1', '1.000100', '5.000100')), [6, 7]);
  assert.equal(seen[0]!.url, 'https://slack.com/api/conversations.replies');
  assert.deepEqual(form(seen[0]!), { channel: 'C1', ts: '1.000100', limit: '200', oldest: '5.000100' });
  assert.deepEqual(seconds(await client.conversationsReplies('C1', '1.000100')), [5, 6, 7]);
  assert.deepEqual(seconds(await client.conversationsReplies('C1', '1.000100', undefined, 1)), [5]);
});
