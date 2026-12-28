import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { BROWSER_AGENT } from './browser.ts';
import { defaultOpencodeBin, loadConfig, parseModelList, PROJECT_ROOT } from './config.ts';
import type { Config, EbayApiConfig, Env, GmailConfig, WebConfig } from './config.ts';
import { DRAFT_AGENT } from './draft.ts';
import { EbayApiClient } from './ebay-api.ts';
import { DEFAULT_GEMINI_DECISIONS_MODEL, resolveGeminiDecisionsApiKey } from './gemini-decisions.ts';
import { verifyGmailImap } from './gmail-imap.ts';
import { sanitizedEnv } from './opencode.ts';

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

export interface PreflightDeps {
  env?: Env;
  projectRoot?: string;
  homeDir?: string;
  run?: (bin: string, args: string[], cwd: string) => Promise<CommandResult>;
  gmail?: (config: GmailConfig) => Promise<unknown>;
  ebay?: (config: EbayApiConfig) => Promise<unknown>;
}

const COMMAND_TIMEOUT_MS = 20_000;
const AGENTS = [DRAFT_AGENT, BROWSER_AGENT];
const NOT_CONNECTED =
  /(?:\b(?:not|never|isn't|no)|(?<![\w.])0)\s+(?:\w+\s+){0,2}(?:connected|connections?|paired|running|installed|browsers?|clients?)\b|\bdisconnected\b|\bconnected\b["']?\s*[:=]\s*["']?(?:false|no)\b/i;

/** Everything `--check` reports: configuration, this Mac, then Web UI and Gmail. */
export async function runPreflight(deps: PreflightDeps = {}): Promise<CheckResult[]> {
  let config: Config | undefined;
  const results: CheckResult[] = [];
  try {
    config = loadConfig(deps.env);
    const parts = [
      `web ${config.web.host}:${config.web.port}`,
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
  if (config) {
    results.push(webCheck(config.web));
    if (config.ebayApi) results.push(await ebayApiCheck(config.ebayApi, deps));
    if (config.gmail) results.push(await gmailCheck(config.gmail, deps));
  }
  const rawEnv = deps.env ?? process.env;
  const secrets = [
    config?.gmail?.appPassword,
    config?.web.password,
    config?.alerts.webhook?.token,
    config?.geminiDecisions.apiKey,
    config?.ebayApi?.clientSecret,
    config?.ebayApi?.refreshToken,
    config?.ebayApi?.devId,
    rawEnv['EBAY_CLIENT_SECRET']?.trim(),
    rawEnv['EBAY_REFRESH_TOKEN']?.trim(),
    rawEnv['EBAY_DEV_ID']?.trim(),
  ].filter((value): value is string => Boolean(value));
  return results.map((result) => ({ ...result, detail: redact(result.detail, secrets) }));
}

/** Checks that need neither network services nor a valid configuration. Never throws, and never runs a model. */
export async function localChecks(deps: PreflightDeps = {}): Promise<CheckResult[]> {
  const checks = await Promise.all([
    checkOpencode(deps),
    checkDraftModel(deps),
    checkBrowserModel(deps),
    checkGeminiDecisions(deps),
    checkBrowse(deps),
  ]);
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
  const models = parseModelList((deps.env ?? process.env)['OPENCODE_DRAFT_MODEL'] ?? '');
  return models.length > 0
    ? { name: 'Draft model', status: 'pass', detail: models.join(' -> ') }
    : {
        name: 'Draft model',
        status: 'warn',
        detail: "OPENCODE_DRAFT_MODEL is not set, and opencode's default model may not accept images. Pick one from `opencode models`.",
      };
}

async function checkBrowserModel(deps: PreflightDeps): Promise<CheckResult[]> {
  const models = parseModelList((deps.env ?? process.env)['OPENCODE_BROWSER_MODEL'] ?? '');
  return models.length > 0 ? [{ name: 'Browser model', status: 'pass', detail: models.join(' -> ') }] : [];
}

async function checkGeminiDecisions(deps: PreflightDeps): Promise<CheckResult[]> {
  const env = deps.env ?? process.env;
  const rawEnabled = (env['GEMINI_DECISIONS_ENABLED'] ?? '').trim().toLowerCase();
  const model = (env['GEMINI_DECISIONS_MODEL'] ?? '').trim() || DEFAULT_GEMINI_DECISIONS_MODEL;
  if (rawEnabled === 'false') {
    return [{ name: 'Gemini Decisions', status: 'pass', detail: 'disabled (GEMINI_DECISIONS_ENABLED=false)' }];
  }
  const resolved = resolveGeminiDecisionsApiKey(env, deps.homeDir ?? homedir());
  if (!resolved) {
    if (rawEnabled === 'true') {
      return [
        {
          name: 'Gemini Decisions',
          status: 'warn',
          detail: 'GEMINI_DECISIONS_ENABLED=true but no API key found; set GEMINI_DECISIONS_API_KEY (Google AI Studio free-tier key)',
        },
      ];
    }
    return [];
  }
  const tierHint =
    resolved.source === 'opencode-auth'
      ? ' (from OpenCode Google auth; set GEMINI_DECISIONS_API_KEY to pin a dedicated free-tier AI Studio key)'
      : ` (from ${resolved.source})`;
  return [{ name: 'Gemini Decisions', status: 'pass', detail: `${model}${tierHint}` }];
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
  const folders = [
    ...(env['PATH'] ?? '').split(path.delimiter).filter(Boolean),
    path.join(homeDir, '.opencode', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
  ];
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

function webCheck(web: WebConfig): CheckResult {
  if (web.tls) {
    const missing = [web.tls.certFile, web.tls.keyFile].filter((file) => !existsSync(file));
    if (missing.length > 0) {
      return {
        name: 'Web UI',
        status: 'fail',
        detail: `TLS file missing: ${missing.join(', ')}`,
      };
    }
  }
  const localOnly = web.host === '127.0.0.1' || web.host === 'localhost' || web.host === '::1';
  const tlsLabel = web.tls ? `, HTTPS${web.tls.host ? ` (${web.tls.host})` : ''}` : '';
  if (!web.password && !localOnly) {
    return {
      name: 'Web UI',
      status: 'warn',
      detail: `${web.host}:${web.port}${tlsLabel} with no WEB_PASSWORD set (set WEB_PASSWORD before exposing via cloudflared or untrusted Wi-Fi)`,
    };
  }
  return {
    name: 'Web UI',
    status: 'pass',
    detail: `${web.host}:${web.port}${tlsLabel} (${web.password ? 'password protected' : 'loopback only'})`,
  };
}

async function ebayApiCheck(ebay: EbayApiConfig, deps: PreflightDeps): Promise<CheckResult> {
  const verify = deps.ebay ?? ((cfg: EbayApiConfig) => new EbayApiClient(cfg).verifyCredentials());
  try {
    await verify(ebay);
    return { name: 'eBay API', status: 'pass', detail: `${ebay.environment} (site ${ebay.siteId})` };
  } catch (error) {
    return {
      name: 'eBay API',
      status: 'fail',
      detail: `${messageOf(error)}. Check EBAY_CLIENT_ID, EBAY_CLIENT_SECRET, and EBAY_REFRESH_TOKEN.`,
    };
  }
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
  const options = { cwd, env: sanitizedEnv(), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 };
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

/** Ensures configured secrets never leak into preflight output. */
function redact(text: string, secrets: string[] = []): string {
  let out = text;
  for (const secret of secrets) if (secret.length >= 4) out = out.replaceAll(secret, '[redacted]');
  return out;
}
