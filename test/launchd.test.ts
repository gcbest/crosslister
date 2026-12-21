import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { PROJECT_ROOT } from '../src/config.ts';
import { tempDir } from './helpers.ts';

/** The script in a copy of the repo, with a home folder and a launchctl of its own. */
function setUp(t: TestContext) {
  const root = tempDir(t);
  const repo = path.join(root, 'my repo & co');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  for (const folder of [path.join(repo, 'scripts'), home, bin]) mkdirSync(folder, { recursive: true });
  copyFileSync(path.join(PROJECT_ROOT, 'scripts', 'launchd.sh'), path.join(repo, 'scripts', 'launchd.sh'));
  const state = path.join(root, 'loaded');
  const calls = path.join(root, 'calls');
  writeFileSync(
    path.join(bin, 'launchctl'),
    `#!/bin/sh
echo "$*" >> '${calls}'
case "$1" in
  print) [ -f '${state}' ] && printf '\\tstate = running\\n\\tpid = 42\\n' ;;
  bootstrap) touch '${state}' ;;
  bootout) rm '${state}' ;;
esac
`,
  );
  chmodSync(path.join(bin, 'launchctl'), 0o755);
  const run = (...args: string[]) =>
    spawnSync(path.join(repo, 'scripts', 'launchd.sh'), args, {
      encoding: 'utf8',
      env: { HOME: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
    });
  return { repo, home, run, plist: path.join(home, 'Library/LaunchAgents/com.slack-crosslister.plist'), calls: () => readFileSync(calls, 'utf8').trim().split('\n') };
}

test('launchd install, status and uninstall', { skip: process.platform !== 'darwin' && 'macOS only' }, (t) => {
  const { repo, home, run, plist, calls } = setUp(t);
  assert.equal(run('status').status, 1);
  const installed = run('install');
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stderr, /\.env does not exist/);
  const value = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }));
  const [node, script] = value.ProgramArguments;
  assert.ok(path.isAbsolute(node) && existsSync(node));
  assert.equal(script, 'src/index.ts');
  assert.equal(value.Label, 'com.slack-crosslister');
  assert.equal(value.WorkingDirectory, repo);
  assert.equal(value.EnvironmentVariables.PATH, `${home}/.opencode/bin:${home}/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`);
  assert.equal(value.RunAtLoad, true);
  assert.deepEqual(value.KeepAlive, { SuccessfulExit: false });
  assert.equal(value.StandardOutPath, path.join(repo, 'data', 'app.log'));
  assert.equal(value.StandardErrorPath, value.StandardOutPath);
  const domain = `gui/${process.getuid!()}`;
  assert.ok(calls().includes(`bootstrap ${domain} ${plist}`));

  const status = run('status');
  assert.equal(status.status, 0);
  assert.match(status.stdout, /pid = 42/);

  assert.equal(run('install').status, 0, 'installing again replaces it');
  assert.ok(calls().includes(`bootout ${domain}/com.slack-crosslister`));
  assert.equal(run('uninstall').status, 0);
  assert.equal(existsSync(plist), false);
  assert.equal(run('uninstall').status, 0);
  assert.equal(run('status').status, 1);
});

test('launchd.sh explains itself', { skip: process.platform !== 'darwin' && 'macOS only' }, (t) => {
  const { run } = setUp(t);
  for (const args of [[], ['start']]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /install \| uninstall \| status/);
  }
});
