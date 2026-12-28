import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  classifySaleEmail,
  decodeHeaderValue,
  GmailImapWatcher,
  ImapFrameReader,
  imapString,
  parseHeaders,
  verifyGmailImap,
} from '../src/gmail-imap.ts';
import type { ImapSocketLike, SaleEmail } from '../src/gmail-imap.ts';
import type { GmailCursor } from '../src/store.ts';

class FakeImapSocket implements ImapSocketLike {
  readonly sent: string[] = [];
  closed = false;
  readonly #listeners = new Map<string, ((...args: never[]) => void)[]>();
  readonly #onWrite?: (line: string, socket: FakeImapSocket) => void;
  #buffer = '';

  constructor(onWrite?: (line: string, socket: FakeImapSocket) => void) {
    this.#onWrite = onWrite;
  }

  on(event: string, listener: (...args: never[]) => void): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    return this;
  }

  write(data: string): boolean {
    if (this.closed) throw new Error('socket closed');
    this.#buffer += data;
    for (;;) {
      const idx = this.#buffer.indexOf('\r\n');
      if (idx < 0) break;
      const line = this.#buffer.slice(0, idx);
      this.#buffer = this.#buffer.slice(idx + 2);
      this.sent.push(line);
      this.#onWrite?.(line, this);
    }
    return true;
  }

  end(): void {
    this.destroy();
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  receive(text: string | Buffer): void {
    if (this.closed) return;
    this.emit('data', typeof text === 'string' ? Buffer.from(text, 'utf8') : text);
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.#listeners.get(event) ?? []) (listener as (...a: unknown[]) => void)(...args);
  }
}

interface MailboxItem {
  uid: number;
  from: string;
  subject: string;
  date?: string;
}

function headerLiteral(item: MailboxItem): string {
  const lines = [`From: ${item.from}`, `Subject: ${item.subject}`];
  if (item.date) lines.push(`Date: ${item.date}`);
  const payload = `${lines.join('\r\n')}\r\n\r\n`;
  return `{${Buffer.byteLength(payload, 'utf8')}}\r\n${payload}`;
}

function fakeServer(state: {
  uidValidity: number;
  uidNext: number;
  messages: MailboxItem[];
  loginReply?: string;
  examineReply?: string;
  sockets: FakeImapSocket[];
  fetches?: number;
  /** Runs when a UID FETCH arrives; may add mail and returns extra untagged lines to send before OK. */
  onFetch?: () => string[];
}) {
  return (): ImapSocketLike => {
    let idleTag: string | null = null;
    const socket = new FakeImapSocket((line, sock) => {
      if (line === 'DONE' && idleTag) {
        const tag = idleTag;
        idleTag = null;
        setImmediate(() => sock.receive(`${tag} OK IDLE terminated\r\n`));
        return;
      }
      const match = /^(t\d+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
      if (!match) return;
      const [, tag, cmd, rest = ''] = match;
      setImmediate(() => {
        if (cmd === 'LOGIN') {
          sock.receive(`${tag} ${state.loginReply ?? 'OK LOGIN completed'}\r\n`);
        } else if (cmd === 'EXAMINE') {
          if (state.examineReply) {
            sock.receive(`${tag} ${state.examineReply}\r\n`);
            return;
          }
          sock.receive(
            [
              `* ${state.messages.length} EXISTS`,
              `* OK [UIDVALIDITY ${state.uidValidity}] UIDs valid`,
              `* OK [UIDNEXT ${state.uidNext}] Predicted next UID`,
              `${tag} OK [READ-ONLY] EXAMINE completed`,
              '',
            ].join('\r\n'),
          );
        } else if (cmd === 'IDLE') {
          idleTag = tag!;
          sock.receive('+ idling\r\n');
        } else if (cmd === 'UID' && /^FETCH\s+(\d+):\*/i.test(rest)) {
          state.fetches = (state.fetches ?? 0) + 1;
          const extra = state.onFetch?.() ?? [];
          const startUid = Number(/^FETCH\s+(\d+):\*/i.exec(rest)![1]);
          // Simulate RFC 3501 quirk: if startUid > highest UID, Gmail still returns the highest UID!
          const matching = state.messages.filter((m) => m.uid >= startUid);
          const toReturn = matching.length > 0 ? matching : state.messages.length > 0 ? [state.messages.at(-1)!] : [];
          for (let i = 0; i < toReturn.length; i += 1) {
            const msg = toReturn[i]!;
            sock.receive(`* ${i + 1} FETCH (UID ${msg.uid} BODY[HEADER.FIELDS (FROM SUBJECT DATE)] ${headerLiteral(msg)})\r\n`);
          }
          for (const line of extra) sock.receive(`${line}\r\n`);
          sock.receive(`${tag} OK UID FETCH completed\r\n`);
        } else if (cmd === 'LOGOUT') {
          sock.receive(`* BYE Logging out\r\n${tag} OK LOGOUT completed\r\n`);
          sock.destroy();
        }
      });
    });
    state.sockets.push(socket);
    setImmediate(() => socket.receive('* OK Gimap ready for requests\r\n'));
    return socket;
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), 'condition not reached');
}

type ServerState = Parameters<typeof fakeServer>[0];

const idles = (socket: FakeImapSocket) => socket.sent.filter((line) => line.endsWith(' IDLE')).length;

/** A watcher that has synced from `lastUid` and is idling. */
async function watching(
  t: TestContext,
  state: ServerState,
  options: Partial<ConstructorParameters<typeof GmailImapWatcher>[0]> = {},
  mailbox = 'INBOX',
) {
  let cursor: GmailCursor | undefined = { mailbox, uidValidity: state.uidValidity, lastUid: state.uidNext - 1 };
  const seen: SaleEmail[] = [];
  const logs: string[] = [];
  const watcher = new GmailImapWatcher({
    user: 'seller@gmail.com',
    appPassword: 'abcd',
    mailbox,
    getCursor: () => cursor,
    setCursor: async (next) => {
      cursor = next;
    },
    onSaleEmail: (email) => void seen.push(email),
    log: (message) => void logs.push(message),
    createSocket: fakeServer(state),
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    idleRefreshMs: 60_000,
    ...options,
  });
  t.after(() => watcher.stop());
  return { watcher, seen, logs, cursor: () => cursor };
}

const sold = (uid: number, platform: 'ebay' | 'mercari', title = 'Jacket'): MailboxItem =>
  platform === 'ebay'
    ? { uid, from: 'eBay <ebay@ebay.com>', subject: `You made a sale! ${title}` }
    : { uid, from: 'Mercari <no-reply@mercari.com>', subject: `You made a sale! ${title}` };

test('ImapFrameReader handles split chunks and octet literals accurately', () => {
  const reader = new ImapFrameReader();
  const payload = 'From: eBay <ebay@ebay.com>\r\nSubject: Sold — Jacket!\r\n\r\n';
  const raw =
    `* OK Ready\r\n` +
    `* 1 FETCH (BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {${Buffer.byteLength(payload, 'utf8')}}\r\n${payload} UID 99)\r\n` +
    `t1 OK Done\r\n`;
  const buf = Buffer.from(raw, 'utf8');
  const frames = [];
  for (let i = 0; i < buf.length; i += 5) frames.push(...reader.push(buf.subarray(i, i + 5)));
  assert.equal(frames.length, 3);
  assert.equal(frames[0]!.line, '* OK Ready');
  assert.match(frames[1]!.line, /UID 99/);
  assert.equal(frames[1]!.literals[0]!.toString('utf8'), payload);
  assert.equal(frames[2]!.line, 't1 OK Done');
});

test('decodes RFC 2047 headers and unfolds multi-line fields', () => {
  const headers = parseHeaders(
    [
      'From: =?UTF-8?B?ZUJheQ==?= <ebay@ebay.com>',
      'Subject: =?UTF-8?Q?You_made_a_sale!?=',
      ' =?UTF-8?Q?_Patagonia_=E2=80=94_Navy?=',
      'Date: Sun, 29 Nov 2026 22:00:00 -0500',
      '',
    ].join('\r\n'),
  );
  assert.equal(headers.from, 'eBay <ebay@ebay.com>');
  assert.equal(headers.subject, 'You made a sale! Patagonia — Navy');
  assert.equal(headers.date, 'Sun, 29 Nov 2026 22:00:00 -0500');
  assert.equal(decodeHeaderValue('plain  text'), 'plain  text');
  assert.equal(imapString('a"b\\c'), '"a\\"b\\\\c"');
});

test('classifies eBay and Mercari sold emails accurately in INBOX vs dedicated label', () => {
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: 'You made a sale! Patagonia Jacket' }, 'INBOX'), 'ebay');
  assert.equal(
    classifySaleEmail(
      { from: 'eBay <ebay@ebay.com>', subject: 'You made the sale for Little Tikes Plastic White Kid Baseball T-Ball Ball...' },
      'INBOX',
    ),
    'ebay',
  );
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@reply1.ebay.com>', subject: 'Order confirmed: Patagonia Jacket' }, 'INBOX'), 'ebay');
  assert.equal(classifySaleEmail({ from: 'Mercari <no-reply@mail.mercari.com>', subject: 'Congrats! Your item sold!' }, 'INBOX'), 'mercari');
  assert.equal(classifySaleEmail({ from: 'Mercari <hello@mercari.com>', subject: 'Time to ship your item' }, 'INBOX'), 'mercari');
  assert.equal(
    classifySaleEmail(
      { from: 'Mercari <no-reply@alerts.us.mercari.com>', subject: "You've made a sale: Converse All Star Shoreline Slip On Sneakers" },
      'INBOX',
    ),
    'mercari',
  );
  assert.equal(
    classifySaleEmail({ from: 'Mercari <no-reply@alerts.us.mercari.com>', subject: 'You’ve made a sale: Vintage Lamp' }, 'INBOX'),
    'mercari',
  );
  assert.equal(
    classifySaleEmail({ from: 'Mercari <no-reply@alerts.us.mercari.com>', subject: 'You have made a sale: Lamp' }, 'INBOX'),
    'mercari',
  );

  // Non-sale emails in INBOX are ignored
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: 'A buyer sent you an offer!' }, 'INBOX'), null);
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: "Your listing didn't sell" }, 'INBOX'), null);
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: 'Order 01-23456-78901 has been refunded' }, 'INBOX'), null);
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: 'You successfully canceled an order' }, 'INBOX'), null);
  assert.equal(classifySaleEmail({ from: 'Mercari <no-reply@mercari.com>', subject: 'Someone liked your item' }, 'INBOX'), null);
  assert.equal(
    classifySaleEmail(
      { from: 'Mercari <no-reply@hello.us.mercari.com>', subject: 'It’s time to turn “just browsing” into “just sold” 💰' },
      'INBOX',
    ),
    null,
  );
  assert.equal(
    classifySaleEmail({ from: 'Mercari <no-reply@alerts.us.mercari.com>', subject: "You've been paid: Converse All Star" }, 'INBOX'),
    null,
  );
  assert.equal(
    classifySaleEmail({ from: 'Mercari <no-reply@alerts.us.mercari.com>', subject: 'You purchased: Bundle for buyer' }, 'INBOX'),
    null,
  );
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: 'Weekly deals for you' }, 'INBOX'), null);
  assert.equal(classifySaleEmail({ from: 'spoof@ebay.evil.com', subject: 'You made a sale!' }, 'INBOX'), null);

  // In a dedicated Gmail label, unusual eBay/Mercari subject phrasing still matches by sender domain
  assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: 'Ship now: Patagonia Jacket' }, 'crosslister-sold'), 'ebay');
  assert.equal(classifySaleEmail({ from: 'Mercari <no-reply@mercari.com>', subject: 'Buyer purchased Patagonia Jacket' }, 'crosslister-sold'), 'mercari');
  assert.equal(classifySaleEmail({ from: 'spam@example.com', subject: 'Hello there' }, 'crosslister-sold'), null);

  // Self-sent [Crosslister] alert emails are always ignored to prevent IMAP trigger loops
  assert.equal(
    classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: '[Crosslister] URGENT: eBay sale blocked — You made a sale!' }, 'INBOX'),
    null,
  );
  assert.equal(
    classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject: '  [crosslister] Sold email received' }, 'crosslister-sold'),
    null,
  );
});

test('a dedicated label favours recall: listing titles may contain any word', () => {
  const label = 'crosslister-sold';
  for (const subject of [
    'You made a sale! Draft Horse Figurine',
    'Item sold: Price Drop Records LP',
    'Ship now: Watching Eye Pendant',
    'Order confirmed: Relisted Vintage Lamp',
    'A buyer sent you an offer', // the user's filter chose it; a spare sale check is cheap
  ]) {
    assert.equal(classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject }, label), 'ebay', subject);
    assert.equal(classifySaleEmail({ from: 'Mercari <no-reply@mercari.com>', subject }, label), 'mercari', subject);
  }
  // Forwarded sale emails still count, from any sender, but only with sold wording and the site's name.
  assert.equal(classifySaleEmail({ from: 'me@gmail.com', subject: 'Fwd: eBay - You made a sale!' }, label), 'ebay');
  assert.equal(classifySaleEmail({ from: 'me@gmail.com', subject: 'Fwd: Mercari: Your item sold!' }, label), 'mercari');
  assert.equal(classifySaleEmail({ from: 'me@gmail.com', subject: 'Fwd: eBay deals' }, label), null);
});

test('INBOX lets explicit sale wording outweigh title-like words, but not real non-sale wording', () => {
  const ebay = (subject: string) => classifySaleEmail({ from: 'eBay <ebay@ebay.com>', subject }, 'INBOX');
  assert.equal(ebay('You made a sale! Draft Horse Figurine'), 'ebay');
  assert.equal(ebay('You made the sale for Draft Horse Figurine'), 'ebay');
  assert.equal(
    classifySaleEmail({ from: 'Mercari <no-reply@alerts.us.mercari.com>', subject: "You've made a sale: Price Drop Records LP" }, 'INBOX'),
    'mercari',
  );
  assert.equal(ebay('You sold Watching Eye Pendant'), 'ebay');
  assert.equal(ebay('Time to ship: Price Drop Records LP'), 'ebay');
  assert.equal(ebay('An item you are watching has sold'), null);
  assert.equal(ebay('Price drop: an item you saved has sold'), null);
  assert.equal(ebay('Your draft listing has sold?'), null);
  assert.equal(ebay("You made a sale? Your item didn't sell"), null);
  assert.equal(ebay('A buyer sent you an offer'), null);
  assert.equal(classifySaleEmail({ from: 'Mercari <no-reply@mercari.com>', subject: 'Someone liked your Draft Horse' }, 'INBOX'), null);
});

test('every eBay site counts as eBay, and look-alike domains do not', () => {
  for (const from of ['eBay <ebay@ebay.de>', 'eBay <ebay@reply.ebay.com.au>', 'ebay@members.ebay.co.uk', 'eBay <ebay@ebay.fr>', 'eBay <x@ebay.ch>']) {
    assert.equal(classifySaleEmail({ from, subject: 'You made a sale! Jacket' }, 'INBOX'), 'ebay', from);
  }
  for (const from of ['x@ebay.evil.com', 'x@notebay.com', 'x@ebay.com.evil.test', 'x@mercari.com.evil']) {
    assert.equal(classifySaleEmail({ from, subject: 'You made a sale! Jacket' }, 'crosslister-sold'), null, from);
  }
});

test('a burst of sale emails triggers one call per site, and the cursor covers them all', async (t) => {
  const state: ServerState = { uidValidity: 3, uidNext: 10, messages: [], sockets: [] };
  const { watcher, seen, cursor } = await watching(t, state);
  await watcher.start();
  state.messages.push(sold(10, 'ebay', 'A'), sold(11, 'mercari', 'B'), sold(12, 'ebay', 'C'), sold(13, 'ebay', 'D'), {
    uid: 14,
    from: 'eBay <ebay@ebay.com>',
    subject: 'Weekly deals',
  });
  state.uidNext = 15;
  state.sockets[0]!.receive('* 5 EXISTS\r\n');
  await until(() => cursor()?.lastUid === 14 && idles(state.sockets[0]!) >= 2);
  assert.deepEqual(seen.map((email) => email.platform).sort(), ['ebay', 'mercari']);
  assert.equal(seen.find((email) => email.platform === 'ebay')!.uid, 13, 'the newest email stands for the batch');
});

test('a slow sale handler does not hold up IMAP: it goes straight back to IDLE', async (t) => {
  const state: ServerState = { uidValidity: 3, uidNext: 10, messages: [], sockets: [] };
  const calls: SaleEmail[] = [];
  const { watcher, cursor } = await watching(t, state, {
    onSaleEmail: (email) => {
      calls.push(email);
      return new Promise<void>(() => {}); // a 20-minute browser check, say
    },
  });
  await watcher.start();
  state.messages.push(sold(10, 'ebay'));
  state.sockets[0]!.receive('* 1 EXISTS\r\n');
  await until(() => calls.length === 1 && idles(state.sockets[0]!) === 2);
  assert.equal(cursor()?.lastUid, 10);
  state.messages.push(sold(11, 'mercari'));
  state.sockets[0]!.receive('* 2 EXISTS\r\n');
  await until(() => calls.length === 2 && idles(state.sockets[0]!) === 3);
});

test('a sale handler that throws or rejects is logged and IMAP carries on', async (t) => {
  const state: ServerState = { uidValidity: 3, uidNext: 10, messages: [], sockets: [] };
  let calls = 0;
  const { watcher, logs } = await watching(t, state, {
    onSaleEmail: (email) => {
      calls += 1;
      if (email.platform === 'ebay') throw new Error('sync boom');
      return Promise.reject(new Error('async boom'));
    },
  });
  await watcher.start();
  state.messages.push(sold(10, 'ebay'));
  state.sockets[0]!.receive('* 1 EXISTS\r\n');
  await until(() => calls === 1 && idles(state.sockets[0]!) === 2);
  state.messages.push(sold(11, 'mercari'));
  state.sockets[0]!.receive('* 2 EXISTS\r\n');
  await until(() => calls === 2 && idles(state.sockets[0]!) === 3);
  await until(() => logs.some((line) => /sync boom/.test(line)) && logs.some((line) => /async boom/.test(line)));
  assert.equal(state.sockets.length, 1, 'no reconnect');
});

test('mail announced during a UID FETCH is fetched before going back to IDLE', async (t) => {
  const state: ServerState = { uidValidity: 3, uidNext: 10, messages: [], sockets: [] };
  const { watcher, seen, cursor } = await watching(t, state);
  await watcher.start();
  let first = true;
  state.onFetch = () => {
    if (!first) return [];
    first = false;
    state.messages.push(sold(11, 'mercari')); // lands while the first fetch is answered
    return ['* 2 EXISTS'];
  };
  state.messages.push(sold(10, 'ebay'));
  state.sockets[0]!.receive('* 1 EXISTS\r\n');
  await until(() => seen.length === 2 && idles(state.sockets[0]!) === 2);
  assert.deepEqual(seen.map((email) => email.uid), [10, 11]);
  assert.equal(cursor()?.lastUid, 11);
  assert.equal(state.fetches, 2, 'one follow-up fetch, then IDLE');
});


test('first run sets watermark without replaying old mail, then IDLE EXISTS triggers on new sale emails', async (t: TestContext) => {
  const state = {
    uidValidity: 1001,
    uidNext: 11,
    messages: [{ uid: 10, from: 'eBay <ebay@ebay.com>', subject: 'You made a sale! Old item' }],
    sockets: [] as FakeImapSocket[],
  };
  let cursor: GmailCursor | undefined;
  const seen: SaleEmail[] = [];
  const watcher = new GmailImapWatcher({
    user: 'seller@gmail.com',
    appPassword: 'abcd',
    mailbox: 'INBOX',
    getCursor: () => cursor,
    setCursor: async (next) => {
      cursor = next;
    },
    onSaleEmail: (email) => void seen.push(email),
    createSocket: fakeServer(state),
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    idleRefreshMs: 60_000,
  });
  t.after(() => watcher.stop());

  await watcher.start();
  assert.deepEqual(cursor, { mailbox: 'INBOX', uidValidity: 1001, lastUid: 10 });
  assert.equal(seen.length, 0, 'old emails before first run are not replayed');
  assert.ok(state.sockets[0]!.sent.some((line) => line.includes('EXAMINE "INBOX"')), 'uses read-only EXAMINE');

  // New noise email + new Mercari sale email arrive while idling
  state.messages.push(
    { uid: 11, from: 'eBay <ebay@ebay.com>', subject: 'A buyer sent you an offer' },
    { uid: 12, from: 'Mercari <no-reply@mercari.com>', subject: 'You made a sale! Patagonia Fleece' },
  );
  state.uidNext = 13;
  state.sockets[0]!.receive('* 3 EXISTS\r\n');

  await until(() => seen.length === 1);
  assert.equal(seen[0]!.platform, 'mercari');
  assert.equal(seen[0]!.uid, 12);
  assert.equal(cursor!.lastUid, 12);
  assert.ok(state.sockets[0]!.sent.some((line) => line.includes('BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)]')));
});

test('reconnect catches up on emails that arrived while offline, and ignores RFC 3501 stale UID echo', async (t: TestContext) => {
  const state = {
    uidValidity: 1001,
    uidNext: 21,
    messages: [{ uid: 20, from: 'eBay <ebay@ebay.com>', subject: 'You made a sale! Earlier' }],
    sockets: [] as FakeImapSocket[],
  };
  let cursor: GmailCursor | undefined = { mailbox: 'INBOX', uidValidity: 1001, lastUid: 20 };
  const seen: SaleEmail[] = [];
  const watcher = new GmailImapWatcher({
    user: 'seller@gmail.com',
    appPassword: 'abcd',
    mailbox: 'INBOX',
    getCursor: () => cursor,
    setCursor: async (next) => {
      cursor = next;
    },
    onSaleEmail: (email) => void seen.push(email),
    createSocket: fakeServer(state),
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    idleRefreshMs: 60_000,
  });
  t.after(() => watcher.stop());

  await watcher.start();
  assert.equal(seen.length, 0);

  // Drop socket; while offline a sale arrives
  state.messages.push({ uid: 21, from: 'eBay <ebay@ebay.com>', subject: 'You made a sale! Missed while offline' });
  state.uidNext = 22;
  state.sockets[0]!.destroy();

  await until(() => state.sockets.length === 2 && seen.length === 1);
  assert.equal(seen[0]!.platform, 'ebay');
  assert.equal(seen[0]!.uid, 21);
  assert.equal(cursor!.lastUid, 21);

  // Trigger a refresh when nothing new exists: server echoes UID 21 per RFC 3501, must NOT re-emit
  state.sockets[1]!.receive('* 2 EXISTS\r\n');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(seen.length, 1);
});

test('IDLE refresh wakes up, fetches missed mail, and re-enters IDLE', async (t: TestContext) => {
  const state = {
    uidValidity: 7,
    uidNext: 5,
    messages: [],
    sockets: [] as FakeImapSocket[],
  } as { uidValidity: number; uidNext: number; messages: MailboxItem[]; sockets: FakeImapSocket[] };
  let cursor: GmailCursor | undefined = { mailbox: 'crosslister-sold', uidValidity: 7, lastUid: 4 };
  const seen: SaleEmail[] = [];
  const watcher = new GmailImapWatcher({
    user: 'seller@gmail.com',
    appPassword: 'abcd',
    mailbox: 'crosslister-sold',
    getCursor: () => cursor,
    setCursor: async (next) => {
      cursor = next;
    },
    onSaleEmail: (email) => void seen.push(email),
    createSocket: fakeServer(state),
    idleRefreshMs: 25,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
  });
  t.after(() => watcher.stop());

  await watcher.start();
  state.messages.push({ uid: 5, from: 'eBay <ebay@ebay.com>', subject: 'Ship your order' });
  state.uidNext = 6;
  await until(() => seen.length === 1);
  assert.equal(seen[0]!.platform, 'ebay');
  assert.ok(state.sockets[0]!.sent.filter((line) => line.endsWith(' IDLE')).length >= 2);
});

test('fatal login or missing mailbox rejects start without retrying', async (t: TestContext) => {
  const badAuth = { uidValidity: 1, uidNext: 1, messages: [], loginReply: 'NO [AUTHENTICATIONFAILED] Invalid credentials', sockets: [] as FakeImapSocket[] };
  const w1 = new GmailImapWatcher({
    user: 'seller@gmail.com',
    appPassword: 'wrong',
    mailbox: 'INBOX',
    getCursor: () => undefined,
    setCursor: async () => {},
    onSaleEmail: () => {},
    createSocket: fakeServer(badAuth),
    backoffBaseMs: 5,
  });
  t.after(() => w1.stop());
  await assert.rejects(w1.start(), /AUTHENTICATIONFAILED/);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(badAuth.sockets.length, 1);

  const missingBox = { uidValidity: 1, uidNext: 1, messages: [], examineReply: 'NO [NONEXISTENT] Unknown Mailbox', sockets: [] as FakeImapSocket[] };
  const w2 = new GmailImapWatcher({
    user: 'seller@gmail.com',
    appPassword: 'abcd',
    mailbox: 'nope',
    getCursor: () => undefined,
    setCursor: async () => {},
    onSaleEmail: () => {},
    createSocket: fakeServer(missingBox),
    backoffBaseMs: 5,
  });
  t.after(() => w2.stop());
  await assert.rejects(w2.start(), /mailbox "nope"/);
  assert.equal(missingBox.sockets.length, 1);
});

test('a fatal error at start-up stops the watcher and is reported once through onFatalError', async (t) => {
  const state: ServerState = { uidValidity: 1, uidNext: 1, messages: [], loginReply: 'NO [AUTHENTICATIONFAILED] Invalid credentials', sockets: [] };
  const fatal: string[] = [];
  const { watcher } = await watching(t, state, { onFatalError: (error) => void fatal.push(error.message) });
  await assert.rejects(watcher.start(), /AUTHENTICATIONFAILED/);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(fatal, ['Gmail IMAP login failed ([AUTHENTICATIONFAILED] Invalid credentials)']);
  assert.equal(state.sockets.length, 1);
});

test('a revoked password or renamed label after start-up stops retrying and reports once', async (t) => {
  for (const change of [
    (state: ServerState) => void (state.loginReply = 'NO [AUTHENTICATIONFAILED] Invalid credentials'),
    (state: ServerState) => void (state.examineReply = 'NO [NONEXISTENT] Unknown Mailbox'),
  ]) {
    const state: ServerState = { uidValidity: 1, uidNext: 1, messages: [], sockets: [] };
    const fatal: string[] = [];
    const { watcher } = await watching(t, state, { onFatalError: (error) => void fatal.push(error.message) });
    await watcher.start();
    change(state);
    state.sockets[0]!.destroy();
    await until(() => fatal.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(fatal.length, 1);
    assert.equal(state.sockets.length, 2, 'one reconnect attempt, then no more');
  }
});

test('a temporary login refusal is retried, not treated as fatal', async (t) => {
  const state: ServerState = { uidValidity: 1, uidNext: 1, messages: [], loginReply: 'NO [UNAVAILABLE] Temporary System Problem', sockets: [] };
  const fatal: string[] = [];
  const { watcher } = await watching(t, state, { onFatalError: (error) => void fatal.push(error.message) });
  const started = watcher.start();
  await until(() => state.sockets.length >= 3);
  delete state.loginReply;
  await started;
  assert.deepEqual(fatal, []);
});

test('verifyGmailImap validates login + examine and logs out cleanly', async () => {
  const state = { uidValidity: 42, uidNext: 9, messages: [], sockets: [] as FakeImapSocket[] };
  const info = await verifyGmailImap(
    { user: 'seller@gmail.com', appPassword: 'abcd', mailbox: 'INBOX', host: 'imap.gmail.com', port: 993 },
    { createSocket: fakeServer(state) },
  );
  assert.deepEqual(info, { uidValidity: 42, uidNext: 9 });
  assert.ok(state.sockets[0]!.sent.some((line) => line.endsWith(' LOGOUT')));
});
