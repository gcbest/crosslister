import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  base64urlDecode,
  base64urlEncode,
  encryptWebPushPayload,
  generateVapidKeys,
  signVapidJwt,
  validatePushSubscription,
  WebPushManager,
} from '../src/web/push.ts';
import { createAlertNotifier } from '../src/notifications.ts';

function decryptAes128Gcm(ciphertextPayload: Buffer, uaEcdh: ReturnType<typeof createECDH>, authSecret: Buffer): Buffer {
  const salt = ciphertextPayload.subarray(0, 16);
  const rs = ciphertextPayload.readUInt32BE(16);
  assert.equal(rs, 4096);
  const idlen = ciphertextPayload.readUInt8(20);
  assert.equal(idlen, 65);
  const asPublic = ciphertextPayload.subarray(21, 21 + idlen);
  const encrypted = ciphertextPayload.subarray(21 + idlen);
  const uaPublic = uaEcdh.getPublicKey();

  const ecdhSecret = uaEcdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', ecdhSecret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12));

  const authTag = encrypted.subarray(encrypted.length - 16);
  const body = encrypted.subarray(0, encrypted.length - 16);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(authTag);
  const padded = Buffer.concat([decipher.update(body), decipher.final()]);
  assert.equal(padded[padded.length - 1], 0x02);
  return padded.subarray(0, padded.length - 1);
}

function makeFakeSubscription(endpoint = 'https://push.example.test/sub/1') {
  const ecdh = createECDH('prime256v1');
  const pub = ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    sub: {
      endpoint,
      keys: {
        p256dh: base64urlEncode(pub),
        auth: base64urlEncode(auth),
      },
    },
  };
}

test('encryptWebPushPayload produces valid RFC 8291 aes128gcm ciphertext decryptable by subscriber', () => {
  const { ecdh, auth, sub } = makeFakeSubscription();
  const plaintext = Buffer.from(JSON.stringify({ title: 'eBay needs sign-in', body: 'Open Chrome' }), 'utf8');
  const encrypted = encryptWebPushPayload(plaintext, sub.keys.p256dh, sub.keys.auth);
  const decrypted = decryptAes128Gcm(encrypted, ecdh, auth);
  assert.deepEqual(decrypted, plaintext);
});

test('generateVapidKeys and signVapidJwt produce a valid ES256 JWT verifiable with the VAPID public key', () => {
  const keys = generateVapidKeys();
  const pubBuf = base64urlDecode(keys.publicKey);
  assert.equal(pubBuf.length, 65);
  assert.equal(pubBuf[0], 0x04);

  const jwt = signVapidJwt('https://push.example.test', 'mailto:seller@example.com', keys.privateKeyPem, 1_700_000_000);
  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const header = JSON.parse(base64urlDecode(parts[0]!).toString('utf8')) as Record<string, unknown>;
  const payload = JSON.parse(base64urlDecode(parts[1]!).toString('utf8')) as Record<string, unknown>;
  assert.deepEqual(header, { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(payload, {
    aud: 'https://push.example.test',
    exp: 1_700_000_000 + 12 * 3600,
    sub: 'mailto:seller@example.com',
  });

  const publicKeyObj = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: base64urlEncode(pubBuf.subarray(1, 33)),
      y: base64urlEncode(pubBuf.subarray(33, 65)),
    },
    format: 'jwk',
  });
  const ok = verify(
    'sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8'),
    { key: publicKeyObj, dsaEncoding: 'ieee-p1363' },
    base64urlDecode(parts[2]!),
  );
  assert.equal(ok, true);
});

test('validatePushSubscription rejects non-https endpoints and malformed keys', () => {
  const { sub } = makeFakeSubscription();
  assert.deepEqual(validatePushSubscription(sub), sub);
  assert.throws(() => validatePushSubscription({ ...sub, endpoint: 'http://insecure.test/1' }), /https/);
  assert.throws(() => validatePushSubscription({ ...sub, keys: { p256dh: 'abc', auth: sub.keys.auth } }), /65-byte/);
  assert.throws(() => validatePushSubscription({ ...sub, keys: { p256dh: sub.keys.p256dh, auth: 'short' } }), /16 bytes/);
});

test('WebPushManager persists VAPID keys & subscriptions, delivers encrypted alerts, and prunes 410 endpoints', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crosslister-push-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, 'web-push.json');

  const delivered: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
  const fakeFetch: typeof fetch = async (input, init = {}) => {
    const url = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const body = Buffer.from(init.body as Uint8Array);
    delivered.push({ url, headers, body });
    if (url.endsWith('/gone')) return new Response('Gone', { status: 410 });
    return new Response('', { status: 201 });
  };

  const manager = await WebPushManager.load(storePath, {
    subject: 'mailto:seller@example.com',
    fetchImpl: fakeFetch,
  });
  const firstPubKey = manager.publicKey;
  assert.ok(firstPubKey.length > 80);

  const live = makeFakeSubscription('https://push.example.test/live');
  const gone = makeFakeSubscription('https://push.example.test/gone');
  assert.equal(await manager.subscribe(live.sub, 'MobileSafari'), 1);
  assert.equal(await manager.subscribe(gone.sub, 'Chrome'), 2);
  // Deduplicates by endpoint
  assert.equal(await manager.subscribe(live.sub, 'MobileSafari'), 2);

  // Reloading preserves VAPID keys and subscriptions
  const reloaded = await WebPushManager.load(storePath, {
    subject: 'mailto:seller@example.com',
    fetchImpl: fakeFetch,
  });
  assert.equal(reloaded.publicKey, firstPubKey);
  assert.equal(reloaded.subscriptionCount, 2);

  const notifier = createAlertNotifier({}, () => {}, {
    sendWebPush: (alert) => reloaded.sendAlert(alert),
  });
  assert.ok(notifier);
  await notifier({
    key: 'publish:item-1:ebay',
    severity: 'urgent',
    title: 'eBay publish needs sign-in',
    body: 'Open Chrome on your Mac to sign back in.',
    platform: 'ebay',
    listingId: 'item-1',
  });

  assert.equal(delivered.length, 2);
  const liveDelivery = delivered.find((d) => d.url.endsWith('/live'))!;
  assert.equal(liveDelivery.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(liveDelivery.headers['Urgency'], 'high');
  assert.match(liveDelivery.headers['Authorization']!, new RegExp(`^vapid t=[^,]+, k=${firstPubKey}$`));

  const decrypted = JSON.parse(decryptAes128Gcm(liveDelivery.body, live.ecdh, live.auth).toString('utf8')) as {
    title: string;
    body: string;
    url: string;
    tag: string;
    severity: string;
  };
  assert.equal(decrypted.title, '[Crosslister] URGENT: eBay publish needs sign-in');
  assert.equal(decrypted.body, 'Open Chrome on your Mac to sign back in.');
  assert.equal(decrypted.url, '/#/item/item-1');
  assert.equal(decrypted.tag, 'crosslister:publish:item-1:ebay');
  assert.equal(decrypted.severity, 'urgent');

  // 410 subscription was automatically pruned
  assert.equal(reloaded.subscriptionCount, 1);

  const testResult = await reloaded.sendTest(live.sub.endpoint);
  assert.deepEqual(testResult, { sent: 1, failed: 0, removed: 0 });

  assert.equal(await reloaded.unsubscribe(live.sub.endpoint), 0);
});
