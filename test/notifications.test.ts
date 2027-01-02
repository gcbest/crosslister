import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAlertEmailMessage,
  createAlertNotifier,
  formatAlertSubject,
  formatDesktopNotification,
  sendMacNotification,
  sendSmtpEmail,
  sendWebhookAlert,
} from '../src/notifications.ts';
import type { AlertNotification, SmtpSocketLike } from '../src/notifications.ts';

class FakeSmtpSocket implements SmtpSocketLike {
  readonly sent: string[] = [];
  closed = false;
  readonly #listeners = new Map<string, ((...args: never[]) => void)[]>();
  readonly #onWrite?: (data: string, socket: FakeSmtpSocket) => void;

  constructor(onWrite?: (data: string, socket: FakeSmtpSocket) => void) {
    this.#onWrite = onWrite;
  }

  on(event: string, listener: (...args: never[]) => void): this {
    this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), listener]);
    return this;
  }

  write(data: string): boolean {
    if (this.closed) throw new Error('socket closed');
    this.sent.push(data);
    this.#onWrite?.(data, this);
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

  receive(text: string): void {
    if (this.closed) return;
    this.emit('data', Buffer.from(text, 'utf8'));
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.#listeners.get(event) ?? []) (listener as (...a: unknown[]) => void)(...args);
  }
}

const SAMPLE_ALERT: AlertNotification = {
  key: 'check:ebay',
  severity: 'urgent',
  title: 'eBay needs sign-in — sales watch paused',
  body: 'Line 1\n.dotted line\r\nLine 3',
  platform: 'ebay',
};

test('formatAlertSubject always prefixes [Crosslister] and collapses newlines', () => {
  assert.equal(
    formatAlertSubject({ severity: 'urgent', title: 'eBay\nneeds sign-in', body: 'x' }),
    '[Crosslister] URGENT: eBay needs sign-in',
  );
  assert.equal(
    formatAlertSubject({ severity: 'warning', title: 'Gmail\r\nwatch stopped', body: 'x' }),
    '[Crosslister] Gmail watch stopped',
  );
});

test('buildAlertEmailMessage encodes UTF-8 subjects, adds alert header, and dot-stuffs body', () => {
  const raw = buildAlertEmailMessage('seller@gmail.com', 'dest@example.com', SAMPLE_ALERT, new Date('2026-12-28T07:00:00Z'));
  assert.match(raw, /^From: Crosslister <seller@gmail\.com>\r\n/);
  assert.match(raw, /\r\nTo: <dest@example\.com>\r\n/);
  assert.match(raw, /\r\nSubject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=\r\n/);
  assert.match(raw, /\r\nAuto-Submitted: auto-generated\r\n/);
  assert.match(raw, /\r\nX-Crosslister-Alert: 1\r\n/);
  assert.ok(raw.includes('\r\n\r\nLine 1\r\n..dotted line\r\nLine 3\r\n.\r\n'));

  const decodedSubject = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(raw)?.[1];
  assert.equal(
    Buffer.from(decodedSubject!, 'base64').toString('utf8'),
    '[Crosslister] URGENT: eBay needs sign-in — sales watch paused',
  );
});

test('sendSmtpEmail runs implicit-TLS SMTP flow with multi-line EHLO and dot-stuffing', async () => {
  let inData = false;
  let capturedData = '';
  let socket!: FakeSmtpSocket;

  await sendSmtpEmail({
    user: 'seller@gmail.com',
    appPassword: 'supersecretpassword',
    to: 'alerts@gmail.com',
    host: 'smtp.gmail.com',
    port: 465,
    alert: SAMPLE_ALERT,
    now: () => new Date('2026-12-28T07:00:00Z'),
    createSocket: () => {
      socket = new FakeSmtpSocket((data, sock) => {
        if (inData) {
          capturedData += data;
          if (capturedData.endsWith('\r\n.\r\n')) {
            inData = false;
            setImmediate(() => sock.receive('250 2.0.0 OK queued\r\n'));
          }
          return;
        }
        const line = data.trim();
        setImmediate(() => {
          if (line.startsWith('EHLO ')) {
            sock.receive('250-smtp.gmail.com at your service\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
          } else if (line.startsWith('AUTH PLAIN ')) {
            sock.receive('235 2.7.0 Accepted\r\n');
          } else if (line.startsWith('MAIL FROM:')) {
            sock.receive('250 2.1.0 OK\r\n');
          } else if (line.startsWith('RCPT TO:')) {
            sock.receive('251 2.1.5 Will forward\r\n');
          } else if (line === 'DATA') {
            inData = true;
            sock.receive('354 Go ahead\r\n');
          } else if (line === 'QUIT') {
            sock.receive('221 2.0.0 Bye\r\n');
          }
        });
      });
      setImmediate(() => {
        socket.emit('secureConnect');
        socket.receive('220 smtp.gmail.com ESMTP ready\r\n');
      });
      return socket;
    },
  });

  const expectedAuth = Buffer.from('\0seller@gmail.com\0supersecretpassword', 'utf8').toString('base64');
  assert.equal(socket.sent[0], 'EHLO crosslister.local\r\n');
  assert.equal(socket.sent[1], `AUTH PLAIN ${expectedAuth}\r\n`);
  assert.equal(socket.sent[2], 'MAIL FROM:<seller@gmail.com>\r\n');
  assert.equal(socket.sent[3], 'RCPT TO:<alerts@gmail.com>\r\n');
  assert.equal(socket.sent[4], 'DATA\r\n');
  assert.ok(capturedData.includes('..dotted line\r\n'));
  assert.equal(socket.closed, true);
});

test('sendSmtpEmail redacts app password on auth error and rejects on timeout', async () => {
  await assert.rejects(
    sendSmtpEmail({
      user: 'seller@gmail.com',
      appPassword: 'my-secret-app-pass',
      to: 'seller@gmail.com',
      host: 'smtp.gmail.com',
      port: 465,
      alert: SAMPLE_ALERT,
      createSocket: () => {
        const socket = new FakeSmtpSocket((data, sock) => {
          const line = data.trim();
          setImmediate(() => {
            if (line.startsWith('EHLO ')) sock.receive('250 OK\r\n');
            else if (line.startsWith('AUTH PLAIN ')) sock.receive('535 Bad credentials my-secret-app-pass\r\n');
          });
        });
        setImmediate(() => {
          socket.emit('secureConnect');
          socket.receive('220 ready\r\n');
        });
        return socket;
      },
    }),
    (error: Error) => {
      assert.match(error.message, /SMTP AUTH PLAIN failed \(535\)/);
      assert.match(error.message, /\[redacted\]/);
      assert.doesNotMatch(error.message, /my-secret-app-pass/);
      return true;
    },
  );

  await assert.rejects(
    sendSmtpEmail({
      user: 'seller@gmail.com',
      appPassword: 'pw',
      to: 'seller@gmail.com',
      host: 'smtp.gmail.com',
      port: 465,
      alert: SAMPLE_ALERT,
      timeoutMs: 30,
      createSocket: () => new FakeSmtpSocket(),
    }),
    /timed out/i,
  );
});

test('sendWebhookAlert supports ntfy/generic, Slack, Discord, auth header, and HTTP errors', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fakeFetch: typeof fetch = async (input, init = {}) => {
    calls.push({ url: String(input), init });
    return new Response('ok', { status: 200 });
  };

  await sendWebhookAlert({ url: 'https://ntfy.sh/my-topic', token: 'tok-123' }, SAMPLE_ALERT, fakeFetch);
  const ntfyHeaders = calls[0]!.init.headers as Record<string, string>;
  assert.equal(ntfyHeaders['Authorization'], 'Bearer tok-123');
  assert.equal(ntfyHeaders['Content-Type'], 'text/plain; charset=utf-8');
  assert.equal(ntfyHeaders['Priority'], 'high');
  assert.equal(ntfyHeaders['Tags'], 'rotating_light');
  assert.match(ntfyHeaders['Title']!, /^\[Crosslister\] URGENT:/);
  assert.doesNotMatch(ntfyHeaders['Title']!, /[^\x20-\x7e]/);
  assert.equal(calls[0]!.init.body, SAMPLE_ALERT.body);

  await sendWebhookAlert(
    { url: 'https://hooks.slack.com/services/T/B/X' },
    { severity: 'warning', title: 'Heads up', body: 'Body text' },
    fakeFetch,
  );
  const slackHeaders = calls[1]!.init.headers as Record<string, string>;
  assert.equal(slackHeaders['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { text: '[Crosslister] Heads up\nBody text' });

  await sendWebhookAlert(
    { url: 'https://discord.com/api/webhooks/123/abc' },
    { severity: 'warning', title: 'Heads up', body: 'x'.repeat(2500) },
    fakeFetch,
  );
  const discordPayload = JSON.parse(String(calls[2]!.init.body)) as { content: string };
  assert.ok(discordPayload.content.startsWith('**[Crosslister] Heads up**\n'));
  assert.ok(discordPayload.content.length <= 1950);

  await assert.rejects(
    sendWebhookAlert({ url: 'https://ntfy.sh/fail' }, SAMPLE_ALERT, async () => new Response('nope', { status: 502 })),
    /HTTP 502/,
  );
});

test('formatDesktopNotification collapses newlines, truncates long bodies, and sets sound for urgent alerts', () => {
  const urgent = formatDesktopNotification(SAMPLE_ALERT);
  assert.equal(urgent.title, '[Crosslister] URGENT: eBay needs sign-in — sales watch paused');
  assert.equal(urgent.body, 'Line 1 .dotted line Line 3');
  assert.equal(urgent.sound, 'default');

  const warning = formatDesktopNotification({
    severity: 'warning',
    title: 'eBay comp lookup needs sign-in',
    body: 'x'.repeat(300),
  });
  assert.equal(warning.sound, '');
  assert.ok(warning.body.endsWith('…'));
  assert.equal(warning.body.length, 240);
});

test('sendMacNotification passes text via osascript argv and rejects on non-darwin', async () => {
  const calls: { file: string; args: readonly string[] }[] = [];
  await sendMacNotification(
    {
      severity: 'urgent',
      title: 'Mercari needs sign-in',
      body: 'Quote "test" and \\ backslash\nnext line',
    },
    (file, args, _opts, cb) => {
      calls.push({ file, args });
      cb(null);
    },
    'darwin',
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, 'osascript');
  assert.equal(calls[0]!.args[0], '-e');
  assert.equal(calls[0]!.args[2], '--');
  assert.equal(calls[0]!.args[3], 'Quote "test" and \\ backslash next line');
  assert.equal(calls[0]!.args[4], '[Crosslister] URGENT: Mercari needs sign-in');
  assert.equal(calls[0]!.args[5], 'default');

  await assert.rejects(
    sendMacNotification(SAMPLE_ALERT, () => {
      throw new Error('should not be called');
    }, 'linux'),
    /only supported on macOS/,
  );
});

test('createAlertNotifier returns undefined when unconfigured and isolates per-channel failures', async () => {
  assert.equal(createAlertNotifier({}, () => {}), undefined);

  const logs: string[] = [];
  let desktopCalled = 0;
  let webhookCalled = 0;
  const notifier = createAlertNotifier(
    {
      desktop: true,
      email: { user: 'a@b.com', appPassword: 'pw', to: 'a@b.com', host: 'smtp.gmail.com', port: 465 },
      webhook: { url: 'https://ntfy.sh/topic' },
    },
    (msg) => logs.push(msg),
    {
      sendDesktop: async () => {
        desktopCalled += 1;
      },
      sendEmail: async () => {
        throw new Error('smtp down');
      },
      sendWebhook: async () => {
        webhookCalled += 1;
      },
    },
  );
  assert.ok(notifier);
  await notifier(SAMPLE_ALERT);
  assert.equal(desktopCalled, 1);
  assert.equal(webhookCalled, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /email.*smtp down/);
});
