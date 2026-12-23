import {
  computeBrowseNavTimeouts,
  findBrowseBin,
  formatCommandFailure,
  parseJsonStdout,
  runBrowseCommand,
} from './ebay-comp.ts';
import type { BrowseCommandRunner } from './ebay-comp.ts';
import type { Logger } from './types.ts';

const DEFAULT_CALL_TIMEOUT_MS = 25_000;
const CLOSE_TIMEOUT_MS = 10_000;

export interface SnapshotNode {
  indent: number;
  role: string;
  name: string;
  ref?: string;
  checked?: boolean;
  disabled: boolean;
  expanded?: boolean;
  readonly: boolean;
  value?: string;
  raw: string;
}

export interface BrowseNavigateResult {
  tab: number | string;
  url: string;
  title: string;
  raw: Record<string, unknown>;
}

export interface BrowseTabInfo {
  tab: number | string;
  url: string;
  title: string;
  group?: string;
  opener?: number | string;
  lent?: boolean;
  busy?: boolean;
  handoff?: unknown;
  keepOpen?: boolean;
}

export interface BrowserTabManager {
  listTabs(timeoutMs?: number): Promise<BrowseTabInfo[]>;
  closeTab(tab: number | string): Promise<boolean>;
  closeTabs(tabs: readonly (number | string)[]): Promise<boolean>;
  closeGroup(group: string): Promise<boolean>;
}

export class BrowseCliError extends Error {
  readonly disconnected: boolean;
  constructor(message: string, disconnected = false) {
    super(message);
    this.name = 'BrowseCliError';
    this.disconnected = disconnected;
  }
}

export interface BrowseClientOptions {
  bin?: string;
  run?: BrowseCommandRunner;
  defaultTimeoutMs?: number;
  log?: Logger;
}

export interface BrowseSnapshotOptions {
  within?: string;
  find?: string;
  context?: number;
  maxItems?: number;
  interactive?: boolean;
  compact?: boolean;
  depth?: number;
  mode?: 'compact' | 'aria';
}

export class BrowseClient implements BrowserTabManager {
  readonly #bin: string;
  readonly #run: BrowseCommandRunner;
  readonly #defaultTimeoutMs: number;
  readonly #log?: Logger;

  constructor(options: BrowseClientOptions = {}) {
    const bin = options.bin ?? findBrowseBin();
    if (!bin) throw new BrowseCliError('`browse` CLI is not installed', true);
    this.#bin = bin;
    this.#run = options.run ?? runBrowseCommand;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.#log = options.log;
  }

  async #exec(command: string, payload: Record<string, unknown>, timeoutMs = this.#defaultTimeoutMs): Promise<string> {
    const res = await this.#run(this.#bin, [command, '--json', JSON.stringify(payload)], timeoutMs);
    if (res.code !== 0) {
      const detail = formatCommandFailure(res);
      const disconnected = /not connected|no browser|disconnected|not paired|not installed|not found/i.test(detail);
      throw new BrowseCliError(`browse ${command} failed: ${detail}`, disconnected);
    }
    return res.stdout;
  }

  async navigate(
    payload: {
      url: string;
      tab?: number | string;
      group?: string;
      allowedOrigins?: readonly string[];
      keepOpen?: boolean;
      timeout?: number;
      waitUntil?: 'load' | 'settle' | 'commit';
    },
    timeoutMs?: number,
  ): Promise<BrowseNavigateResult> {
    let browseTimeoutMs: number;
    let procTimeoutMs: number;
    if (payload.timeout !== undefined) {
      browseTimeoutMs = payload.timeout;
      procTimeoutMs = timeoutMs ?? Math.max(this.#defaultTimeoutMs, browseTimeoutMs + 10_000);
    } else if (timeoutMs !== undefined) {
      ({ browseTimeoutMs, procTimeoutMs } = computeBrowseNavTimeouts(timeoutMs));
    } else {
      browseTimeoutMs = 25_000;
      procTimeoutMs = 35_000;
    }
    const stdout = await this.#exec('navigate', { ...payload, timeout: browseTimeoutMs }, procTimeoutMs);
    const parsed = parseJsonStdout(stdout) ?? {};
    const tab = payload.tab ?? (parsed['tab'] as number | string | undefined);
    if (typeof tab !== 'number' && typeof tab !== 'string') {
      throw new BrowseCliError('browse navigate did not return a tab id');
    }
    return {
      tab,
      url: typeof parsed['url'] === 'string' ? parsed['url'] : payload.url,
      title: typeof parsed['title'] === 'string' ? parsed['title'] : '',
      raw: parsed,
    };
  }

  async snapshot(
    tab: number | string,
    opts: BrowseSnapshotOptions = {},
    timeoutMs?: number,
  ): Promise<string> {
    const payload = { tab, ...opts, maxItems: opts.maxItems ?? 200 };
    const stdout = await this.#exec('snapshot', payload, timeoutMs);
    // `browse snapshot` usually prints raw outline text; unwrap JSON if wrapped.
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{')) {
      const parsed = parseJsonStdout(trimmed);
      if (parsed && typeof parsed['snapshot'] === 'string') return parsed['snapshot'];
      if (parsed && typeof parsed['text'] === 'string') return parsed['text'];
    }
    return stdout;
  }

  async eval<T = unknown>(tab: number | string, expression: string, timeoutMs?: number): Promise<T> {
    const stdout = await this.#exec('eval', { tab, expression }, timeoutMs);
    const parsed = parseJsonStdout(stdout);
    if (parsed && 'value' in parsed) return parsed['value'] as T;
    return parsed as T;
  }

  async click(
    tab: number | string,
    target: { ref?: string; selector?: string },
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const stdout = await this.#exec('click', { tab, ...target }, timeoutMs);
    return parseJsonStdout(stdout) ?? {};
  }

  async fill(
    tab: number | string,
    target:
      | { ref: string; value: string }
      | { selector: string; value: string }
      | { fields: readonly { ref?: string; selector?: string; value: string }[] },
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const stdout = await this.#exec('fill', { tab, ...target }, timeoutMs);
    return parseJsonStdout(stdout) ?? {};
  }

  async type(
    tab: number | string,
    target: { text: string; ref?: string; selector?: string },
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const stdout = await this.#exec('type', { tab, ...target }, timeoutMs);
    return parseJsonStdout(stdout) ?? {};
  }

  async press(
    tab: number | string,
    target: { key: string; ref?: string; selector?: string },
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const stdout = await this.#exec('press', { tab, ...target }, timeoutMs);
    return parseJsonStdout(stdout) ?? {};
  }

  async upload(
    tab: number | string,
    target: { files: readonly string[]; ref?: string; selector?: string; timeout?: number },
    timeoutMs = 45_000,
  ): Promise<Record<string, unknown>> {
    const stdout = await this.#exec('upload', { tab, ...target }, timeoutMs);
    return parseJsonStdout(stdout) ?? {};
  }

  async waitFor(
    tab: number | string,
    opts: { ms?: number; text?: string; textGone?: string; url?: string; load?: string; timeout?: number },
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const execTimeoutMs =
      timeoutMs ?? (opts.timeout !== undefined ? Math.max(this.#defaultTimeoutMs, opts.timeout + 5_000) : undefined);
    const stdout = await this.#exec('wait_for', { tab, ...opts }, execTimeoutMs);
    return parseJsonStdout(stdout) ?? {};
  }

  async listTabs(timeoutMs = CLOSE_TIMEOUT_MS): Promise<BrowseTabInfo[]> {
    const stdout = await this.#exec('tabs', { action: 'list' }, timeoutMs);
    const parsed = parseJsonStdout(stdout);
    const raw = parsed?.['tabs'];
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
      .map((entry): BrowseTabInfo => {
        const info: BrowseTabInfo = {
          tab: entry['tab'] as number | string,
          url: typeof entry['url'] === 'string' ? entry['url'] : '',
          title: typeof entry['title'] === 'string' ? entry['title'] : '',
        };
        if (typeof entry['group'] === 'string') info.group = entry['group'];
        if (typeof entry['opener'] === 'number' || typeof entry['opener'] === 'string') info.opener = entry['opener'];
        if (typeof entry['lent'] === 'boolean') info.lent = entry['lent'];
        if (typeof entry['busy'] === 'boolean') info.busy = entry['busy'];
        if (entry['handoff'] !== undefined && entry['handoff'] !== null && entry['handoff'] !== false) {
          info.handoff = entry['handoff'];
        }
        if (typeof entry['keepOpen'] === 'boolean') info.keepOpen = entry['keepOpen'];
        return info;
      })
      .filter((entry) => typeof entry.tab === 'number' || typeof entry.tab === 'string');
  }

  async #close(payload: Record<string, unknown>, label: string): Promise<boolean> {
    try {
      const res = await this.#run(this.#bin, ['tabs', '--json', JSON.stringify(payload)], CLOSE_TIMEOUT_MS);
      if (res.code !== 0) {
        this.#log?.(`browse: failed to close ${label}: ${formatCommandFailure(res)}`);
        return false;
      }
      return true;
    } catch (error) {
      this.#log?.(`browse: failed to close ${label}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async closeTab(tab: number | string): Promise<boolean> {
    return this.#close({ action: 'close', tab }, `tab ${String(tab)}`);
  }

  async closeTabs(tabs: readonly (number | string)[]): Promise<boolean> {
    if (tabs.length === 0) return true;
    if (tabs.length === 1) return this.closeTab(tabs[0]!);
    return this.#close({ action: 'close', tabs }, `tabs [${tabs.map(String).join(', ')}]`);
  }

  async closeGroup(group: string): Promise<boolean> {
    return this.#close({ action: 'close', group }, `group ${group}`);
  }
}

/**
 * Selects agent tabs created by a single job run that are safe to close:
 * - Never touches lent, busy, or handoff tabs.
 * - Matches tabs carrying the run's unique `group`.
 * - When `beforeTabIds` is available, also catches newly opened tabs on `hostPattern`
 *   (or ungrouped `about:blank` tabs) even if the agent ignored the requested group.
 * - Transitively includes popup/child tabs opened via `opener` from any selected tab.
 */
export function selectRunTabsToClose(
  afterTabs: readonly BrowseTabInfo[],
  beforeTabIds: ReadonlySet<string> | undefined,
  options: { group?: string; hostPattern?: RegExp },
): (number | string)[] {
  const eligible = afterTabs.filter((t) => t.lent !== true && t.busy !== true && !t.handoff);
  const toClose = new Set<string>();

  for (const t of eligible) {
    const id = String(t.tab);
    if (options.group && t.group === options.group) {
      toClose.add(id);
      continue;
    }
    if (beforeTabIds !== undefined && !beforeTabIds.has(id)) {
      if (!t.url || t.url === 'about:blank') {
        if (!t.group) toClose.add(id);
        continue;
      }
      if (options.hostPattern) {
        try {
          const parsed = new URL(t.url);
          if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && options.hostPattern.test(parsed.hostname.toLowerCase())) {
            toClose.add(id);
          }
        } catch {
          // Ignore unparseable URLs.
        }
      }
    }
  }

  let added = true;
  while (added) {
    added = false;
    for (const t of eligible) {
      const id = String(t.tab);
      if (toClose.has(id)) continue;
      if (t.opener !== undefined && toClose.has(String(t.opener))) {
        toClose.add(id);
        added = true;
      }
    }
  }

  return eligible.filter((t) => toClose.has(String(t.tab))).map((t) => t.tab);
}

/**
 * Parses `browse snapshot` accessibility lines such as:
 *   - button "Save draft" [ref=e18]
 *   - radio "Good Gently used." [ref=e8 unchecked]
 *   - textbox "SelectShipping" [ref=e14 readonly value="USPS Ground Advantage"]
 */
export function parseSnapshot(text: string): SnapshotNode[] {
  const nodes: SnapshotNode[] = [];
  for (const line of text.split(/\r?\n/)) {
    const lineMatch = /^(\s*)-\s+([a-zA-Z0-9_-]+)(?:\s+"((?:\\.|[^"\\])*)")?(.*)$/.exec(line);
    if (!lineMatch) continue;
    const indent = lineMatch[1]!.length;
    const role = lineMatch[2]!.toLowerCase();
    const name = (lineMatch[3] ?? '').replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    const rest = lineMatch[4] ?? '';

    const bracketChunks = [...rest.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]!).join(' ');
    const ref = /\bref=([A-Za-z0-9_-]+)/.exec(bracketChunks)?.[1];
    const valueMatch = /\bvalue="((?:\\.|[^"\\])*)"/.exec(bracketChunks);
    const value = valueMatch ? valueMatch[1]!.replace(/\\"/g, '"') : undefined;
    const disabled = /\bdisabled\b/.test(bracketChunks);
    const readonly = /\breadonly\b/.test(bracketChunks);
    const checked = /\bunchecked\b/.test(bracketChunks) ? false : /\bchecked\b/.test(bracketChunks) ? true : undefined;
    const expanded = /\bexpanded=true\b/.test(bracketChunks)
      ? true
      : /\bexpanded=false\b/.test(bracketChunks)
        ? false
        : undefined;

    nodes.push({
      indent,
      role,
      name,
      ...(ref ? { ref } : {}),
      ...(checked !== undefined ? { checked } : {}),
      disabled,
      ...(expanded !== undefined ? { expanded } : {}),
      readonly,
      ...(value !== undefined ? { value } : {}),
      raw: line.trim(),
    });
  }
  return nodes;
}

export function findNode(
  nodes: readonly SnapshotNode[],
  role: string | readonly string[],
  namePattern: RegExp,
  opts: { requireRef?: boolean; allowDisabled?: boolean } = {},
): SnapshotNode | undefined {
  const roles = Array.isArray(role) ? role : [role];
  const requireRef = opts.requireRef ?? true;
  return nodes.find(
    (node) =>
      roles.includes(node.role) &&
      namePattern.test(node.name) &&
      (!requireRef || Boolean(node.ref)) &&
      (opts.allowDisabled || !node.disabled),
  );
}

export function findAllNodes(
  nodes: readonly SnapshotNode[],
  role: string | readonly string[],
  opts: { namePattern?: RegExp; requireRef?: boolean; allowDisabled?: boolean } = {},
): SnapshotNode[] {
  const roles = Array.isArray(role) ? role : [role];
  const requireRef = opts.requireRef ?? true;
  return nodes.filter(
    (node) =>
      roles.includes(node.role) &&
      (!opts.namePattern || opts.namePattern.test(node.name)) &&
      (!requireRef || Boolean(node.ref)) &&
      (opts.allowDisabled || !node.disabled),
  );
}

/**
 * Returns nodes nested inside a group/section heading (stopping at the next heading/group of same or lesser indent).
 */
export function findSectionNodes(
  nodes: readonly SnapshotNode[],
  anchorRole: string | readonly string[],
  anchorName: RegExp,
): SnapshotNode[] {
  const roles = Array.isArray(anchorRole) ? anchorRole : [anchorRole];
  const idx = nodes.findIndex((node) => roles.includes(node.role) && anchorName.test(node.name));
  if (idx === -1) return [];
  const anchor = nodes[idx]!;
  const isContainer = ['group', 'dialog', 'radiogroup', 'listbox'].includes(anchor.role);
  const section: SnapshotNode[] = [];
  for (let i = idx + 1; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    if (
      node.indent <= anchor.indent &&
      (isContainer || node.role === 'heading' || node.role === 'group' || node.role === 'dialog')
    ) {
      break;
    }
    section.push(node);
  }
  return section;
}
