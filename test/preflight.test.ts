import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { formatReport, hasFailure, localChecks, runPreflight } from '../src/preflight.ts';
import type { CheckResult, CommandResult, PreflightDeps } from '../src/preflight.ts';
import { tempDir } from './helpers.ts';

const AGENTS = ['crosslister-draft', 'crosslister-browser'];
const ok = (output: string): CommandResult => ({ code: 0, output });

interface SetUp {
  env?: Record<string, string | undefined>;
  commands?: Record<string, CommandResult>;
  agentFiles?: string[];
  browse?: boolean;
}

/** Everything in order unless overridden. Commands are keyed by "binary arguments". */
function setUp(t: TestContext, options: SetUp = {}) {
  const projectRoot = tempDir(t);
  const homeDir = tempDir(t);
  mkdirSync(path.join(projectRoot, '.opencode', 'agent'), { recursive: true });
  for (const agent of options.agentFiles ?? AGENTS) writeFileSync(path.join(projectRoot, '.opencode', 'agent', `${agent}.md`), '');
  if (options.browse !== false) {
    const bin = path.join(homeDir, '.opencode', 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, 'browse'), '');
    chmodSync(path.join(bin, 'browse'), 0o755);
  }
  const ran: string[] = [];
  const commands: Record<string, CommandResult> = {
    'opencode --version': ok('opencode v2.3.2'),
    'opencode debug agents': ok(JSON.stringify([{ id: 'build' }, ...AGENTS.map((id) => ({ id }))])),
    'browse status': ok('Connected to Chrome'),
    ...options.commands,
  };
  const deps: PreflightDeps = {
    env: {
      WEB_PASSWORD: 'super-secret-web-pass',
      OPENCODE_BIN: '/x/opencode',
      OPENCODE_DRAFT_MODEL: 'p/vision',
      PATH: '/nonexistent',
      ...options.env,
    },
    projectRoot,
    homeDir,
    run: async (bin, args) => {
      const command = `${path.basename(bin)} ${args.join(' ')}`;
      ran.push(command);
      return commands[command] ?? { code: 1, output: 'unexpected command' };
    },
  };
  return { deps, ran };
}

async function check(t: TestContext, options: SetUp, name: string): Promise<CheckResult> {
  const results = await runPreflight(setUp(t, options).deps);
  const found = results.find((result) => result.name === name);
  assert.ok(found, `${name} in ${formatReport(results)}`);
  assert.doesNotMatch(formatReport(results), /super-secret-web-pass/);
  return found;
}

test('everything in order passes, without running a model', async (t) => {
  const { deps, ran } = setUp(t);
  const results = await runPreflight(deps);
  assert.deepEqual(results.map(({ status }) => status), Array(results.length).fill('pass'), formatReport(results));
  assert.equal(hasFailure(results), false);
  assert.match(formatReport(results), /PASS {2}opencode: opencode v2\.3\.2[\s\S]*Ready\. 6 passed, 0 warning\(s\), 0 failed/);
  assert.doesNotMatch(formatReport(results), /super-secret-web-pass/);
  assert.deepEqual(ran.sort(), ['browse status', 'opencode --version', 'opencode debug agents']);
});

test('warnings do not fail the check', async (t) => {
  const { deps } = setUp(t, { env: { OPENCODE_DRAFT_MODEL: '' }, browse: false });
  const results = await runPreflight(deps);
  assert.equal(hasFailure(results), false);
  assert.match(formatReport(results), /WARN {2}Draft model: OPENCODE_DRAFT_MODEL is not set[\s\S]*WARN {2}OpenCode Browse: `browse` is not installed[\s\S]*Ready, with warnings/);
});

test('preflight formats comma-separated draft model escalation lists', async (t) => {
  const result = await check(t, { env: { OPENCODE_DRAFT_MODEL: 'google/free, opencode/free, opencode/paid' } }, 'Draft model');
  assert.equal(result.status, 'pass');
  assert.equal(result.detail, 'google/free -> opencode/free -> opencode/paid');
});

test('Browse is found on the PATH or in ~/.opencode/bin, and must be connected', async (t) => {
  const bin = tempDir(t);
  writeFileSync(path.join(bin, 'browse'), '');
  assert.equal((await check(t, { browse: false, env: { PATH: bin } }, 'OpenCode Browse')).status, 'warn', 'not executable');
  chmodSync(path.join(bin, 'browse'), 0o755);
  assert.equal((await check(t, { browse: false, env: { PATH: bin } }, 'OpenCode Browse')).status, 'pass');

  for (const output of ['Chrome: not connected', 'Browser disconnected', 'No browser connected', '{"connected": false}', 'Service up\n0 browsers', 'extension is not yet paired']) {
    const result = await check(t, { commands: { 'browse status': ok(output) } }, 'OpenCode Browse');
    assert.equal(result.status, 'warn', output);
  }
  for (const output of ['Connected', 'browse 1.0.0 connected', '{"connected": true, "tabs": 0}', 'No errors. Chrome connected']) {
    assert.equal((await check(t, { commands: { 'browse status': ok(output) } }, 'OpenCode Browse')).status, 'pass', output);
  }
  const failed = await check(t, { commands: { 'browse status': { code: 1, output: 'no socket' } } }, 'OpenCode Browse');
  assert.equal(failed.status, 'warn');
  assert.match(failed.detail, /no socket/);
});

test('opencode has to run and be new enough', async (t) => {
  const missing = await check(t, { commands: { 'opencode --version': { code: null, output: '', problem: 'not found' } } }, 'opencode');
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /\/x\/opencode.*not found.*OPENCODE_BIN/);
  assert.equal((await check(t, { commands: { 'opencode --version': ok('1.4.0') } }, 'opencode')).status, 'warn');
});

test('agent files have to be there, and loaded if opencode says', async (t) => {
  const missing = await check(t, { agentFiles: ['crosslister-draft'] }, 'Agents');
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /crosslister-browser\.md/);
  const unloaded = await check(t, { commands: { 'opencode debug agents': ok('[{"id":"crosslister-draft"}]') } }, 'Agents');
  assert.equal(unloaded.status, 'warn');
  assert.match(unloaded.detail, /does not load crosslister-browser/);
  for (const answer of [ok('not json'), { code: 1, output: '' }]) {
    assert.equal((await check(t, { commands: { 'opencode debug agents': answer } }, 'Agents')).status, 'pass');
  }
});

test('a bad config fails but the other checks still run', async (t) => {
  const { deps } = setUp(t, { env: { WEB_PORT: '99999', PUBLISH_MODE: 'maybe' } });
  const results = await runPreflight(deps);
  assert.equal(hasFailure(results), true);
  const report = formatReport(results);
  assert.match(report, /FAIL {2}Config: [\s\S]*WEB_PORT[\s\S]*PUBLISH_MODE[\s\S]*PASS {2}opencode[\s\S]*Not ready/);
  assert.doesNotMatch(report, /super-secret-web-pass/);
});

test('the checks at startup stay local', async (t) => {
  const { deps } = setUp(t);
  const results = await localChecks(deps);
  assert.deepEqual(results.map(({ name }) => name), ['opencode', 'Agents', 'Draft model', 'OpenCode Browse']);
});

test('real commands run in the project without Web or Gmail secrets, and failures are reported', async (t) => {
  const { deps } = setUp(t);
  const bin = path.join(tempDir(t), 'opencode');
  writeFileSync(bin, '#!/bin/sh\n[ "$1" = --version ] && echo "v2.0.0 ${WEB_PASSWORD:-clean}" && exit 0\necho broken >&2\nexit 3\n');
  chmodSync(bin, 0o755);
  process.env['WEB_PASSWORD'] = 'web-secretvalue';
  t.after(() => delete process.env['WEB_PASSWORD']);
  const good = await localChecks({ ...deps, run: undefined, env: { ...deps.env, OPENCODE_BIN: bin } });
  assert.deepEqual(good[0], { name: 'opencode', status: 'pass', detail: 'v2.0.0 clean' });
  assert.match(good.at(-1)!.detail, /`browse status` failed/, 'an empty file is not a program');
  const absent = await localChecks({ ...deps, run: undefined, env: { ...deps.env, OPENCODE_BIN: `${bin}-absent` } });
  assert.equal(absent[0]!.status, 'fail');
  assert.match(absent[0]!.detail, /not found/);
});

test('preflight checks Gmail IMAP when configured, and redacts its password on failure', async (t) => {
  const { deps } = setUp(t, {
    env: { GMAIL_USER: 'seller@gmail.com', GMAIL_APP_PASSWORD: 'appsecretpassword', GMAIL_MAILBOX: 'crosslister-sold' },
  });
  const okResults = await runPreflight({ ...deps, gmail: async () => ({ uidValidity: 1, uidNext: 2 }) });
  const okGmail = okResults.find((result) => result.name === 'Gmail IMAP');
  assert.deepEqual(okGmail, { name: 'Gmail IMAP', status: 'pass', detail: 'seller@gmail.com (crosslister-sold)' });

  const failResults = await runPreflight({
    ...deps,
    gmail: async () => {
      throw new Error('login failed for appsecretpassword');
    },
  });
  const failGmail = failResults.find((result) => result.name === 'Gmail IMAP');
  assert.equal(failGmail?.status, 'fail');
  assert.match(failGmail!.detail, /\[redacted\]/);
  assert.doesNotMatch(failGmail!.detail, /appsecretpassword/);
});

test('preflight checks Web UI password posture', async (t) => {
  const { deps } = setUp(t, {
    env: {
      WEB_PASSWORD: '',
      WEB_PORT: '3000',
    },
  });
  const warnResults = await runPreflight(deps);
  assert.equal(hasFailure(warnResults), false);
  const webWarn = warnResults.find((result) => result.name === 'Web UI');
  assert.equal(webWarn?.status, 'warn');
  assert.match(webWarn!.detail, /no WEB_PASSWORD set/);

  const secureResults = await runPreflight({
    ...deps,
    env: { ...deps.env, WEB_PASSWORD: 'super-secret-web-pass' },
  });
  assert.equal(hasFailure(secureResults), false);
  const webPass = secureResults.find((result) => result.name === 'Web UI');
  assert.equal(webPass?.status, 'pass');
  assert.match(webPass?.detail ?? '', /password protected/);
  assert.doesNotMatch(formatReport(secureResults), /super-secret-web-pass/);
});

test('preflight checks eBay API when configured and redacts eBay secrets on failure', async (t) => {
  const { deps } = setUp(t, {
    env: {
      EBAY_CLIENT_ID: 'app-client-id',
      EBAY_CLIENT_SECRET: 'ebay-cert-secret',
      EBAY_REFRESH_TOKEN: 'ebay-refresh-secret',
      EBAY_DEV_ID: 'ebay-dev-secret',
    },
  });
  const okResults = await runPreflight({ ...deps, ebay: async () => ({ expiresInSeconds: 7200 }) });
  const okEbay = okResults.find((result) => result.name === 'eBay API');
  assert.deepEqual(okEbay, { name: 'eBay API', status: 'pass', detail: 'production (site 0)' });

  const failResults = await runPreflight({
    ...deps,
    ebay: async () => {
      throw new Error('bad creds ebay-cert-secret ebay-refresh-secret ebay-dev-secret');
    },
  });
  const failEbay = failResults.find((result) => result.name === 'eBay API');
  assert.equal(failEbay?.status, 'fail');
  assert.match(failEbay!.detail, /\[redacted\]/);
  assert.doesNotMatch(failEbay!.detail, /ebay-cert-secret|ebay-refresh-secret|ebay-dev-secret/);

  // Partial config still redacts raw EBAY_* secrets if they appear in errors
  const partial = setUp(t, {
    env: {
      EBAY_CLIENT_ID: 'only-id',
      EBAY_CLIENT_SECRET: 'raw-cert-secret',
    },
  });
  const partialResults = await runPreflight(partial.deps);
  assert.doesNotMatch(formatReport(partialResults), /raw-cert-secret/);
});
