import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  DecisionsAuthError,
  DecisionsRateLimitError,
  GeminiDecisionsClient,
  loadImageInputPart,
  resolveGeminiDecisionsApiKey,
} from '../src/gemini-decisions.ts';
import { tempDir } from './helpers.ts';

test('resolveGeminiDecisionsApiKey follows GEMINI_DECISIONS_API_KEY -> GEMINI_API_KEY -> opencode auth.json', (t) => {
  const home = tempDir(t);
  const authDir = path.join(home, '.local', 'share', 'opencode');
  mkdirSync(authDir, { recursive: true });
  writeFileSync(path.join(authDir, 'auth.json'), JSON.stringify({ google: { type: 'api', key: 'opencode-google-key' } }));

  assert.deepEqual(
    resolveGeminiDecisionsApiKey(
      { GEMINI_DECISIONS_API_KEY: 'free-tier-key', GEMINI_API_KEY: 'general-key' },
      home,
    ),
    { key: 'free-tier-key', source: 'GEMINI_DECISIONS_API_KEY' },
  );
  assert.deepEqual(resolveGeminiDecisionsApiKey({ GEMINI_API_KEY: 'general-key' }, home), {
    key: 'general-key',
    source: 'GEMINI_API_KEY',
  });
  assert.deepEqual(resolveGeminiDecisionsApiKey({}, home), {
    key: 'opencode-google-key',
    source: 'opencode-auth',
  });

  const emptyHome = tempDir(t);
  assert.equal(resolveGeminiDecisionsApiKey({}, emptyHome), undefined);
});

test('batchDecide sends one batched multimodal v1beta/decisions request and maps options back cleanly', async (t) => {
  const dir = tempDir(t);
  const imgPath = path.join(dir, 'cover.jpg');
  writeFileSync(imgPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const imgPart = loadImageInputPart(imgPath);
  assert.ok(imgPart && imgPart.type === 'image' && imgPart.mime_type === 'image/jpeg');

  let capturedUrl = '';
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: Record<string, unknown> = {};

  const client = new GeminiDecisionsClient({
    apiKey: 'test-free-key',
    minRequestGapMs: 0,
    fetchImpl: (async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          answers: {
            condition: {
              type: 'choice',
              choice: 'opt_2',
              probabilities: { opt_0: 0.01, opt_1: 0.04, opt_2: 0.95 },
              confidence: 0.95,
            },
            brand: {
              type: 'choice',
              choice: 'opt_none',
              probabilities: { opt_0: 0.05, opt_1: 0.05, opt_none: 0.9 },
              confidence: 0.9,
            },
            category_ok: {
              type: 'noul',
              noul: 0.93,
              confidence: 0.93,
            },
          },
          usage: { total_input_tokens: 412, total_output_tokens: 0 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  const res = await client.batchDecide(
    [imgPart, { type: 'text', text: 'Plush giraffe, good used condition.' }],
    [
      {
        id: 'condition',
        instructions: 'Pick condition',
        options: ['New', 'Like new', 'Good', 'Good'], // duplicate deduped
      },
      {
        id: 'brand',
        instructions: 'Pick brand',
        options: ['Disney', 'Jellycat'],
        noneOption: { label: 'None', description: 'Not listed' },
      },
      {
        id: 'single_option',
        instructions: 'Only one option',
        options: ['Standard'],
      },
    ],
    [{ id: 'category_ok', instructions: 'Does category match?' }],
  );

  assert.equal(capturedUrl, 'https://generativelanguage.googleapis.com/v1beta/decisions');
  assert.equal(capturedHeaders['x-goog-api-key'], 'test-free-key');
  assert.equal(capturedBody['model'], 'gemini-decision-2');
  const sentQuestions = capturedBody['questions'] as Record<string, unknown>;
  assert.ok('condition' in sentQuestions);
  assert.ok('brand' in sentQuestions);
  assert.ok('category_ok' in sentQuestions);
  assert.ok(!('single_option' in sentQuestions), 'single option without noneOption needs no API question');

  assert.deepEqual(res.choices['condition'], {
    selected: 'Good',
    selectedIndex: 2,
    confidence: 0.95,
    probability: 0.95,
  });
  assert.deepEqual(res.choices['brand'], {
    selected: null,
    selectedIndex: null,
    confidence: 0.9,
    probability: 0.9,
  });
  assert.deepEqual(res.choices['single_option'], {
    selected: 'Standard',
    selectedIndex: 0,
    confidence: 1,
    probability: 1,
  });
  assert.deepEqual(res.nouls['category_ok'], {
    yes: true,
    probability: 0.93,
    confidence: 0.93,
  });
});

test('GeminiDecisionsClient surfaces free-tier 429 as DecisionsRateLimitError and 401/403 as DecisionsAuthError', async () => {
  const rateLimited = new GeminiDecisionsClient({
    apiKey: 'test-key',
    minRequestGapMs: 0,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }), {
        status: 429,
      })) as typeof fetch,
  });

  await assert.rejects(
    () =>
      rateLimited.decide({
        input: 'item',
        questions: { q: { type: 'noul', instructions: 'yes or no?' } },
      }),
    DecisionsRateLimitError,
  );

  const badAuth = new GeminiDecisionsClient({
    apiKey: 'bad-key',
    minRequestGapMs: 0,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ error: { message: 'API key not valid' } }), { status: 403 })) as typeof fetch,
  });

  await assert.rejects(
    () =>
      badAuth.decide({
        input: 'item',
        questions: { q: { type: 'noul', instructions: 'yes or no?' } },
      }),
    DecisionsAuthError,
  );
});

test('classifyPageState flags security gates and blocking errors', async () => {
  const client = new GeminiDecisionsClient({
    apiKey: 'test-key',
    minRequestGapMs: 0,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          answers: {
            page_state: { type: 'choice', choice: 'security_gate', probabilities: { security_gate: 0.97 }, confidence: 0.97 },
            needs_human: { type: 'noul', noul: 0.98, confidence: 0.98 },
            has_blocking_error: { type: 'noul', noul: 0.02, confidence: 0.98 },
          },
        }),
        { status: 200 },
      )) as typeof fetch,
  });

  const classified = await client.classifyPageState('URL: https://www.ebay.com/splashui/captcha', 'eBay', 'draft');
  assert.equal(classified.state, 'security_gate');
  assert.equal(classified.needsHuman, true);
  assert.equal(classified.hasBlockingError, false);
});
