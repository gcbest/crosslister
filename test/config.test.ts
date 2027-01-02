import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, loadEnvFile, parseEnvFile } from '../src/config.ts';
import { tempDir } from './helpers.ts';

test('parses comments, blanks, export, quotes, = and # in values', () => {
  const parsed = parseEnvFile(
    ['# comment', '', 'A=1', 'export B = two words ', "C='single # kept'", 'D="line\\nbreak" # note', 'E=a=b#c', 'F=x # note', 'G=', 'not a line', 'H=# only a comment', 'I="it\'s"'].join('\r\n'),
  );
  assert.deepEqual(parsed, { A: '1', B: 'two words', C: 'single # kept', D: 'line\nbreak', E: 'a=b#c', F: 'x', G: '', H: '', I: "it's" });
});

test('.env never overrides the real environment, and may be absent', (t) => {
  const file = path.join(tempDir(t), '.env');
  writeFileSync(file, 'A=file\nB=file\nC=file\n');
  const env: Record<string, string | undefined> = { A: 'real', C: '' };
  loadEnvFile(file, env);
  assert.deepEqual(env, { A: 'real', B: 'file', C: '' });
  loadEnvFile(`${file}.missing`, env);
});

test('config defaults', () => {
  const config = loadConfig({});
  assert.deepEqual(config.web, { port: 3000, host: '0.0.0.0' });
  assert.deepEqual(config.platforms, ['ebay', 'mercari']);
  assert.equal(config.publishMode, 'draft');
  assert.equal(config.saleCheckIntervalMinutes, 20);
  assert.equal(config.statusSyncIntervalMinutes, 60);
  assert.equal(config.compTimeoutMs, 60_000);
  assert.equal(config.autoDelistDryRun, false);
  assert.equal(config.watchUntrackedSales, false);
  assert.match(config.dataDir, /data$/);
  assert.equal(config.photoMaxDimension, 1600);
  assert.equal(config.photoJpegQuality, 60);
  assert.equal(config.pruneClosedPhotosDays, 3);
});

test('config overrides', () => {
  const config = loadConfig({
    WEB_PORT: '8080',
    WEB_HOST: '127.0.0.1',
    WEB_PASSWORD: 'secret-web-password',
    PUBLISH_MODE: 'LIVE',
    SALE_CHECK_INTERVAL_MINUTES: '0',
    STATUS_SYNC_INTERVAL_MINUTES: '30',
    AUTO_DELIST_DRY_RUN: 'true',
    WATCH_UNTRACKED_SALES: 'true',
    OPENCODE_BIN: '/x/opencode',
    PHOTO_MAX_DIMENSION: '2048',
    PHOTO_JPEG_QUALITY: '72',
    PRUNE_CLOSED_PHOTOS_DAYS: '7',
    OPENCODE_DRAFT_MODEL: ' google/gemini-4-hydrogen , opencode/deepseek-v4.1-flash-free, , google/gemini-4-hydrogen, opencode/deepseek-v4.1-flash ',
    OPENCODE_BROWSER_MODEL: 'google/gemini-3.8-flash, opencode/deepseek-v4.1-flash-free, opencode/deepseek-v4.1-flash',
  });
  assert.deepEqual(config.web, { port: 8080, host: '127.0.0.1', password: 'secret-web-password' });
  assert.equal(config.publishMode, 'live');
  assert.equal(config.saleCheckIntervalMinutes, 0);
  assert.equal(config.statusSyncIntervalMinutes, 30);
  assert.equal(config.autoDelistDryRun, true);
  assert.equal(config.watchUntrackedSales, true);
  assert.equal(config.opencodeBin, '/x/opencode');
  assert.equal(config.photoMaxDimension, 2048);
  assert.equal(config.photoJpegQuality, 72);
  assert.equal(config.pruneClosedPhotosDays, 7);
  assert.deepEqual(config.draftModels, [
    'google/gemini-4-hydrogen',
    'opencode/deepseek-v4.1-flash-free',
    'opencode/deepseek-v4.1-flash',
  ]);
  assert.equal(config.draftModel, 'google/gemini-4-hydrogen');
  assert.deepEqual(config.browserModels, [
    'google/gemini-3.8-flash',
    'opencode/deepseek-v4.1-flash-free',
    'opencode/deepseek-v4.1-flash',
  ]);
  assert.equal(config.browserModel, 'google/gemini-3.8-flash');
});

test('config reports every problem at once, without echoing secrets', () => {
  assert.throws(
    () =>
      loadConfig({
        WEB_PORT: '99999',
        WEB_HOST: 'bad host',
        WEB_PASSWORD: 'my\nsecretwebpass',
        PUBLISH_MODE: 'maybe',
        SALE_CHECK_INTERVAL_MINUTES: '-5',
        STATUS_SYNC_INTERVAL_MINUTES: '9999',
        AUTO_DELIST_DRY_RUN: 'yep',
        WATCH_UNTRACKED_SALES: 'maybe',
        PHOTO_MAX_DIMENSION: '-1',
        PHOTO_JPEG_QUALITY: '101',
        PRUNE_CLOSED_PHOTOS_DAYS: '-2',
      }),
    (error: Error) => {
      for (const key of ['WEB_PORT', 'WEB_HOST', 'WEB_PASSWORD', 'PUBLISH_MODE', 'SALE_CHECK_INTERVAL_MINUTES', 'STATUS_SYNC_INTERVAL_MINUTES', 'AUTO_DELIST_DRY_RUN', 'WATCH_UNTRACKED_SALES', 'PHOTO_MAX_DIMENSION', 'PHOTO_JPEG_QUALITY', 'PRUNE_CLOSED_PHOTOS_DAYS']) {
        assert.match(error.message, new RegExp(key));
      }
      assert.doesNotMatch(error.message, /secretwebpass/);
      return true;
    },
  );
});

test('gmail IMAP config is optional, strips app-password spaces, and validates partial config', () => {
  assert.equal(loadConfig({}).gmail, undefined);
  const withGmail = loadConfig({
    GMAIL_USER: 'seller@gmail.com',
    GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop',
    GMAIL_MAILBOX: 'crosslister-sold',
  });
  assert.deepEqual(withGmail.gmail, {
    user: 'seller@gmail.com',
    appPassword: 'abcdefghijklmnop',
    mailbox: 'crosslister-sold',
    host: 'imap.gmail.com',
    port: 993,
  });
  assert.throws(
    () => loadConfig({ GMAIL_USER: 'not-an-email', GMAIL_APP_PASSWORD: '' }),
    /GMAIL_USER[\s\S]*GMAIL_APP_PASSWORD/,
  );
  assert.throws(
    () => loadConfig({ GMAIL_APP_PASSWORD: 'supersecretpassword' }),
    (error: Error) => /GMAIL_USER/.test(error.message) && !/supersecretpassword/.test(error.message),
  );
});

test('GMAIL_IMAP_PORT is only checked when Gmail is configured', () => {
  assert.equal(loadConfig({ GMAIL_IMAP_PORT: 'not-a-port' }).gmail, undefined);
  assert.equal(loadConfig({ GMAIL_IMAP_PORT: '0' }).gmail, undefined);
  const gmail = { GMAIL_USER: 'seller@gmail.com', GMAIL_APP_PASSWORD: 'abcd' };
  assert.equal(loadConfig({ ...gmail, GMAIL_IMAP_PORT: '1993' }).gmail?.port, 1993);
  assert.throws(() => loadConfig({ ...gmail, GMAIL_IMAP_PORT: 'not-a-port' }), /GMAIL_IMAP_PORT/);
});

test('SALE_CHECK_TIMES parses 24h, 12h, and named daily times and rejects bad ones', () => {
  assert.deepEqual(loadConfig({}).saleCheckTimes, []);
  const parsed = loadConfig({ SALE_CHECK_TIMES: '4pm, 8am, midnight, 08:00' });
  assert.deepEqual(parsed.saleCheckTimes, ['00:00', '08:00', '16:00']);
  assert.deepEqual(loadConfig({ SALE_CHECK_TIMES: 'noon, 12:30am, 12:30pm, 23:45' }).saleCheckTimes, ['00:30', '12:00', '12:30', '23:45']);
  assert.throws(() => loadConfig({ SALE_CHECK_TIMES: '08:00, 25:00, someday' }), /SALE_CHECK_TIMES[\s\S]*25:00[\s\S]*someday/);
});

test('WEB_TLS_* config resolves cert/key paths and validates incomplete or malformed values', () => {
  assert.equal(loadConfig({}).web.tls, undefined);
  const cfg = loadConfig({
    WEB_TLS_CERT: 'data/tls/cert.crt',
    WEB_TLS_KEY: 'data/tls/cert.key',
    WEB_TLS_HOST: 'app.home.example.com',
  });
  assert.ok(cfg.web.tls);
  assert.match(cfg.web.tls.certFile, /data\/tls\/cert\.crt$/);
  assert.match(cfg.web.tls.keyFile, /data\/tls\/cert\.key$/);
  assert.equal(cfg.web.tls.host, 'app.home.example.com');

  assert.throws(() => loadConfig({ WEB_TLS_CERT: 'only.crt' }), /WEB_TLS_KEY/);
  assert.throws(() => loadConfig({ WEB_TLS_KEY: 'only.key' }), /WEB_TLS_CERT/);
  assert.throws(() => loadConfig({ WEB_TLS_HOST: 'app.home.example.com' }), /WEB_TLS_CERT/);
  assert.throws(
    () => loadConfig({ WEB_TLS_CERT: 'a.crt', WEB_TLS_KEY: 'a.key', WEB_TLS_HOST: 'https://bad.example' }),
    /WEB_TLS_HOST/,
  );
});

test('alerts config defaults to desktop on macOS and Gmail email when Gmail is set and validates overrides', () => {
  const defaultDesktop = process.platform === 'darwin' ? { desktop: true } : {};
  assert.deepEqual(loadConfig({}).alerts, defaultDesktop);
  assert.deepEqual(loadConfig({ ALERT_DESKTOP_ENABLED: 'false' }).alerts, {});
  assert.deepEqual(loadConfig({ ALERT_DESKTOP_ENABLED: 'true' }).alerts, { desktop: true });

  const gmailEnv = { GMAIL_USER: 'seller@gmail.com', GMAIL_APP_PASSWORD: 'abcd efgh' };
  const autoEmail = loadConfig(gmailEnv);
  assert.deepEqual(autoEmail.alerts, {
    ...defaultDesktop,
    email: {
      user: 'seller@gmail.com',
      appPassword: 'abcdefgh',
      to: 'seller@gmail.com',
      host: 'smtp.gmail.com',
      port: 465,
    },
  });

  const disabledEmail = loadConfig({ ...gmailEnv, ALERT_EMAIL_ENABLED: 'false', ALERT_DESKTOP_ENABLED: 'false' });
  assert.deepEqual(disabledEmail.alerts, {});

  const withWebhook = loadConfig({
    ...gmailEnv,
    ALERT_DESKTOP_ENABLED: 'false',
    ALERT_EMAIL_TO: 'alerts@example.com',
    ALERT_SMTP_HOST: 'smtp.example.com',
    ALERT_SMTP_PORT: '1465',
    ALERT_WEBHOOK_URL: 'https://ntfy.sh/crosslister-test',
    ALERT_WEBHOOK_TOKEN: 'secret-webhook-token',
  });
  assert.deepEqual(withWebhook.alerts, {
    email: {
      user: 'seller@gmail.com',
      appPassword: 'abcdefgh',
      to: 'alerts@example.com',
      host: 'smtp.example.com',
      port: 1465,
    },
    webhook: {
      url: 'https://ntfy.sh/crosslister-test',
      token: 'secret-webhook-token',
    },
  });

  assert.throws(() => loadConfig({ ALERT_EMAIL_ENABLED: 'true' }), /ALERT_EMAIL_ENABLED/);
  assert.throws(
    () =>
      loadConfig({
        ...gmailEnv,
        ALERT_EMAIL_TO: 'bad-email',
        ALERT_SMTP_HOST: 'bad host',
        ALERT_SMTP_PORT: '99999',
        ALERT_WEBHOOK_URL: 'ftp://bad.example/hook',
        ALERT_WEBHOOK_TOKEN: 'line1\nmy-secret-token',
      }),
    (error: Error) => {
      for (const key of ['ALERT_EMAIL_TO', 'ALERT_SMTP_HOST', 'ALERT_SMTP_PORT', 'ALERT_WEBHOOK_URL', 'ALERT_WEBHOOK_TOKEN']) {
        assert.match(error.message, new RegExp(key));
      }
      assert.doesNotMatch(error.message, /my-secret-token/);
      return true;
    },
  );
});

test('eBay API config is optional, defaults to production site 0, and validates partial or malformed credentials', () => {
  assert.equal(loadConfig({}).ebayApi, undefined);
  assert.equal(loadConfig({ EBAY_ENVIRONMENT: 'bogus', EBAY_SITE_ID: 'nope' }).ebayApi, undefined);

  const defaults = loadConfig({
    EBAY_CLIENT_ID: 'app-id',
    EBAY_CLIENT_SECRET: 'cert-secret',
    EBAY_REFRESH_TOKEN: 'refresh-token',
  });
  assert.deepEqual(defaults.ebayApi, {
    clientId: 'app-id',
    clientSecret: 'cert-secret',
    refreshToken: 'refresh-token',
    environment: 'production',
    siteId: 0,
  });

  const custom = loadConfig({
    EBAY_CLIENT_ID: 'app-id',
    EBAY_CLIENT_SECRET: 'cert-secret',
    EBAY_REFRESH_TOKEN: 'refresh-token',
    EBAY_DEV_ID: 'dev-id',
    EBAY_ENVIRONMENT: 'SANDBOX',
    EBAY_SITE_ID: '3',
  });
  assert.deepEqual(custom.ebayApi, {
    clientId: 'app-id',
    clientSecret: 'cert-secret',
    refreshToken: 'refresh-token',
    devId: 'dev-id',
    environment: 'sandbox',
    siteId: 3,
  });

  assert.throws(
    () => loadConfig({ EBAY_CLIENT_ID: 'only-client-id' }),
    /EBAY_CLIENT_SECRET[\s\S]*EBAY_REFRESH_TOKEN/,
  );
  assert.throws(
    () =>
      loadConfig({
        EBAY_CLIENT_ID: 'bad id',
        EBAY_CLIENT_SECRET: 'super secret cert',
        EBAY_REFRESH_TOKEN: 'super secret refresh',
        EBAY_DEV_ID: 'bad dev',
        EBAY_ENVIRONMENT: 'staging',
        EBAY_SITE_ID: '1.5',
      }),
    (error: Error) => {
      for (const key of ['EBAY_CLIENT_ID', 'EBAY_CLIENT_SECRET', 'EBAY_REFRESH_TOKEN', 'EBAY_DEV_ID', 'EBAY_ENVIRONMENT', 'EBAY_SITE_ID']) {
        assert.match(error.message, new RegExp(key));
      }
      assert.doesNotMatch(error.message, /super secret cert|super secret refresh/);
      return true;
    },
  );
});

test('SELF_HEAL_SELECTORS defaults to true, supports false, and rejects invalid values', () => {
  assert.equal(loadConfig({}).selfHealSelectors, true);
  assert.equal(loadConfig({ SELF_HEAL_SELECTORS: 'false' }).selfHealSelectors, false);
  assert.equal(loadConfig({ SELF_HEAL_SELECTORS: 'TRUE' }).selfHealSelectors, true);
  assert.throws(() => loadConfig({ SELF_HEAL_SELECTORS: 'maybe' }), /SELF_HEAL_SELECTORS/);
});
