import { spawn } from 'node:child_process';
import type { Logger } from './types.ts';

export interface OpencodeRequest {
  prompt: string;
  agent: string;
  title: string;
  timeoutMs: number;
  files?: string[];
  model?: string;
}

export interface OpencodeResult {
  /** Assistant text of the final step, falling back to all assistant text. */
  text: string;
  /** Names of tools that actually completed. */
  completedTools: string[];
}

export interface OpencodeRunner {
  run(request: OpencodeRequest): Promise<OpencodeResult>;
}

export class OpencodeError extends Error {
  /** Tools that completed before the failure: a `browse_*` one means the browser may have changed something. */
  readonly completedTools: string[];
  constructor(message: string, completedTools: string[] = []) {
    super(message);
    this.completedTools = completedTools;
  }
}
export class OpencodeTimeoutError extends OpencodeError {}
/** The app is shutting down and stopped the run part way. */
export class OpencodeShutdownError extends OpencodeError {}

/** Verified against opencode v2.3.2: `opencode run --help`. `-f` repeats, `--` ends the flags. */
export function buildArgs(request: OpencodeRequest): string[] {
  const args = ['run', '--format', 'json', '--archived', '--title', request.title, '--agent', request.agent];
  if (request.model) args.push('--model', request.model);
  for (const file of request.files ?? []) args.push('--file', file);
  args.push('--', request.prompt);
  return args;
}

/** Child processes never get Gmail, alert webhook, eBay API, or Web UI secrets. */
export function sanitizedEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('GMAIL_') && !key.startsWith('WEB_') && !key.startsWith('ALERT_') && !key.startsWith('EBAY_'),
    ),
  );
}

/** Folds the NDJSON events of `opencode run --format json`, one line at a time. */
export class EventCollector {
  readonly completedTools: string[] = [];
  #allText: string[] = [];
  #stepText: string[] = [];
  #error = '';
  #buffer = '';

  push(chunk: string): void {
    this.#buffer += chunk;
    const lines = this.#buffer.split('\n');
    this.#buffer = lines.pop() ?? '';
    for (const line of lines) this.#line(line);
  }

  end(): OpencodeResult & { error: string } {
    if (this.#buffer) this.#line(this.#buffer);
    this.#buffer = '';
    const step = this.#stepText.join('\n').trim();
    return { text: step || this.#allText.join('\n').trim(), completedTools: this.completedTools, error: this.#error };
  }

  #line(line: string): void {
    let event: {
      type?: string;
      part?: { text?: unknown; tool?: unknown; state?: { status?: unknown } };
      error?: { message?: unknown; name?: unknown; data?: { message?: unknown } };
    };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      return; // not an event line
    }
    if (event === null || typeof event !== 'object') return;
    if (event.type === 'step_start') this.#stepText = [];
    else if (event.type === 'text' && typeof event.part?.text === 'string') {
      this.#allText.push(event.part.text);
      this.#stepText.push(event.part.text);
      this.#error = ''; // the run recovered
    } else if (event.type === 'tool_use') {
      if (event.part?.state?.status === 'completed') this.completedTools.push(String(event.part.tool));
    } else if (event.type === 'error') {
      const { message, data, name } = event.error ?? {};
      this.#error = String(message ?? data?.message ?? name ?? 'unknown error');
    }
  }
}

export class OpencodeCli implements OpencodeRunner {
  readonly #bin: string;
  readonly #cwd: string;
  readonly #log: Logger;
  readonly #killGraceMs: number;
  readonly #running = new Set<() => void>();

  /** `cwd` must hold `.opencode/agent/`, which defines the restricted agents. */
  constructor(bin: string, cwd: string, log: Logger = () => {}, killGraceMs = 10_000) {
    this.#bin = bin;
    this.#cwd = cwd;
    this.#log = log;
    this.#killGraceMs = killGraceMs;
  }

  run(request: OpencodeRequest): Promise<OpencodeResult> {
    return new Promise((resolve, reject) => {
      this.#log(`opencode: ${request.title}`);
      const child = spawn(this.#bin, buildArgs(request), { cwd: this.#cwd, env: sanitizedEnv(), stdio: ['ignore', 'pipe', 'pipe'] });

      const events = new EventCollector();
      let stderr = '';
      let stoppedBy: '' | 'timeout' | 'shutdown' = '';
      let killTimer: NodeJS.Timeout | undefined;
      // SIGTERM makes opencode abort the session on its server; SIGKILL would leave it running.
      const stop = (reason: 'timeout' | 'shutdown') => {
        if (stoppedBy) return;
        stoppedBy = reason;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), this.#killGraceMs);
      };
      const abort = () => stop('shutdown');
      const timer = setTimeout(() => stop('timeout'), request.timeoutMs);
      const cleanUp = () => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        this.#running.delete(abort);
      };
      this.#running.add(abort);

      child.stdout.setEncoding('utf8').on('data', (chunk: string) => events.push(chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-2000);
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        cleanUp();
        reject(
          new OpencodeError(
            error.code === 'ENOENT' ? `opencode not found at "${this.#bin}" (set OPENCODE_BIN)` : error.message,
          ),
        );
      });
      child.on('close', (code) => {
        cleanUp();
        const { error, ...result } = events.end();
        const tools = result.completedTools;
        if (stoppedBy === 'timeout') {
          reject(new OpencodeTimeoutError(`opencode timed out after ${Math.round(request.timeoutMs / 1000)}s`, tools));
        } else if (stoppedBy === 'shutdown') {
          reject(new OpencodeShutdownError('opencode was stopped because the app is shutting down', tools));
        } else if (error) {
          reject(new OpencodeError(`opencode: ${error}`, tools));
        } else if (code !== 0) {
          reject(new OpencodeError(`opencode exited with code ${code}${stderr ? `: ${stderr.trim().slice(-300)}` : ''}`, tools));
        } else if (!result.text) {
          reject(new OpencodeError('opencode returned no text', tools));
        } else {
          resolve(result);
        }
      });
    });
  }

  /** Stops every running opencode process. */
  stop(): void {
    for (const abort of [...this.#running]) abort();
  }
}
