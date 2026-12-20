import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, loadEnvFile, parseEnvFile } from '../src/config.ts';
import { tempDir } from './helpers.ts';

const VALID = { SLACK_BOT_TOKEN: 'xoxb-1', SLACK_APP_TOKEN: 'xapp-1', SLACK_CHANNEL_ID: 'C0123456789' };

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
  const config = loadConfig(VALID);
  assert.equal(config.publishMode, 'draft');
  assert.equal(config.saleCheckIntervalMinutes, 20);
  assert.equal(config.autoDelistDryRun, false);
  assert.match(config.dataDir, /data$/);
});

test('config overrides', () => {
  const config = loadConfig({ ...VALID, PUBLISH_MODE: 'LIVE', SALE_CHECK_INTERVAL_MINUTES: '0', AUTO_DELIST_DRY_RUN: 'true', OPENCODE_BIN: '/x/opencode', SLACK_ALLOWED_USER_IDS: 'U1, U2' });
  assert.equal(config.publishMode, 'live');
  assert.equal(config.saleCheckIntervalMinutes, 0);
  assert.equal(config.autoDelistDryRun, true);
  assert.equal(config.opencodeBin, '/x/opencode');
  assert.deepEqual(config.allowedUserIds, ['U1', 'U2']);
});

test('config reports every problem at once, without echoing secrets', () => {
  assert.throws(
    () => loadConfig({ SLACK_BOT_TOKEN: 'xapp-secretvalue', SLACK_CHANNEL_ID: 'general', PUBLISH_MODE: 'maybe', SALE_CHECK_INTERVAL_MINUTES: '-5', AUTO_DELIST_DRY_RUN: 'yep' }),
    (error: Error) => {
      for (const key of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'SLACK_CHANNEL_ID', 'PUBLISH_MODE', 'SALE_CHECK_INTERVAL_MINUTES', 'AUTO_DELIST_DRY_RUN']) assert.match(error.message, new RegExp(key));
      assert.doesNotMatch(error.message, /secretvalue/);
      return true;
    },
  );
});

test('gmail IMAP config is optional, strips app-password spaces, and validates partial config', () => {
  assert.equal(loadConfig(VALID).gmail, undefined);
  const withGmail = loadConfig({
    ...VALID,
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
    () => loadConfig({ ...VALID, GMAIL_USER: 'not-an-email', GMAIL_APP_PASSWORD: '' }),
    /GMAIL_USER[\s\S]*GMAIL_APP_PASSWORD/,
  );
  assert.throws(
    () => loadConfig({ ...VALID, GMAIL_APP_PASSWORD: 'supersecretpassword' }),
    (error: Error) => /GMAIL_USER/.test(error.message) && !/supersecretpassword/.test(error.message),
  );
});

test('GMAIL_IMAP_PORT is only checked when Gmail is configured', () => {
  assert.equal(loadConfig({ ...VALID, GMAIL_IMAP_PORT: 'not-a-port' }).gmail, undefined);
  assert.equal(loadConfig({ ...VALID, GMAIL_IMAP_PORT: '0' }).gmail, undefined);
  const gmail = { GMAIL_USER: 'seller@gmail.com', GMAIL_APP_PASSWORD: 'abcd' };
  assert.equal(loadConfig({ ...VALID, ...gmail, GMAIL_IMAP_PORT: '1993' }).gmail?.port, 1993);
  assert.throws(() => loadConfig({ ...VALID, ...gmail, GMAIL_IMAP_PORT: 'not-a-port' }), /GMAIL_IMAP_PORT/);
});

test('Web UI config supports Web-only, Slack-only, and Slack + Web modes', () => {
  // Slack-only
  const slackOnly = loadConfig(VALID);
  assert.ok(slackOnly.slack);
  assert.equal(slackOnly.web, undefined);

  // Web-only via WEB_ENABLED=true
  const webEnabled = loadConfig({ WEB_ENABLED: 'true' });
  assert.equal(webEnabled.slack, undefined);
  assert.deepEqual(webEnabled.web, { port: 3000, host: '0.0.0.0' });

  // Web-only via WEB_PORT alone
  const webByPort = loadConfig({ WEB_PORT: '8080', WEB_HOST: '127.0.0.1', WEB_PASSWORD: 'secret-web-password' });
  assert.equal(webByPort.slack, undefined);
  assert.deepEqual(webByPort.web, { port: 8080, host: '127.0.0.1', password: 'secret-web-password' });

  // Both Slack + Web
  const both = loadConfig({ ...VALID, WEB_ENABLED: 'true', WEB_PORT: '3100', WEB_PASSWORD: 'pw' });
  assert.ok(both.slack);
  assert.deepEqual(both.web, { port: 3100, host: '0.0.0.0', password: 'pw' });

  // Explicit WEB_ENABLED=false turns Web off even if WEB_PORT is set
  const disabled = loadConfig({ ...VALID, WEB_ENABLED: 'false', WEB_PORT: '3000' });
  assert.equal(disabled.web, undefined);
  assert.ok(disabled.slack);

  // Partial Slack config with Web UI still reports missing Slack keys
  assert.throws(() => loadConfig({ WEB_ENABLED: 'true', SLACK_BOT_TOKEN: 'xoxb-1' }), /SLACK_APP_TOKEN[\s\S]*SLACK_CHANNEL_ID/);

  // Invalid Web settings are reported without echoing WEB_PASSWORD
  assert.throws(
    () => loadConfig({ WEB_ENABLED: 'true', WEB_PORT: '99999', WEB_HOST: 'bad host', WEB_PASSWORD: 'my\nsecretwebpass' }),
    (error: Error) => {
      assert.match(error.message, /WEB_PORT/);
      assert.match(error.message, /WEB_HOST/);
      assert.match(error.message, /WEB_PASSWORD/);
      assert.doesNotMatch(error.message, /secretwebpass/);
      return true;
    },
  );
  assert.throws(() => loadConfig({ ...VALID, WEB_ENABLED: 'maybe' }), /WEB_ENABLED/);
});
