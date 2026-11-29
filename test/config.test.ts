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
