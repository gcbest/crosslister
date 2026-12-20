import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { BROWSER_AGENT } from './browser.ts';
import { defaultOpencodeBin, loadConfig, PROJECT_ROOT } from './config.ts';
import type { Config, Env, GmailConfig, WebConfig } from './config.ts';
import { DRAFT_AGENT } from './draft.ts';
import { verifyGmailImap } from './gmail-imap.ts';
import { envWithoutSlack } from './opencode.ts';
import { SlackApi, SlackApiError } from './slack-api.ts';

export interface CheckResult {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface CommandResult {
  /** Null when it could not be started or did not finish; `problem` then says why. */
  code: number | null;
  output: string;
  problem?: string;
}

export type SlackCheckClient = Pick<SlackApi, 'authTest' | 'conversationsHistory'>;

export interface PreflightDeps {
  env?: Env;
  projectRoot?: string;
  homeDir?: string;
  run?: (bin: string, args: string[], cwd: string) => Promise<CommandResult>;
  slack?: (config: Config) => SlackCheckClient;
  gmail?: (config: GmailConfig) => Promise<unknown>;
}

const COMMAND_TIMEOUT_MS = 20_000;
const AGENTS = [DRAFT_AGENT, BROWSER_AGENT];
const NOT_CONNECTED =
  /(?:\b(?:not|never|isn't|no)|(?<![\w.])0)\s+(?:\w+\s+){0,2}(?:connected|connections?|paired|running|installed|browsers?|clients?)\b|\bdisconnected\b|\bconnected\b["']?\s*[:=]\s*["']?(?:false|no)\b/i;

/** Everything `--check` reports: configuration, this Mac, then Slack / Web / Gmail. */
export async function runPreflight(deps: PreflightDeps = {}): Promise<CheckResult[]> {
  let config: Config | undefined;
  const results: CheckResult[] = [];
  try {
    config = loadConfig(deps.env);
    const parts = [
      ...(config.slack ? [`channel ${config.slack.channelId}`] : []),
      ...(config.web ? [`web ${config.web.host}:${config.web.port}`] : []),
      `platforms ${config.platforms.join(', ')}`,
      `publish mode ${config.publishMode}`,
    ];
    results.push({
      name: 'Config',
      status: 'pass',
      detail: parts.join(', '),
    });
  } catch (error) {
    results.push({ name: 'Config', status: 'fail', detail: messageOf(error) });
  }
  results.push(...(await localChecks(deps)));
  if (!config) {
    results.push({ name: 'Slack', status: 'warn' as const, detail: 'not checked until the config is fixed' });
  } else {
    if (config.slack) results.push(...(await slackChecks(config, deps)));
    if (config.web) results.push(webCheck(config.web));
    if (config.gmail) results.push(await gmailCheck(config.gmail, deps));
  }
  const secrets = [config?.gmail?.appPassword, config?.web?.password].filter((value): value is string => Boolean(value));
  return results.map((result) => ({ ...result, detail: redact(result.detail, secrets) }));
}

/** Checks that need neither Slack nor a valid configuration. Never throws, and never runs a model. */
export async function localChecks(deps: PreflightDeps = {}): Promise<CheckResult[]> {
  const checks = await Promise.all([checkOpencode(deps), checkDraftModel(deps), checkBrowse(deps)]);
  return checks.flat();
}

export function hasFailure(results: CheckResult[]): boolean {
  return results.some(({ status }) => status === 'fail');
}

export function formatReport(results: CheckResult[]): string {
  const lines = results.map(({ name, status, detail }) => `${status.toUpperCase()}  ${name}: ${detail.replace(/\n/g, '\n      ')}`);
  const count = (status: CheckResult['status']) => results.filter((result) => result.status === status).length;
  const verdict = count('fail') > 0 ? 'Not ready.' : count('warn') > 0 ? 'Ready, with warnings.' : 'Ready.';
  return [...lines, '', `${verdict} ${count('pass')} passed, ${count('warn')} warning(s), ${count('fail')} failed.`].join('\n');
}

async function checkOpencode(deps: PreflightDeps): Promise<CheckResult[]> {
  const root = deps.projectRoot ?? PROJECT_ROOT;
  const run = deps.run ?? runCommand;
  const bin = (deps.env ?? process.env)['OPENCODE_BIN']?.trim() || defaultOpencodeBin();

  const version = await run(bin, ['--version'], root);
  const works = version.code === 0;
  const opencode: CheckResult = works
    ? { name: 'opencode', status: 'pass', detail: firstLine(version.output) || bin }
    : { name: 'opencode', status: 'fail', detail: `"${bin}" does not run (${failureOf(version)}). Install opencode or set OPENCODE_BIN.` };
  const major = /\bv?(\d+)\.\d+/.exec(version.output)?.[1];
  if (works && major && Number(major) < 2) {
    opencode.status = 'warn';
    opencode.detail += ' is too old, 2.x is needed';
  }

  const missing = AGENTS.map((agent) => `.opencode/agent/${agent}.md`).filter((file) => !existsSync(path.join(root, file)));
  if (missing.length > 0) return [opencode, { name: 'Agents', status: 'fail', detail: `missing ${missing.join(' and ')}` }];
  if (!works) return [opencode, { name: 'Agents', status: 'pass', detail: 'files present' }];
  const unloaded = unloadedAgents(await run(bin, ['debug', 'agents'], root));
  const agents: CheckResult =
    unloaded === null
      ? { name: 'Agents', status: 'pass', detail: 'files present (could not ask opencode whether it loads them)' }
      : unloaded.length > 0
        ? { name: 'Agents', status: 'warn', detail: `opencode does not load ${unloaded.join(' and ')}. Try "opencode service restart".` }
        : { name: 'Agents', status: 'pass', detail: AGENTS.join(', ') };
  return [opencode, agents];
}

/** Null when opencode's answer cannot be read. */
function unloadedAgents(result: CommandResult): string[] | null {
  if (result.code !== 0) return null;
  try {
    const listed = JSON.parse(result.output) as { id?: unknown }[];
    const ids = new Set(listed.map((agent) => agent?.id));
    return AGENTS.filter((agent) => !ids.has(agent));
  } catch {
    return null;
  }
}

async function checkDraftModel(deps: PreflightDeps): Promise<CheckResult> {
  const model = (deps.env ?? process.env)['OPENCODE_DRAFT_MODEL']?.trim();
  return model
    ? { name: 'Draft model', status: 'pass', detail: model }
    : {
        name: 'Draft model',
        status: 'warn',
        detail: "OPENCODE_DRAFT_MODEL is not set, and opencode's default model may not accept images. Pick one from `opencode models`.",
      };
}

async function checkBrowse(deps: PreflightDeps): Promise<CheckResult> {
  const name = 'OpenCode Browse';
  const bin = findBrowse(deps);
  if (!bin) return { name, status: 'warn', detail: '`browse` is not installed, so nothing can be listed or checked. See Setup in README.md.' };
  const result = await (deps.run ?? runCommand)(bin, ['status'], deps.projectRoot ?? PROJECT_ROOT);
  if (result.code !== 0) return { name, status: 'warn', detail: `\`browse status\` failed (${failureOf(result)}). Is Chrome open and paired?` };
  const problem = result.output.split('\n').find((line) => NOT_CONNECTED.test(line));
  if (problem) {
    return { name, status: 'warn', detail: `Chrome is not connected (${firstLine(problem)}). Open Chrome and run \`browse status\`.` };
  }
  return { name, status: 'pass', detail: firstLine(result.output) || 'connected' };
}

function findBrowse({ env = process.env, homeDir = homedir() }: PreflightDeps): string | undefined {
  const folders = [...(env['PATH'] ?? '').split(path.delimiter).filter(Boolean), path.join(homeDir, '.opencode', 'bin')];
  return folders.map((folder) => path.join(folder, 'browse')).find(isExecutable);
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

async function slackChecks(config: Config, deps: PreflightDeps): Promise<CheckResult[]> {
  const slack = deps.slack?.(config) ?? new SlackApi(config.slackBotToken);
  try {
    await slack.authTest();
  } catch (error) {
    return [{ name: 'Slack login', status: 'fail', detail: `${messageOf(error)}. Check SLACK_BOT_TOKEN.` }];
  }
  const login: CheckResult = { name: 'Slack login', status: 'pass', detail: 'bot token works' };
  try {
    await slack.conversationsHistory(config.slackChannelId, undefined, 1);
    return [login, { name: 'Slack channel', status: 'pass', detail: `can read ${config.slackChannelId}` }];
  } catch (error) {
    const code = error instanceof SlackApiError ? error.code : '';
    const advice =
      code === 'not_in_channel' || code === 'channel_not_found'
        ? ' Check SLACK_CHANNEL_ID and run "/invite @crosslister" in the channel.'
        : code === 'missing_scope'
          ? ' Reinstall the Slack app from slack-manifest.yaml.'
          : '';
    return [login, { name: 'Slack channel', status: 'fail', detail: `${messageOf(error)}.${advice}` }];
  }
}

function webCheck(web: WebConfig): CheckResult {
  const localOnly = web.host === '127.0.0.1' || web.host === 'localhost' || web.host === '::1';
  if (!web.password && !localOnly) {
    return {
      name: 'Web UI',
      status: 'warn',
      detail: `${web.host}:${web.port} with no WEB_PASSWORD set (set WEB_PASSWORD before exposing via cloudflared or untrusted Wi-Fi)`,
    };
  }
  return {
    name: 'Web UI',
    status: 'pass',
    detail: `${web.host}:${web.port} (${web.password ? 'password protected' : 'loopback only'})`,
  };
}

async function gmailCheck(gmail: GmailConfig, deps: PreflightDeps): Promise<CheckResult> {
  const verify = deps.gmail ?? ((cfg: GmailConfig) => verifyGmailImap(cfg));
  try {
    await verify(gmail);
    return { name: 'Gmail IMAP', status: 'pass', detail: `${gmail.user} (${gmail.mailbox})` };
  } catch (error) {
    return {
      name: 'Gmail IMAP',
      status: 'fail',
      detail: `${messageOf(error)}. Check GMAIL_USER, GMAIL_APP_PASSWORD and GMAIL_MAILBOX.`,
    };
  }
}

async function runCommand(bin: string, args: string[], cwd: string): Promise<CommandResult> {
  const options = { cwd, env: envWithoutSlack(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
  try {
    return await new Promise((resolve) => {
      const child = execFile(bin, args, options, (error, stdout, stderr) => {
        const output = `${stdout}${error ? stderr : ''}`.trim();
        if (!error) resolve({ code: 0, output });
        else if (typeof error.code === 'number') resolve({ code: error.code, output });
        else resolve({ code: null, output, problem: error.killed ? 'it timed out' : error.code === 'ENOENT' ? 'not found' : error.message });
      });
      child.stdin?.end();
    });
  } catch (error) {
    return { code: null, output: '', problem: messageOf(error) }; // not a program, for one
  }
}

function failureOf(result: CommandResult): string {
  return result.problem ?? (firstLine(result.output) || `exit code ${result.code}`);
}

function firstLine(text: string): string {
  return (text.split('\n').find((line) => line.trim()) ?? '').trim().slice(0, 200);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Errors about a malformed header quote it, token and all. */
function redact(text: string, secrets: string[] = []): string {
  let out = text.replace(/\bx(?:ox[a-z]|app)-[^\s)]{4,}/g, '[redacted]');
  for (const secret of secrets) if (secret.length >= 4) out = out.replaceAll(secret, '[redacted]');
  return out;
}
