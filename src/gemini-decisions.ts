import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Logger } from './types.ts';

export const DEFAULT_GEMINI_DECISIONS_MODEL = 'gemini-decision-2';
export const DEFAULT_GEMINI_DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const DEFAULT_DECISIONS_MIN_CONFIDENCE = 0.55;
const DEFAULT_DECISIONS_TIMEOUT_MS = 20_000;
const DEFAULT_FREE_TIER_MIN_GAP_MS = 350;
const MAX_CHOICE_OPTIONS = 255;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export type DecisionInputPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mime_type: string };

export type DecisionQuestion =
  | { type: 'noul'; instructions: string }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: Record<string, string> };

export interface NoulAnswer {
  type: 'noul';
  noul: number;
  confidence: number;
}

export interface ChoiceAnswer {
  type: 'choice';
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ScoreAnswer {
  type: 'score';
  score: number;
  probabilities: Record<string, number>;
  confidence: number;
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface DecisionsUsage {
  total_tokens?: number;
  total_input_tokens?: number;
  total_output_tokens?: number;
}

export interface DecisionRequest {
  input: string | DecisionInputPart[];
  questions: Record<string, DecisionQuestion>;
  model?: string;
}

export interface DecisionResponse {
  answers: Record<string, DecisionAnswer>;
  usage?: DecisionsUsage;
}

export interface ChoiceQuestionSpec {
  id: string;
  instructions: string;
  options: readonly string[];
  /** Optional explicit fallback option added to criteria (returns `selected: null` when chosen). */
  noneOption?: { label: string; description: string };
}

export interface NoulQuestionSpec {
  id: string;
  instructions: string;
}

export interface ChoiceOutcome {
  selected: string | null;
  selectedIndex: number | null;
  confidence: number;
  probability: number;
}

export interface NoulOutcome {
  yes: boolean;
  probability: number;
  confidence: number;
}

export interface BatchDecisionResult {
  choices: Record<string, ChoiceOutcome>;
  nouls: Record<string, NoulOutcome>;
  usage?: DecisionsUsage;
}

export type PageStateLabel =
  | 'form_ready'
  | 'prelist_search'
  | 'prelist_identify'
  | 'draft_saved'
  | 'published_live'
  | 'security_gate'
  | 'upsell_or_terms'
  | 'validation_error'
  | 'other';

export interface PageStateClassification {
  state: PageStateLabel;
  stateConfidence: number;
  needsHuman: boolean;
  needsHumanProbability: number;
  hasBlockingError: boolean;
  blockingErrorProbability: number;
}

export type ApiKeySource = 'GEMINI_DECISIONS_API_KEY' | 'GEMINI_API_KEY' | 'opencode-auth';

export interface ResolvedApiKey {
  key: string;
  source: ApiKeySource;
}

export class DecisionsApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'DecisionsApiError';
    this.status = status;
    this.code = code;
  }
}

export class DecisionsRateLimitError extends DecisionsApiError {
  constructor(message: string, status = 429) {
    super(message, status, 'RESOURCE_EXHAUSTED');
    this.name = 'DecisionsRateLimitError';
  }
}

export class DecisionsAuthError extends DecisionsApiError {
  constructor(message: string, status: number) {
    super(message, status, 'UNAUTHENTICATED');
    this.name = 'DecisionsAuthError';
  }
}

export interface GeminiDecisionsClientOptions {
  apiKey: string;
  model?: string;
  endpoint?: string;
  timeoutMs?: number;
  /** Gentle free-tier pacing between consecutive API requests (ms; 0 disables). */
  minRequestGapMs?: number;
  fetchImpl?: typeof fetch;
  log?: Logger;
}

export interface DecisionsClient {
  decide(request: DecisionRequest): Promise<DecisionResponse>;
  batchDecide(
    input: string | DecisionInputPart[],
    choices: readonly ChoiceQuestionSpec[],
    nouls?: readonly NoulQuestionSpec[],
  ): Promise<BatchDecisionResult>;
  classifyPageState(pageSummary: string, platformName: string, mode: 'draft' | 'live'): Promise<PageStateClassification>;
}

/**
 * Resolves a Google AI Studio API key for Gemini Decisions.
 * Prefers `GEMINI_DECISIONS_API_KEY` (so a dedicated unbilled free-tier AI Studio key can be pinned),
 * then `GEMINI_API_KEY`, then OpenCode's saved `google` API key in `~/.local/share/opencode/auth.json`.
 */
export function resolveGeminiDecisionsApiKey(
  env: Record<string, string | undefined> = process.env,
  homeDir = homedir(),
): ResolvedApiKey | undefined {
  const dedicated = env['GEMINI_DECISIONS_API_KEY']?.trim();
  if (dedicated) return { key: dedicated, source: 'GEMINI_DECISIONS_API_KEY' };
  const general = env['GEMINI_API_KEY']?.trim();
  if (general) return { key: general, source: 'GEMINI_API_KEY' };
  const authPath = path.join(homeDir, '.local', 'share', 'opencode', 'auth.json');
  if (!existsSync(authPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as {
      google?: { type?: unknown; key?: unknown };
    };
    const key = typeof parsed.google?.key === 'string' ? parsed.google.key.trim() : '';
    if (key && (parsed.google?.type === undefined || parsed.google?.type === 'api')) {
      return { key, source: 'opencode-auth' };
    }
  } catch {
    // Ignore malformed auth.json; caller treats as unconfigured.
  }
  return undefined;
}

/** Reads a local photo into a Gemini Decisions multimodal image input part, or returns null if unsuitable. */
export function loadImageInputPart(filePath: string): DecisionInputPart | null {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_IMAGE_BYTES) return null;
    const ext = path.extname(filePath).toLowerCase();
    const mime =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.png'
          ? 'image/png'
          : ext === '.webp'
            ? 'image/webp'
            : null;
    if (!mime) return null;
    const data = readFileSync(filePath).toString('base64');
    return { type: 'image', data, mime_type: mime };
  } catch {
    return null;
  }
}

export class GeminiDecisionsClient implements DecisionsClient {
  readonly #apiKey: string;
  readonly #model: string;
  readonly #endpoint: string;
  readonly #timeoutMs: number;
  readonly #minRequestGapMs: number;
  readonly #fetch: typeof fetch;
  readonly #log?: Logger;
  #lastRequestAt = 0;

  constructor(options: GeminiDecisionsClientOptions) {
    this.#apiKey = options.apiKey;
    this.#model = options.model ?? DEFAULT_GEMINI_DECISIONS_MODEL;
    this.#endpoint = options.endpoint ?? DEFAULT_GEMINI_DECISIONS_ENDPOINT;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_DECISIONS_TIMEOUT_MS;
    this.#minRequestGapMs = options.minRequestGapMs ?? DEFAULT_FREE_TIER_MIN_GAP_MS;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#log = options.log;
  }

  async decide(request: DecisionRequest): Promise<DecisionResponse> {
    if (Object.keys(request.questions).length === 0) {
      return { answers: {} };
    }
    await this.#pace();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      this.#lastRequestAt = Date.now();
      const response = await this.#fetch(this.#endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.#apiKey,
        },
        body: JSON.stringify({
          model: request.model ?? this.#model,
          input: request.input,
          questions: request.questions,
        }),
        signal: controller.signal,
      });

      const rawText = await response.text();
      if (!response.ok) {
        const { message, code } = extractErrorDetails(rawText, response.status);
        if (response.status === 429 || /RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(`${code ?? ''} ${message}`)) {
          throw new DecisionsRateLimitError(`Gemini Decisions free-tier rate limit reached (${message})`, response.status);
        }
        if (response.status === 401 || response.status === 403) {
          throw new DecisionsAuthError(`Gemini Decisions authentication failed (${message})`, response.status);
        }
        throw new DecisionsApiError(`Gemini Decisions API error (${response.status}): ${message}`, response.status, code);
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new DecisionsApiError(`Gemini Decisions API returned unreadable JSON: ${rawText.slice(0, 200)}`);
      }
      if (!parsed || typeof parsed !== 'object' || !('answers' in parsed) || typeof parsed.answers !== 'object' || !parsed.answers) {
        throw new DecisionsApiError('Gemini Decisions API response missing `answers`');
      }
      const typed = parsed as DecisionResponse;
      if (typed.usage?.total_input_tokens !== undefined) {
        this.#log?.(
          `gemini-decision-2: ${Object.keys(request.questions).length} question(s), ${typed.usage.total_input_tokens} input tokens, 0 output tokens`,
        );
      }
      return typed;
    } catch (error) {
      if (error instanceof DecisionsApiError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new DecisionsApiError(`Gemini Decisions API timed out after ${Math.round(this.#timeoutMs / 1000)}s`);
      }
      throw new DecisionsApiError(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
  }

  async batchDecide(
    input: string | DecisionInputPart[],
    choices: readonly ChoiceQuestionSpec[],
    nouls: readonly NoulQuestionSpec[] = [],
  ): Promise<BatchDecisionResult> {
    const questions: Record<string, DecisionQuestion> = {};
    const keyMaps = new Map<string, { options: string[]; noneKey?: string }>();

    for (const spec of choices) {
      const cleaned = dedupeOptions(spec.options);
      const maxReal = spec.noneOption ? MAX_CHOICE_OPTIONS - 1 : MAX_CHOICE_OPTIONS;
      const bounded = cleaned.slice(0, maxReal);
      if (bounded.length === 0) continue;

      // Single option with no explicit noneOption needs no API call.
      if (bounded.length === 1 && !spec.noneOption) {
        keyMaps.set(spec.id, { options: bounded });
        continue;
      }

      const criteria: Record<string, string> = {};
      bounded.forEach((opt, index) => {
        criteria[`opt_${index}`] = opt;
      });
      let noneKey: string | undefined;
      if (spec.noneOption) {
        noneKey = 'opt_none';
        criteria[noneKey] = `${spec.noneOption.label}: ${spec.noneOption.description}`;
      }
      questions[spec.id] = {
        type: 'choice',
        instructions: spec.instructions,
        criteria,
      };
      keyMaps.set(spec.id, { options: bounded, noneKey });
    }

    for (const spec of nouls) {
      questions[spec.id] = {
        type: 'noul',
        instructions: spec.instructions,
      };
    }

    const response = Object.keys(questions).length > 0 ? await this.decide({ input, questions }) : { answers: {} };
    const choiceResults: Record<string, ChoiceOutcome> = {};
    const noulResults: Record<string, NoulOutcome> = {};

    for (const spec of choices) {
      const mapping = keyMaps.get(spec.id);
      if (!mapping) continue;
      if (mapping.options.length === 1 && !mapping.noneKey) {
        choiceResults[spec.id] = { selected: mapping.options[0]!, selectedIndex: 0, confidence: 1, probability: 1 };
        continue;
      }
      const answer = response.answers[spec.id];
      if (!answer || answer.type !== 'choice') {
        choiceResults[spec.id] = { selected: null, selectedIndex: null, confidence: 0, probability: 0 };
        continue;
      }
      const prob = answer.probabilities[answer.choice] ?? answer.confidence;
      if (mapping.noneKey && answer.choice === mapping.noneKey) {
        choiceResults[spec.id] = { selected: null, selectedIndex: null, confidence: answer.confidence, probability: prob };
        continue;
      }
      const match = /^opt_(\d+)$/.exec(answer.choice);
      const index = match ? Number(match[1]) : -1;
      const selected = index >= 0 && index < mapping.options.length ? mapping.options[index]! : null;
      choiceResults[spec.id] = {
        selected,
        selectedIndex: selected !== null ? index : null,
        confidence: answer.confidence,
        probability: prob,
      };
    }

    for (const spec of nouls) {
      const answer = response.answers[spec.id];
      if (!answer || answer.type !== 'noul') {
        noulResults[spec.id] = { yes: false, probability: 0, confidence: 0 };
        continue;
      }
      noulResults[spec.id] = {
        yes: answer.noul >= 0.5,
        probability: answer.noul,
        confidence: answer.confidence,
      };
    }

    return { choices: choiceResults, nouls: noulResults, usage: response.usage };
  }

  async classifyPageState(
    pageSummary: string,
    platformName: string,
    mode: 'draft' | 'live',
  ): Promise<PageStateClassification> {
    const res = await this.decide({
      input: `Platform: ${platformName}\nGoal: ${mode === 'live' ? 'Publish listing live' : 'Save listing as draft'}\n\nPage state:\n${pageSummary}`,
      questions: {
        page_state: {
          type: 'choice',
          instructions: `Classify the current ${platformName} browser page state.`,
          criteria: {
            form_ready: 'Listing creation form is open and ready to fill or submit.',
            prelist_search: 'Initial search box asking what item the seller wants to list.',
            prelist_identify: 'Pre-listing category, catalog match, or condition selection step.',
            draft_saved: 'Draft was successfully saved (confirmation banner or drafts list showing the saved draft).',
            published_live: 'Listing was successfully published live (live confirmation page or live item URL).',
            security_gate: 'Sign-in page, 2FA, CAPTCHA, robot check, identity verification, or rate-limit block.',
            upsell_or_terms: 'Modal or wall requiring acceptance of paid promotions, upsells, billing, payout, or new legal terms.',
            validation_error: 'Form is blocked by a visible missing-field or validation error message.',
            other: 'None of the above or unclear page.',
          },
        },
        needs_human: {
          type: 'noul',
          instructions:
            'Does this page require human intervention (login, 2FA, CAPTCHA, identity check, rate limit, or mandatory paid promotion/new legal/payout terms)?',
        },
        has_blocking_error: {
          type: 'noul',
          instructions: 'Does this page show a blocking form validation or upload error preventing saving or publishing?',
        },
      },
    });

    const stateAns = res.answers['page_state'];
    const humanAns = res.answers['needs_human'];
    const errAns = res.answers['has_blocking_error'];
    const state = (stateAns?.type === 'choice' ? stateAns.choice : 'other') as PageStateLabel;
    const stateConfidence = stateAns?.type === 'choice' ? stateAns.confidence : 0;
    const needsHumanProbability = humanAns?.type === 'noul' ? humanAns.noul : 0;
    const blockingErrorProbability = errAns?.type === 'noul' ? errAns.noul : 0;

    return {
      state,
      stateConfidence,
      needsHuman: needsHumanProbability >= 0.65 || state === 'security_gate' || state === 'upsell_or_terms',
      needsHumanProbability,
      hasBlockingError: blockingErrorProbability >= 0.65 || state === 'validation_error',
      blockingErrorProbability,
    };
  }

  async #pace(): Promise<void> {
    if (this.#minRequestGapMs <= 0 || this.#lastRequestAt <= 0) return;
    const waitMs = this.#lastRequestAt + this.#minRequestGapMs - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

function dedupeOptions(options: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of options) {
    const trimmed = raw.replace(/\s+/g, ' ').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function extractErrorDetails(raw: string, status: number): { message: string; code?: string } {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown; code?: unknown; status?: unknown } };
    const message = typeof parsed.error?.message === 'string' ? parsed.error.message : raw.slice(0, 200) || `HTTP ${status}`;
    const code =
      typeof parsed.error?.status === 'string'
        ? parsed.error.status
        : typeof parsed.error?.code === 'string'
          ? parsed.error.code
          : undefined;
    return { message, code };
  } catch {
    return { message: raw.trim().slice(0, 200) || `HTTP ${status}` };
  }
}
