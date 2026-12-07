import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { SlackSocket } from '../src/slack-socket.ts';
import type { EventsApiPayload, SlackSocketOptions, SocketLike } from '../src/slack-socket.ts';
import { harness, photo, USER } from './helpers.ts';

class FakeSocket implements SocketLike {
  readyState = 1;
  sent: string[] = [];
  closed = false;
  readonly url: string;
  readonly #listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
  constructor(url: string) {
    this.url = url;
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }
  emit(type: string, data?: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener({ data });
  }
  message(value: unknown): void {
    this.emit('message', typeof value === 'string' ? value : JSON.stringify(value));
  }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), 'condition not reached');
}

function setUp(t: TestContext, options: Partial<SlackSocketOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const events: EventsApiPayload[] = [];
  const requests: { url: string; auth: string | null }[] = [];
  const client = new SlackSocket({
    appToken: 'xapp-token',
    onEvent: (payload) => void events.push(payload),
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    fetch: async (url, init) => {
      requests.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return Response.json({ ok: true, url: `wss://slack.test/${requests.length}` });
    },
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    ...options,
  });
  t.after(() => client.stop());
  const connect = async () => {
    const started = client.start();
    await until(() => sockets.length === 1);
    sockets[0]!.message({ type: 'hello' });
    await started;
  };
  return { client, sockets, events, requests, connect };
}

test('opens with the app token and is ready on hello', async (t) => {
  const { requests, sockets, connect } = setUp(t);
  await connect();
  assert.deepEqual(requests, [{ url: 'https://slack.com/api/apps.connections.open', auth: 'Bearer xapp-token' }]);
  assert.equal(sockets[0]!.url, 'wss://slack.test/1');
});

test('acks every envelope before handling, dispatches only events_api, survives bad input', async (t) => {
  const order: string[] = [];
  const { sockets, connect } = setUp(t, {
    onEvent: (payload) => {
      order.push(`event ${payload.event_id} acks=${sockets[0]!.sent.length}`);
      throw new Error('handler blew up');
    },
  });
  await connect();
  sockets[0]!.message('not json');
  sockets[0]!.message({ type: 'events_api', envelope_id: 'e1', payload: { event_id: 'Ev1', event: { type: 'message' } } });
  sockets[0]!.message({ type: 'slash_commands', envelope_id: 'e2', payload: {} });
  await until(() => sockets[0]!.sent.length === 2);
  assert.deepEqual(sockets[0]!.sent, ['{"envelope_id":"e1"}', '{"envelope_id":"e2"}']);
  assert.deepEqual(order, ['event Ev1 acks=1']);
});

test('disconnect opens a replacement first and keeps receiving until it says hello', async (t) => {
  const { sockets, events, connect } = setUp(t);
  await connect();
  sockets[0]!.message({ type: 'disconnect', reason: 'warning' });
  await until(() => sockets.length === 2);
  assert.equal(sockets[0]!.closed, false);
  sockets[0]!.message({ type: 'events_api', envelope_id: 'late', payload: { event_id: 'EvLate' } });
  assert.equal(events[0]!.event_id, 'EvLate');
  sockets[1]!.message({ type: 'hello' });
  assert.equal(sockets[0]!.closed, true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sockets.length, 2, 'closing the old socket must not trigger another reconnect');
});

test('reconnects after close and after error', async (t) => {
  const { sockets, connect } = setUp(t);
  await connect();
  sockets[0]!.close();
  await until(() => sockets.length === 2);
  sockets[1]!.message({ type: 'hello' });
  sockets[1]!.emit('error');
  await until(() => sockets.length === 3);
});

test('backs off while the network is down, then recovers', async (t) => {
  let calls = 0;
  const { client, sockets } = setUp(t, {
    fetch: async () => {
      calls += 1;
      if (calls < 4) throw new TypeError('fetch failed');
      return Response.json({ ok: true, url: 'wss://slack.test/ok' });
    },
  });
  const started = client.start();
  await until(() => sockets.length === 1);
  sockets[0]!.message({ type: 'hello' });
  await started;
  assert.equal(calls, 4);
});

test('a connection that never says hello is replaced', async (t) => {
  const { client, sockets } = setUp(t, { helloTimeoutMs: 15 });
  client.start().catch(() => {});
  await until(() => sockets.length >= 2);
  assert.equal(sockets[0]!.closed, true);
});

test('a silent connection is treated as stale and replaced', async (t) => {
  const { sockets, connect } = setUp(t, { staleAfterMs: 60 });
  await connect();
  await until(() => sockets.length === 2);
  sockets[1]!.message({ type: 'hello' });
  assert.equal(sockets[0]!.closed, true);
});

test('bad credentials reject start without retrying', async (t) => {
  let calls = 0;
  const { client } = setUp(t, {
    fetch: async () => {
      calls += 1;
      return Response.json({ ok: false, error: 'invalid_auth' });
    },
  });
  await assert.rejects(client.start(), /invalid_auth/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls, 1);
});

test('stop closes the socket and never reconnects', async (t) => {
  const { client, sockets, connect, events } = setUp(t);
  await connect();
  client.stop();
  assert.equal(sockets[0]!.closed, true);
  sockets[0]!.message({ type: 'events_api', envelope_id: 'x', payload: {} });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sockets.length, 1);
  assert.equal(events.length, 0);
});

test('onReconnect fires after a refresh, a drop and a stale connection, but not the first hello', async (t) => {
  let reconnects = 0;
  const { sockets, connect } = setUp(t, { staleAfterMs: 60, onReconnect: () => void (reconnects += 1) });
  await connect();
  sockets[0]!.message({ type: 'hello' });
  assert.equal(reconnects, 0);
  sockets[0]!.message({ type: 'disconnect', reason: 'refresh_requested' });
  await until(() => sockets.length === 2);
  assert.equal(reconnects, 0, 'not before hello');
  sockets[1]!.message({ type: 'hello' });
  assert.equal(reconnects, 1);
  sockets[1]!.close();
  await until(() => sockets.length === 3);
  sockets[2]!.message({ type: 'hello' });
  assert.equal(reconnects, 2);
  await until(() => sockets.length === 4); // silent for too long
  sockets[3]!.message({ type: 'hello' });
  assert.equal(reconnects, 3);
});

test('onReconnect runs before any event on the new connection, and may fail', async (t) => {
  const order: string[] = [];
  const { sockets, connect } = setUp(t, {
    onEvent: (payload) => void order.push(String(payload.event_id)),
    onReconnect: async () => {
      order.push('reconnect');
      throw new Error('handler blew up');
    },
  });
  await connect();
  sockets[0]!.close();
  await until(() => sockets.length === 2);
  sockets[1]!.message({ type: 'hello' });
  sockets[1]!.message({ type: 'events_api', envelope_id: 'e', payload: { event_id: 'Ev' } });
  assert.deepEqual(order, ['reconnect', 'Ev']);
});

test('a reconnect catches up on what was missed meanwhile', async (t) => {
  const h = await harness(t);
  const { sockets, connect } = setUp(t, { onEvent: (payload) => h.app.handleEvent(payload), onReconnect: () => h.app.catchUp() });
  await connect();
  await h.app.catchUp();
  const missed = `${Math.floor(Date.now() / 1000) + 60}.000100`;
  h.slack.history = [{ type: 'message', user: USER, ts: missed, files: [photo('a.jpg')] }];
  sockets[0]!.close();
  await until(() => sockets.length === 2);
  sockets[1]!.message({ type: 'hello' });
  await h.app.idle();
  assert.equal(h.store.findByThread(missed)?.status, 'review');
});

test('sends nothing of its own besides envelope acks (Socket Mode keepalive is transport-level)', async (t) => {
  const { sockets, connect } = setUp(t, { sleepCheckMs: 10 });
  await connect();
  sockets[0]!.message({ type: 'events_api', envelope_id: 'e1', payload: { event_id: 'Ev1' } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(sockets[0]!.sent, ['{"envelope_id":"e1"}']);
  assert.equal(sockets.length, 1);
});

test('a clock that moves steadily is not mistaken for sleep', async (t) => {
  let clock = 1_000_000;
  const { sockets, connect } = setUp(t, { now: () => clock, sleepCheckMs: 10 });
  await connect();
  for (let i = 0; i < 30; i += 1) {
    clock += 5_000;
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
  assert.equal(sockets.length, 1);
});

test('waking from sleep replaces the connection at once and catches up', async (t) => {
  let clock = 1_000_000;
  let reconnects = 0;
  const { sockets, connect } = setUp(t, { now: () => clock, sleepCheckMs: 10, sleepJumpMs: 60_000, onReconnect: () => void (reconnects += 1) });
  await connect();
  clock += 30_000; // a jump smaller than the threshold is just a slow timer
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(sockets.length, 1);
  clock += 2 * 60 * 60_000; // the lid was closed for two hours
  await until(() => sockets.length === 2);
  assert.equal(sockets[0]!.closed, false, 'the old socket stays until the new one says hello');
  sockets[1]!.message({ type: 'hello' });
  assert.equal(sockets[0]!.closed, true);
  assert.equal(reconnects, 1);
});

test('waking from sleep while disconnected skips the remaining back-off', async (t) => {
  let clock = 1_000_000;
  let fail = true;
  const { client, sockets } = setUp(t, {
    now: () => clock,
    sleepCheckMs: 10,
    backoffBaseMs: 60_000,
    backoffMaxMs: 60_000,
    fetch: async () => {
      if (fail) throw new TypeError('fetch failed');
      return Response.json({ ok: true, url: 'wss://slack.test/ok' });
    },
  });
  const started = client.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  fail = false;
  clock += 5 * 60_000;
  await until(() => sockets.length === 1);
  sockets[0]!.message({ type: 'hello' });
  await started;
});
