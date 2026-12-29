import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_GEMINI_DRAFT_MODELS, GeminiDraftWriter, resolveGeminiDraftModels } from '../src/gemini-draft.ts';
import type { Draft, DraftWriter } from '../src/types.ts';
import { DRAFT, harness, photoUpload, SOLD_COMP } from './helpers.ts';

function makeTempPhoto(dir: string, name: string): string {
  const file = path.join(dir, name);
  // Minimal valid JPEG header bytes
  writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]));
  return file;
}

test('resolveGeminiDraftModels prefers explicit models, then google/* from OPENCODE_DRAFT_MODEL, then defaults', () => {
  assert.deepEqual(
    resolveGeminiDraftModels(['google/gemini-3-flash-preview', 'gemini-2.5-flash'], ['google/gemini-2.5-flash-lite']),
    ['gemini-3-flash-preview', 'gemini-2.5-flash'],
  );
  assert.deepEqual(
    resolveGeminiDraftModels([], ['opencode/deepseek-v4.1-flash', 'google/gemini-3-flash-preview', 'google/gemini-3.5-flash-lite']),
    ['gemini-3-flash-preview', 'gemini-3.5-flash-lite'],
  );
  assert.deepEqual(resolveGeminiDraftModels([], ['opencode/deepseek-v4.1-flash']), [...DEFAULT_GEMINI_DRAFT_MODELS]);
});

test('GeminiDraftWriter calls generateContent with inline photos and parses draft + candidate selection', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gemini-draft-test-'));
  try {
    const p1 = makeTempPhoto(dir, '01.jpg');
    const p2 = makeTempPhoto(dir, '02.jpg');
    const calls: { url: string; apiKey: string | null; body: Record<string, unknown> }[] = [];
    const logs: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      calls.push({ url, apiKey: headers.get('x-goog-api-key'), body });
      const payload =
        calls.length === 1
          ? JSON.stringify(DRAFT)
          : JSON.stringify({ ...DRAFT, title: 'Picked Comp Title', selectedComp: 1 });
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: payload }] } }],
          usageMetadata: { promptTokenCount: 512, candidatesTokenCount: 84 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const writer = new GeminiDraftWriter({
      apiKey: 'test-key-123',
      models: ['gemini-3-flash-preview'],
      timeoutMs: 5000,
      platforms: ['ebay', 'mercari'],
      fetchImpl: fakeFetch,
      log: (m) => logs.push(m),
    });

    const draft = await writer.create([p1, p2], 'minor scuff');
    assert.equal(draft.title, DRAFT.title);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\/models\/gemini-3-flash-preview:generateContent$/);
    assert.equal(calls[0]!.apiKey, 'test-key-123');
    const contents = calls[0]!.body['contents'] as Array<{ parts: Array<Record<string, unknown>> }>;
    assert.equal(contents[0]!.parts.length, 3, '2 inline images + 1 text prompt');
    assert.ok(contents[0]!.parts[0]!['inline_data']);
    assert.ok(logs.some((l) => l.includes('gemini-draft (gemini-3-flash-preview): 512 in / 84 out tokens')));

    const picked = await writer.createFromCandidates([p1], 'minor scuff', [SOLD_COMP]);
    assert.equal(picked.draft.title, 'Picked Comp Title');
    assert.equal(picked.comp?.url, SOLD_COMP.url);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GeminiDraftWriter escalates across models, falls back to OpencodeDraftWriter on failure, and does not fall back on "not an edit"', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gemini-draft-fb-'));
  try {
    const p1 = makeTempPhoto(dir, '01.jpg');
    const triedModels: string[] = [];
    let fallbackCalls = 0;
    const fallback: DraftWriter = {
      create: async () => ((fallbackCalls += 1), { ...DRAFT, title: 'From OpenCode Fallback' }),
      revise: async () => ((fallbackCalls += 1), { ...DRAFT, title: 'Revised Fallback' }),
    };

    const failFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      triedModels.push(url);
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
    };

    const writer = new GeminiDraftWriter({
      apiKey: 'k',
      models: ['gemini-3-flash-preview', 'gemini-3.5-flash-lite'],
      timeoutMs: 5000,
      fallback,
      fetchImpl: failFetch,
    });

    const draft = await writer.create([p1], '');
    assert.equal(draft.title, 'From OpenCode Fallback');
    assert.equal(triedModels.length, 2);
    assert.equal(fallbackCalls, 1);

    // "not an edit" should reject immediately without calling fallback
    const notEditWriter = new GeminiDraftWriter({
      apiKey: 'k',
      models: ['gemini-3-flash-preview'],
      timeoutMs: 5000,
      fallback,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"error":"not an edit"}' }] } }] }),
          { status: 200 },
        ),
    });
    await assert.rejects(notEditWriter.revise(DRAFT, 'thanks'), /not an edit/i);
    assert.equal(fallbackCalls, 1, 'fallback was not called on not-an-edit');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('App limits Pass 1 drafting to 2 cover photos and passes all photos to Pass 2', async (t) => {
  const h = await harness(t);
  const createPhotoCounts: number[] = [];
  let candidatePhotoCount = 0;

  h.browser.findSoldComp = async () => ({
    status: 'found',
    comp: SOLD_COMP,
    candidates: [SOLD_COMP],
  });
  h.drafts.create = async (photos): Promise<Draft> => {
    createPhotoCounts.push(photos.length);
    return { ...DRAFT };
  };
  h.drafts.createFromCandidates = async (photos, _note, candidates) => {
    candidatePhotoCount = photos.length;
    return { draft: { ...DRAFT, title: 'Refined With All Photos' }, comp: candidates[0] };
  };

  const created = await h.app.createListingFromPhotos(
    [photoUpload('1.jpg'), photoUpload('2.jpg'), photoUpload('3.jpg'), photoUpload('4.jpg'), photoUpload('5.jpg')],
    '',
  );
  await h.app.idle();

  assert.deepEqual(createPhotoCounts, [2], 'Pass 1 only sent 2 cover photos');
  assert.equal(candidatePhotoCount, 5, 'Pass 2 received all 5 photos');
  assert.equal(h.listing(created.id).draft?.title, 'Refined With All Photos');
});
