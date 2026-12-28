import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { buildArgs, EventCollector, OpencodeCli, OpencodeError, OpencodeShutdownError, OpencodeTimeoutError } from '../src/opencode.ts';
import { tempDir } from './helpers.ts';

const request = { prompt: '--hi "there"', agent: 'a', title: 't', timeoutMs: 5000 };
const event = (value: unknown) => `${JSON.stringify(value)}\n`;
const text = (value: string) => event({ type: 'text', part: { type: 'text', text: value } });
const tool = (name: string, status: string) => event({ type: 'tool_use', part: { tool: name, state: { status } } });

function collect(output: string) {
  const events = new EventCollector();
  for (let i = 0; i < output.length; i += 7) events.push(output.slice(i, i + 7)); // split mid-line on purpose
  return events.end();
}

function script(t: TestContext, body: string) {
  const directory = tempDir(t);
  const bin = path.join(directory, 'opencode');
  writeFileSync(bin, `#!${process.execPath}\n${body}`);
  chmodSync(bin, 0o755);
  return { cli: new OpencodeCli(bin, directory, () => {}, 200), directory };
}

test('builds the verified command line, with the prompt after --', () => {
  assert.deepEqual(buildArgs({ ...request, model: 'p/m', files: ['/a.jpg', '/b.jpg'] }), [
    'run', '--format', 'json', '--archived', '--title', 't', '--agent', 'a', '--model', 'p/m', '--file', '/a.jpg', '--file', '/b.jpg', '--', '--hi "there"',
  ]);
});

test('collects the last step text and completed tools from NDJSON', () => {
  const result = collect(
    event({ type: 'step_start' }) + text('thinking') + tool('browse_navigate', 'completed') + tool('browse_eval', 'error') +
      'not json\n' + event({ type: 'step_start' }) + text('part 1') + text('part 2').trimEnd(),
  );
  assert.equal(result.text, 'part 1\npart 2');
  assert.deepEqual(result.completedTools, ['browse_navigate']);
  assert.equal(result.error, '');
});

test('reports error events unless the run recovered', () => {
  const error = event({ type: 'error', error: { type: 'x', message: 'Model unavailable' } });
  assert.equal(collect(error).error, 'Model unavailable');
  assert.equal(collect(error + text('fine')).error, '');
});

test('runs the binary in its directory without Gmail, alert, eBay, or Web secrets', async (t) => {
  const { cli, directory } = script(
    t,
    `const fs = require('fs'); fs.writeFileSync('seen.json', JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env), cwd: process.cwd() }));
     console.log(JSON.stringify({ type: 'text', part: { text: 'ok' } }));`,
  );
  process.env['GMAIL_APP_PASSWORD'] = 'gmail-secret';
  process.env['WEB_PASSWORD'] = 'web-secret';
  process.env['ALERT_WEBHOOK_TOKEN'] = 'alert-secret';
  process.env['EBAY_CLIENT_ID'] = 'ebay-client-id';
  process.env['EBAY_CLIENT_SECRET'] = 'ebay-client-secret';
  process.env['EBAY_REFRESH_TOKEN'] = 'ebay-refresh-token';
  process.env['EBAY_DEV_ID'] = 'ebay-dev-id';
  t.after(() => {
    delete process.env['GMAIL_APP_PASSWORD'];
    delete process.env['WEB_PASSWORD'];
    delete process.env['ALERT_WEBHOOK_TOKEN'];
    delete process.env['EBAY_CLIENT_ID'];
    delete process.env['EBAY_CLIENT_SECRET'];
    delete process.env['EBAY_REFRESH_TOKEN'];
    delete process.env['EBAY_DEV_ID'];
  });
  assert.equal((await cli.run(request)).text, 'ok');
  const seen = JSON.parse(readFileSync(path.join(directory, 'seen.json'), 'utf8'));
  assert.equal(seen.args.at(-1), '--hi "there"');
  assert.equal(seen.env.includes('GMAIL_APP_PASSWORD'), false);
  assert.equal(seen.env.includes('WEB_PASSWORD'), false);
  assert.equal(seen.env.includes('ALERT_WEBHOOK_TOKEN'), false);
  assert.equal(seen.env.includes('EBAY_CLIENT_ID'), false);
  assert.equal(seen.env.includes('EBAY_CLIENT_SECRET'), false);
  assert.equal(seen.env.includes('EBAY_REFRESH_TOKEN'), false);
  assert.equal(seen.env.includes('EBAY_DEV_ID'), false);
});

test('surfaces error events, exit codes, missing binaries and empty output', async (t) => {
  const failing = script(t, `console.log(JSON.stringify({ type: 'error', error: { message: 'Free usage limit reached' } })); process.exit(1);`);
  await assert.rejects(failing.cli.run(request), /Free usage limit/);
  await assert.rejects(script(t, `console.error('boom'); process.exit(3);`).cli.run(request), /code 3: boom/);
  await assert.rejects(script(t, '').cli.run(request), /no text/);
  await assert.rejects(new OpencodeCli('/nope/opencode', '/').run(request), /not found.*OPENCODE_BIN/);
});

test('times out with SIGTERM so opencode can abort its session', async (t) => {
  const { cli, directory } = script(t, `process.on('SIGTERM', () => { require('fs').writeFileSync('term', ''); process.exit(143); }); setInterval(() => {}, 1000);`);
  await assert.rejects(cli.run({ ...request, timeoutMs: 400 }), OpencodeTimeoutError);
  assert.ok(existsSync(path.join(directory, 'term')));
});

test('force-kills a process that ignores SIGTERM', async (t) => {
  const { cli } = script(t, `process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`);
  await assert.rejects(cli.run({ ...request, timeoutMs: 300 }), OpencodeTimeoutError);
});

test('stop() aborts running processes', async (t) => {
  const { cli } = script(t, 'setInterval(() => {}, 1000);');
  const run = cli.run(request);
  setTimeout(() => cli.stop(), 100);
  await assert.rejects(run, (error: Error) => error instanceof OpencodeShutdownError && /shutting down/.test(error.message));
});

test('failures carry the tools that completed before them', async (t) => {
  const steps = `console.log(JSON.stringify({ type: 'tool_use', part: { tool: 'browse_click', state: { status: 'completed' } } }));`;
  await assert.rejects(script(t, `${steps} process.exit(2);`).cli.run(request), (error: Error) => {
    assert.ok(error instanceof OpencodeError);
    assert.deepEqual(error.completedTools, ['browse_click']);
    return true;
  });
  const { cli } = script(t, `${steps} setInterval(() => {}, 1000);`);
  const run = cli.run(request);
  setTimeout(() => cli.stop(), 150);
  await assert.rejects(run, (error: Error) => error instanceof OpencodeShutdownError && error.completedTools.includes('browse_click'));
  await assert.rejects(script(t, `${steps} setInterval(() => {}, 1000);`).cli.run({ ...request, timeoutMs: 300 }), (error: Error) =>
    error instanceof OpencodeTimeoutError && error.completedTools.includes('browse_click'));
  await assert.rejects(new OpencodeCli('/nope/opencode', '/').run(request), (error: Error) =>
    error instanceof OpencodeError && error.completedTools.length === 0);
});
