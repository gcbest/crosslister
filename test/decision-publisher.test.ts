import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrowseClient, findNode, findSectionNodes, parseSnapshot, selectRunTabsToClose } from '../src/browse-client.ts';
import {
  buildItemDecisionInput,
  checkSellerSessionViaBrowse,
  publishEbayWithDecisions,
  publishMercariWithDecisions,
} from '../src/decision-publisher.ts';
import type { BrowseCommandRunner } from '../src/ebay-comp.ts';
import { DecisionsRateLimitError } from '../src/gemini-decisions.ts';
import type { BatchDecisionResult, DecisionsClient, PageStateClassification } from '../src/gemini-decisions.ts';
import { DRAFT, makeListing, platform } from './helpers.ts';

const freshListing = (extra = {}) =>
  makeListing({
    draft: {
      ...DRAFT,
      title: 'Lambs & Ivy 2016 Giraffe Plush 17"',
      description: '',
      brand: 'Lambs & Ivy',
      condition: 'Good',
      categoryHint: 'Toys & Hobbies > Stuffed Animals > Other Stuffed Animals',
      shippingTier: 'small',
      price: 23.99,
    },
    platforms: { ebay: platform('pending'), mercari: platform('pending') },
    ...extra,
  });

function fakeDecisions(overrides: Partial<DecisionsClient> = {}): DecisionsClient {
  return {
    decide: async () => ({ answers: {} }),
    batchDecide: async (_input, choices, nouls = []) => {
      const choiceOut: BatchDecisionResult['choices'] = {};
      for (const spec of choices) {
        const idx = Math.max(
          0,
          spec.options.findIndex((o) => /good|used|lambs|stuffed/i.test(o)),
        );
        choiceOut[spec.id] = {
          selected: spec.options[idx] ?? null,
          selectedIndex: spec.options[idx] ? idx : null,
          confidence: 0.94,
          probability: 0.94,
        };
      }
      const noulOut: BatchDecisionResult['nouls'] = {};
      for (const spec of nouls) {
        noulOut[spec.id] = { yes: true, probability: 0.95, confidence: 0.95 };
      }
      return { choices: choiceOut, nouls: noulOut };
    },
    classifyPageState: async (_summary, _platform, mode): Promise<PageStateClassification> => ({
      state: mode === 'live' ? 'form_ready' : 'draft_saved',
      stateConfidence: 0.95,
      needsHuman: false,
      needsHumanProbability: 0.02,
      hasBlockingError: false,
      blockingErrorProbability: 0.02,
    }),
    ...overrides,
  };
}

test('parseSnapshot parses real Mercari and eBay accessibility lines accurately', () => {
  const sample = `
scoped to <main>; 2 controls outside it are not shown
- button "Cover photo thumbnail" [ref=e20]
    - heading "Product info" [level=3]
      - textbox "Title" [ref=e2]
      - button "Toys & Collectibles > Stuffed Animals & Plush > Stuffed Animals" [ref=e31]
      - checkbox "Jellycat" [ref=e70 checked]
      - checkbox "No brand / Not sure" [ref=e71 unchecked]
          - heading "Condition" [level=6]
            - radiogroup "Condition"
              - radio "New New with tags (NWT)." [ref=e6 unchecked]
              - radio "Good Gently used." [ref=e8 checked]
          - textbox "SelectShipping" [ref=e14 readonly value="USPS Ground Advantage"]
          - button "Save draft" [ref=e18]
          - button "List" [ref=e19 disabled]
`;
  const nodes = parseSnapshot(sample);
  assert.equal(findNode(nodes, 'textbox', /^title$/i)?.ref, 'e2');
  assert.equal(findNode(nodes, 'checkbox', /jellycat/i)?.checked, true);
  assert.equal(findNode(nodes, 'checkbox', /no brand/i)?.checked, false);
  assert.equal(findNode(nodes, 'textbox', /selectshipping/i)?.value, 'USPS Ground Advantage');
  assert.equal(findNode(nodes, 'textbox', /selectshipping/i)?.readonly, true);
  assert.equal(findNode(nodes, 'button', /^save draft$/i)?.ref, 'e18');
  assert.equal(findNode(nodes, 'button', /^list$/i), undefined, 'disabled buttons are skipped by default');
  assert.equal(findNode(nodes, 'button', /^list$/i, { allowDisabled: true })?.disabled, true);

  const condRadios = findSectionNodes(nodes, 'radiogroup', /^condition$/i).filter((n) => n.role === 'radio');
  assert.equal(condRadios.length, 2);
  assert.equal(condRadios[1]?.checked, true);
});

test('publishMercariWithDecisions saves a draft end-to-end with batched Gemini Decision 2 and turns Smart Pricing OFF', async () => {
  const calls: { cmd: string; payload: Record<string, unknown> }[] = [];
  let saved = false;
  let smartOn = true;

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    calls.push({ cmd, payload });

    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 101, url: 'https://www.mercari.com/sell/', title: 'Mercari' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.mercari.com/mypage/listings/draft/ready-to-list/', title: 'Drafts', bodySnippet: 'Lambs & Ivy 2016 Giraffe Plush 17"' }
            : { url: 'https://www.mercari.com/sell/', title: 'List an item', bodySnippet: 'Product info Pricing' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (saved) {
        return {
          code: 0,
          stdout: `- heading "My listings" [level=1]\n  - link "Lambs & Ivy 2016 Giraffe Plush 17\\" (Edit)" [ref=e102]`,
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: [
          '- button "Cover photo thumbnail" [ref=e20]',
          '- textbox "Title" [ref=e2]',
          '- textbox "Description" [ref=e3]',
          '- button "Toys & Collectibles > Stuffed Animals & Plush > Stuffed Animals" [ref=e31]',
          '- textbox "Select brand" [ref=e5]',
          '- checkbox "Lambs & Ivy" [ref=e32 unchecked]',
          '- checkbox "No brand / Not sure" [ref=e38 unchecked]',
          '- radiogroup "Condition"',
          '  - radio "New New with tags." [ref=e6 unchecked]',
          '  - radio "Good Gently used." [ref=e8 unchecked]',
          '- textbox "SelectShipping" [ref=e14 readonly value="USPS Ground Advantage"]',
          '- p "Up to 1 lb | 1 - 7 days | Buyer pays $7.48"',
          '- textbox "(min $1/max $2000)" [ref=e17]',
          smartOn ? '- button "ON" [ref=e29]' : '- button "OFF" [ref=e29]',
          '- button "Save draft" [ref=e18]',
          '- button "List" [ref=e19]',
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'click') {
      if (payload['ref'] === 'e29') smartOn = false;
      if (payload['ref'] === 'e18') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: payload['ref'] }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  let decisionCalls = 0;
  const decisions = fakeDecisions({
    batchDecide: async (input, choices, nouls = []) => {
      decisionCalls += 1;
      const base = await fakeDecisions().batchDecide(input, choices, nouls);
      return base;
    },
  });

  const outcome = await publishMercariWithDecisions(
    freshListing(),
    'draft',
    ['/tmp/01.jpg', '/tmp/02.jpg'],
    { decisions, bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
  );

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.match(outcome.result.url ?? '', /mercari\.com\/mypage\/listings\/draft/);
  assert.equal(decisionCalls, 1, 'all initial Mercari decisions batched into a single Gemini Decision 2 request');
  assert.equal(smartOn, false, 'Smart pricing toggled OFF');
  assert.ok(calls.some((c) => c.cmd === 'upload' && Array.isArray(c.payload['files']) && (c.payload['files'] as string[]).length === 2));
  assert.ok(calls.some((c) => c.cmd === 'tabs' && c.payload['action'] === 'close'), 'tab closed cleanly');
});

test('publishEbayWithDecisions walks prelist -> editor -> required specifics -> Save for later and preserves draftId', async () => {
  let stage: 'prelist_home' | 'prelist_identify' | 'condition_modal' | 'editor' | 'specific_menu' | 'drafts' = 'prelist_home';
  const clicked: string[] = [];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;

    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 202, url: 'https://www.ebay.com/sl/prelist/home?sr=shListingsCTA', title: 'List an item' }), stderr: '' };
    }
    if (cmd === 'eval') {
      const urlMap: Record<typeof stage, string> = {
        prelist_home: 'https://www.ebay.com/sl/prelist/home?sr=shListingsCTA',
        prelist_identify: 'https://www.ebay.com/sl/prelist/identify?title=Lambs',
        condition_modal: 'https://www.ebay.com/sl/prelist/identify?title=Lambs',
        editor: 'https://www.ebay.com/lstng?draftId=5304388805903&mode=AddItem',
        specific_menu: 'https://www.ebay.com/lstng?draftId=5304388805903&mode=AddItem',
        drafts: 'https://www.ebay.com/sh/lst/drafts',
      };
      return {
        code: 0,
        stdout: JSON.stringify({ value: { url: urlMap[stage], title: 'eBay', bodySnippet: 'Listing form' } }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (stage === 'prelist_home') {
        return {
          code: 0,
          stdout: '- textbox "Enter brand, model, description, etc." [ref=e82]\n- button "Search" [ref=e83]',
          stderr: '',
        };
      }
      if (stage === 'prelist_identify') {
        return {
          code: 0,
          stdout: '- heading "Find a match" [level=1]\n- button "Continue without match" [ref=e137]',
          stderr: '',
        };
      }
      if (stage === 'condition_modal') {
        return {
          code: 0,
          stdout: [
            '- dialog "Confirm details"',
            '  - radio "New" [ref=e140 unchecked]',
            '  - radio "Used" [ref=e141 unchecked]',
            '  - button "Continue to listing" [ref=e142]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (stage === 'specific_menu') {
        return {
          code: 0,
          stdout: [
            '- option "Lambs & Ivy" [ref=e901]',
            '- option "Disney" [ref=e902]',
            '- option "Unbranded" [ref=e903]',
          ].join('\n'),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: [
          '- button "Upload from computer" [ref=e147]',
          '- textbox "Item title" [ref=e149]',
          '- group "Required"',
          '  - button "Brand — Required" [ref=e367]',
          '- button "Format Buy It Now" [ref=e640]',
          '- textbox "Item price" [ref=e641]',
          '- textbox "Enter weight in pounds" [ref=e799]',
          '- textbox "Enter weight in ounces" [ref=e800]',
          '- button "Save for later" [ref=e863]',
          '- button "List it" [ref=e862]',
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e83') stage = 'prelist_identify';
      else if (ref === 'e137') stage = 'condition_modal';
      else if (ref === 'e142') stage = 'editor';
      else if (ref === 'e367') stage = 'specific_menu';
      else if (ref === 'e901') stage = 'editor';
      else if (ref === 'e863') stage = 'drafts';
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const outcome = await publishEbayWithDecisions(
    freshListing(),
    'draft',
    ['/tmp/01.jpg'],
    { decisions: fakeDecisions(), bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
  );

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.equal(outcome.result.url, 'https://www.ebay.com/lstng?draftId=5304388805903&mode=AddItem');
  assert.ok(clicked.includes('e141'), 'clicked Used condition chosen by Gemini Decision 2');
  assert.ok(clicked.includes('e901'), 'clicked Lambs & Ivy required Brand specific chosen by Gemini Decision 2');
  assert.ok(clicked.includes('e863'), 'clicked Save for later');
});

test('publishEbayWithDecisions fills visible Custom label (SKU) textbox best-effort', async () => {
  let stage: 'editor' | 'drafts' = 'editor';
  const filled: { ref: string; value: string }[] = [];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 205, url: 'https://www.ebay.com/lstng?draftId=5304388805999&mode=AddItem', title: 'eBay' }), stderr: '' };
    }
    if (cmd === 'eval') {
      const url = stage === 'editor' ? 'https://www.ebay.com/lstng?draftId=5304388805999&mode=AddItem' : 'https://www.ebay.com/sh/lst/drafts';
      return { code: 0, stdout: JSON.stringify({ value: { url, title: 'eBay', bodySnippet: 'Listing form' } }), stderr: '' };
    }
    if (cmd === 'snapshot') {
      return {
        code: 0,
        stdout: [
          '- textbox "Item title" [ref=e149]',
          '- textbox "Custom label (SKU)" [ref=e155]',
          '- button "Format Buy It Now" [ref=e640]',
          '- textbox "Item price" [ref=e641]',
          '- button "Save for later" [ref=e863]',
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'fill') {
      if (Array.isArray(payload['fields'])) {
        for (const f of payload['fields'] as { ref: string; value: string }[]) filled.push(f);
      } else if (typeof payload['ref'] === 'string' && typeof payload['value'] === 'string') {
        filled.push({ ref: payload['ref'], value: payload['value'] });
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (cmd === 'click' && payload['ref'] === 'e863') {
      stage = 'drafts';
      return { code: 0, stdout: JSON.stringify({ clicked: 'e863' }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const outcome = await publishEbayWithDecisions(
    freshListing({ id: '2026-12-23-sku12345' }),
    'draft',
    [],
    { decisions: fakeDecisions(), bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
  );

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(filled.some((f) => f.ref === 'e155' && f.value === 'CL-2026-12-23-sku12345'));
});

test('security gate returns needs_human and keeps tab open (never falls back)', async () => {
  let closed = false;
  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 303, url: 'https://www.ebay.com/splashui/captcha', title: 'Security Measure' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({ value: { url: 'https://www.ebay.com/splashui/captcha', title: 'Security Measure', bodySnippet: 'Please verify yourself' } }),
        stderr: '',
      };
    }
    if (cmd === 'tabs') closed = true;
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const outcome = await publishEbayWithDecisions(
    freshListing(),
    'draft',
    [],
    { decisions: fakeDecisions(), bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
  );

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'needs_human');
  assert.equal(closed, false, 'tab left open for human verification');
});

test('free-tier 429 rate limit or retry attempt falls back cleanly to browser agent', async () => {
  // Retry listing defers immediately so we never create a duplicate.
  const retry = await publishMercariWithDecisions(
    freshListing({ platforms: { ebay: platform('pending'), mercari: platform('publishing', { attempts: 2 }) } }),
    'draft',
    [],
    { decisions: fakeDecisions(), bin: '/fake/browse', run: async () => ({ code: 0, stdout: '{}', stderr: '' }), settleDelayMs: 0 },
  );
  assert.equal(retry.outcome, 'fallback');
  assert.match(retry.reason, /earlier attempt/i);

  // 429 rate limit during eBay editor preserves draftUrl in fallback!
  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 404, url: 'https://www.ebay.com/lstng?draftId=9999&mode=AddItem', title: 'Complete your listing' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return { code: 0, stdout: JSON.stringify({ value: { url: 'https://www.ebay.com/lstng?draftId=9999&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' } }), stderr: '' };
    }
    if (cmd === 'snapshot') {
      return {
        code: 0,
        stdout: '- textbox "Item title" [ref=e149]\n- group "Required"\n  - button "Brand — Required" [ref=e367]\n- option "A" [ref=e1]\n- option "B" [ref=e2]',
        stderr: '',
      };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const rateLimitedDecisions = fakeDecisions({
    batchDecide: async () => {
      throw new DecisionsRateLimitError('Quota exceeded');
    },
  });

  const fallback = await publishEbayWithDecisions(
    freshListing(),
    'draft',
    [],
    { decisions: rateLimitedDecisions, bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
  );
  assert.equal(fallback.outcome, 'fallback');
  assert.equal(fallback.draftUrl, 'https://www.ebay.com/lstng?draftId=9999&mode=AddItem');
  assert.match(fallback.reason, /Quota exceeded/i);
});

test('BrowseClient.snapshot defaults to maxItems 200, forwards find/context/interactive, and findSectionNodes stops at container boundaries', async () => {
  const seen: { cmd: string; payload: Record<string, unknown>; timeoutMs: number }[] = [];
  const client = new BrowseClient({
    bin: '/fake/browse',
    run: async (_bin, args, timeoutMs) => {
      seen.push({ cmd: args[0]!, payload: JSON.parse(args[2] ?? '{}') as Record<string, unknown>, timeoutMs });
      if (args[0] === 'navigate') {
        return { code: 0, stdout: JSON.stringify({ tab: 7, url: 'https://example.com', title: 'Ex' }), stderr: '' };
      }
      return { code: 0, stdout: '- button "Ok" [ref=e1]', stderr: '' };
    },
  });

  await client.navigate({ url: 'https://example.com' });
  await client.snapshot(7);
  await client.snapshot(7, { find: 'Item price', context: 3, interactive: true, maxItems: 100 });

  assert.equal(seen[0]?.cmd, 'navigate');
  assert.equal(seen[0]?.payload['timeout'], 25_000);
  assert.equal(seen[0]?.timeoutMs, 35_000);
  assert.equal(seen[1]?.payload['maxItems'], 200);
  assert.equal(seen[2]?.payload['find'], 'Item price');
  assert.equal(seen[2]?.payload['context'], 3);
  assert.equal(seen[2]?.payload['interactive'], true);
  assert.equal(seen[2]?.payload['maxItems'], 100);

  const tree = parseSnapshot(
    [
      '  - group "Required"',
      '    - button "Brand" [ref=e1]',
      '    - button "Kleenex" [ref=e2 expanded=false]',
      '  - button "Outside Group" [ref=e3]',
      '  - dialog "Category"',
      '    - button "Inside Dialog" [ref=e4]',
      '  - button "After Dialog" [ref=e5]',
    ].join('\n'),
  );
  assert.deepEqual(
    findSectionNodes(tree, 'group', /^required$/i).map((n) => n.name),
    ['Brand', 'Kleenex'],
  );
  assert.deepEqual(
    findSectionNodes(tree, 'dialog', /category/i).map((n) => n.name),
    ['Inside Dialog'],
  );
});

test('publishEbayWithDecisions handles real >100-line editor, nested Additional (optional), paired specifics, flaws in Condition description, and find fallback', async () => {
  const fillerLines = Array.from({ length: 42 }, (_, i) => `        - button "Optional field ${i + 1}" [ref=e${500 + i} expanded=false]`);
  const fullEditorLines = [
    '- heading "Complete your listing" [level=1]',
    '  - heading "Photos & Video" [level=2]',
    '    - button "Add" [ref=e241]',
    '  - heading "Title" [level=2]',
    '    - textbox "Item title" [ref=e256]',
    '  - heading "Item specifics" [level=2]',
    '    - group "Required" [10 controls]',
    '      - heading "Required" [level=3]',
    '      - button "Brand" [ref=e260]',
    '      - button "Brand" [ref=e261 expanded=false]',
    '        - button "Kleenex" [ref=e261a]',
    '      - button "Type" [ref=e262]',
    '      - button "Tissue Box" [ref=e263 expanded=false]',
    '      - group "Additional (optional)" [36 controls]',
    '        - heading "Additional (optional)" [level=3]',
    ...fillerLines,
    '      - button "Show more" [ref=e282 expanded=false]',
    '  - heading "Condition" [level=2]',
    '    - heading "Item condition" [level=3]',
    '      - button "Used Item condition" [ref=e283]',
    '      - textbox "Condition description" [ref=e285]',
    '  - heading "Description" [level=2]',
    '    - iframe "Description" [ref=e290]',
    '      - textbox "Description" [ref=e291]',
    '  - heading "Pricing" [level=2]',
    '    - button "Format Buy It Now" [ref=e294 expanded=false]',
    '    - textbox "Item price" [ref=e295]',
    ...Array.from({ length: 45 }, (_, i) => `    - button "Extra row ${i + 1}" [ref=e${700 + i}]`),
    '  - heading "List it for free." [level=2]',
    '    - button "List it" [ref=e334]',
    '    - button "Save for later" [ref=e335]',
  ];
  assert.ok(fullEditorLines.length > 100);
  assert.ok(fullEditorLines.findIndex((l) => l.includes('Item price')) > 50);
  assert.ok(fullEditorLines.findIndex((l) => l.includes('Save for later')) > 100);

  let saved = false;
  let brandFilled = false;
  let omitTailInFullSnap = true;
  const filled: { ref?: string; value?: string }[] = [];
  const clicked: string[] = [];
  const snapshotPayloads: Record<string, unknown>[] = [];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 505, url: 'https://www.ebay.com/lstng?draftId=5304621266202&mode=AddItem', title: 'eBay' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', bodySnippet: 'Draft saved' }
            : { url: 'https://www.ebay.com/lstng?draftId=5304621266202&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      snapshotPayloads.push(payload);
      if (saved) return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
      if (typeof payload['find'] === 'string') {
        const needle = payload['find'].toLowerCase();
        const matches = fullEditorLines.filter((l) => l.toLowerCase().includes(needle));
        return { code: 0, stdout: matches.join('\n'), stderr: '' };
      }
      const lines = fullEditorLines.map((l) =>
        brandFilled && l.includes('ref=e261 expanded=false') ? '      - button "Kleenex" [ref=e261 expanded=false]' : l,
      );
      if (omitTailInFullSnap) {
        return {
          code: 0,
          stdout: lines.filter((l) => !l.includes('Item price') && !l.includes('Save for later')).join('\n'),
          stderr: '',
        };
      }
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (cmd === 'fill') {
      filled.push({ ref: payload['ref'] as string | undefined, value: payload['value'] as string | undefined });
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e261a') brandFilled = true;
      if (ref === 'e335') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  let decisionCalls = 0;
  const kleenex = freshListing({
    draft: {
      title: 'Kleenex Facial Tissue Cube Box Tropical Toucan Bird Print Colorful',
      description: '',
      price: 7,
      condition: 'Good',
      categoryHint: 'Home > Household Supplies > Facial Tissues',
      shippingTier: 'small',
      brand: 'Kleenex',
      flaws: 'Box is opened and in use',
    },
  });

  const outcome = await publishEbayWithDecisions(kleenex, 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions({
      batchDecide: async (input, choices, nouls) => {
        decisionCalls += 1;
        return fakeDecisions().batchDecide(input, choices, nouls);
      },
    }),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.equal(outcome.result.url, 'https://www.ebay.com/lstng?draftId=5304621266202&mode=AddItem');
  assert.equal(decisionCalls, 0, 'exact Brand quick-pick clicked directly and Additional (optional) ignored');
  assert.ok(clicked.includes('e261a'), 'clicked Kleenex quick-pick chip');
  assert.ok(!clicked.some((ref) => /^e5\d\d$/.test(ref)), 'never clicked optional specifics');
  assert.deepEqual(filled.find((f) => f.ref === 'e285')?.value, 'Box is opened and in use');
  assert.equal(filled.find((f) => f.ref === 'e291'), undefined, 'left Description blank in draft mode');
  assert.deepEqual(filled.find((f) => f.ref === 'e295')?.value, '7');
  assert.ok(clicked.includes('e335'), 'clicked Save for later via focused find fallback');
  assert.ok(snapshotPayloads.some((p) => p['find'] === 'Item price'));
  assert.ok(snapshotPayloads.some((p) => p['find'] === 'Save for later'));
  assert.ok(snapshotPayloads.every((p) => typeof p['maxItems'] === 'number'));
});

test('publishMercariWithDecisions uses category search past line 57, refreshes brand after category change, handles Got it overlay and unnamed carrier radios', async () => {
  let categoryPicked = false;
  let dialog: 'none' | 'category' | 'shipping_weight' | 'shipping_carriers' = 'none';
  let searchQuery = '';
  let gotItPending = true;
  let shippingNeedsReclick = true;
  let shippingUpdated = false;
  let smartOn = false;
  let saved = false;
  const searchTermsTried: string[] = [];
  let carrierOptionsSeen: string[] = [];
  const clicked: string[] = [];

  const baseFormLines = () => [
    '- heading "List an item" [level=1]',
    '  - button "Cover photo thumbnail" [ref=e24]',
    '  - textbox "Title" [ref=e2]',
    '  - textbox "Description" [ref=e3]',
    categoryPicked
      ? '  - button "Other > Daily & travel items > Household supplies" [ref=e199]'
      : '  - button "Home > Home decor > Home decor accents" [ref=e26]',
    '  - textbox "Select brand" [ref=e5]',
    ...(categoryPicked
      ? ['  - checkbox "Kleenex" [ref=e200 checked]', '  - checkbox "No brand / Not sure" [ref=e33 unchecked]']
      : ['  - checkbox "Target" [ref=e28 unchecked]', '  - checkbox "No brand / Not sure" [ref=e33 unchecked]']),
    '  - radiogroup "Condition"',
    '    - radio "New New with tags." [ref=e6 unchecked]',
    '    - radio "Good Gently used." [ref=e8 unchecked]',
    shippingUpdated
      ? '  - textbox "SelectShipping" [ref=e14 readonly value="USPS Ground Advantage"]'
      : '  - textbox "SelectShipping" [ref=e14 readonly value="UPS Ground Saver"]',
    shippingUpdated
      ? '  - p "Up to 1 lb | 1 - 7 days | Buyer pays $7.99"'
      : '  - p "Up to 2 lb | 2 - 8 days | Buyer pays $8.49"',
    '  - textbox "(min $1/max $2000)" [ref=e22]',
    smartOn ? '  - button "ON" [ref=e29]' : '  - button "OFF" [ref=e29]',
    '  - button "Save draft" [ref=e18]',
    '  - button "List" [ref=e19]',
  ];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 606, url: 'https://www.mercari.com/sell/', title: 'Mercari' }), stderr: '' };
    }
    if (cmd === 'eval') {
      const expr = String(payload['expression'] ?? '');
      if (expr.includes('/sell/draft/')) {
        return { code: 0, stdout: JSON.stringify({ value: 'https://www.mercari.com/sell/draft/kleenex123/' }), stderr: '' };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.mercari.com/mypage/listings/draft/action-required/', title: 'Drafts', bodySnippet: 'Kleenex Facial Tissue' }
            : { url: 'https://www.mercari.com/sell/', title: 'List an item', bodySnippet: 'Product info' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (saved) {
        return { code: 0, stdout: '- link "Kleenex Facial Tissue Cube Box (Edit)" [ref=e253]', stderr: '' };
      }
      const lines = baseFormLines();
      if (dialog === 'category') {
        lines.push('  - dialog');
        lines.push('    - button "Close" [ref=e38]');
        lines.push('    - searchbox "Search categories" [ref=e39]');
        if (/household/i.test(searchQuery)) {
          lines.push('    - button "Clear input" [ref=e64]');
          lines.push('    - button "Home > Cleaning supplies > Household cleaners" [ref=e79]');
          lines.push('    - button "Other > Daily & travel items > Household supplies" [ref=e80]');
        } else if (searchQuery) {
          lines.push('    - button "Clear input" [ref=e64]');
          lines.push('    - p "No results found"');
        } else {
          lines.push('    - button "Home" [ref=e92]');
          lines.push('    - button "Other" [ref=e98]');
        }
      } else if (dialog === 'shipping_weight') {
        lines.push('  - dialog "Shipping"');
        lines.push('    - textbox "0" [ref=e216]');
        lines.push('    - textbox "0" [ref=e217]');
        lines.push('    - radio "Yes" [ref=e219 unchecked]');
        lines.push('    - button "Next" [ref=e221]');
      } else if (dialog === 'shipping_carriers') {
        lines.push('  - dialog "Shipping"');
        lines.push('    - radio [ref=e229 unchecked]');
        lines.push('    - p "USPS Ground Advantage"');
        lines.push('    - heading "$7.99 $8.99 | 1 - 7 days" [level=5]');
        lines.push('    - radio [ref=e230 unchecked]');
        lines.push('    - p "UPS Ground Saver"');
        lines.push('    - heading "$8.09 $9.79 | 2 - 8 days" [level=5]');
        lines.push('    - button "Save" [ref=e239]');
      } else if (!gotItPending && !shippingNeedsReclick) {
        // nothing extra
      }
      if (gotItPending && clicked.includes('e14')) {
        lines.push('  - button "Got it" [ref=e210]');
      }
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (cmd === 'fill') {
      if (payload['ref'] === 'e39') {
        searchQuery = String(payload['value'] ?? '');
        searchTermsTried.push(searchQuery);
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e26') {
        dialog = 'category';
        searchQuery = '';
      } else if (ref === 'e80') {
        categoryPicked = true;
        dialog = 'none';
      } else if (ref === 'e14') {
        if (gotItPending) {
          // first click shows Got it overlay
        } else if (shippingNeedsReclick) {
          shippingNeedsReclick = false;
          dialog = 'shipping_weight';
        }
      } else if (ref === 'e210') {
        gotItPending = false;
      } else if (ref === 'e221') {
        dialog = 'shipping_carriers';
      } else if (ref === 'e239') {
        shippingUpdated = true;
        dialog = 'none';
      } else if (ref === 'e18') {
        saved = true;
      }
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const decisions = fakeDecisions({
    batchDecide: async (_input, choices, nouls = []) => {
      const choiceOut: BatchDecisionResult['choices'] = {};
      for (const spec of choices) {
        if (spec.id === 'carrier') carrierOptionsSeen = [...spec.options];
        const idx = spec.options.findIndex((o) =>
          spec.id === 'category_search'
            ? /household supplies/i.test(o)
            : spec.id === 'carrier'
              ? /USPS Ground Advantage/i.test(o)
              : /good/i.test(o),
        );
        choiceOut[spec.id] = {
          selected: idx >= 0 ? spec.options[idx]! : null,
          selectedIndex: idx >= 0 ? idx : null,
          confidence: idx >= 0 ? 0.92 : 0.3,
          probability: idx >= 0 ? 0.92 : 0.3,
        };
      }
      const noulOut: BatchDecisionResult['nouls'] = {};
      for (const spec of nouls) {
        const reject = spec.id === 'category_ok' || (spec.id === 'shipping_ok' && !shippingUpdated);
        noulOut[spec.id] = { yes: !reject, probability: reject ? 0.1 : 0.95, confidence: 0.95 };
      }
      return { choices: choiceOut, nouls: noulOut };
    },
  });

  const kleenex = freshListing({
    draft: {
      title: 'Kleenex Facial Tissue Cube Box Tropical Toucan Bird Print Colorful',
      description: '',
      price: 7,
      condition: 'Good',
      categoryHint: 'Home > Household Supplies > Facial Tissues',
      shippingTier: 'small',
      brand: 'Kleenex',
    },
  });

  const outcome = await publishMercariWithDecisions(kleenex, 'draft', ['/tmp/01.jpg'], {
    decisions,
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.equal(outcome.result.url, 'https://www.mercari.com/sell/draft/kleenex123/');
  assert.deepEqual(searchTermsTried.slice(0, 2), ['Facial Tissues', 'Household Supplies']);
  assert.ok(clicked.includes('e80'), 'picked Household supplies from category search');
  assert.ok(!clicked.includes('e200'), 'did not re-click already-checked Kleenex checkbox');
  assert.ok(clicked.includes('e210'), 'dismissed Got it overlay');
  assert.ok(clicked.includes('e229'), 'clicked USPS Ground Advantage radio');
  assert.deepEqual(carrierOptionsSeen, [], 'picked cheapest priced carrier deterministically without calling Gemini Decision 2');
  assert.equal(clicked.filter((r) => r === 'e14').length, 2, 're-clicked SelectShipping after Got it dismissed');
});

test('publishMercariWithDecisions backtracks once when category search returns no results and first branch has low confidence', async () => {
  let view: 'form' | 'root' | 'home' | 'other' | 'daily' | 'done' = 'form';
  const clicked: string[] = [];
  let saved = false;
  let clearedSearch = false;

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 707, url: 'https://www.mercari.com/sell/', title: 'Mercari' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.mercari.com/mypage/listings/draft/ready-to-list/', title: 'Drafts', bodySnippet: 'Kleenex' }
            : { url: 'https://www.mercari.com/sell/', title: 'List an item', bodySnippet: 'Form' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (saved) return { code: 0, stdout: '- link "Kleenex Facial Tissue Cube Box (Edit)" [ref=e253]', stderr: '' };
      const lines = [
        '- button "Cover photo thumbnail" [ref=e24]',
        '- textbox "Title" [ref=e2]',
        view === 'done'
          ? '- button "Other > Daily & travel items > Household supplies" [ref=e199]'
          : '- button "Home > Home decor > Home decor accents" [ref=e26]',
        '- checkbox "No brand / Not sure" [ref=e33 unchecked]',
        '- radiogroup "Condition"',
        '  - radio "Good Gently used." [ref=e8 unchecked]',
        '- textbox "SelectShipping" [ref=e14 readonly value="USPS Ground Advantage"]',
        '- p "Up to 1 lb | 1 - 7 days | Buyer pays $7.48"',
        '- textbox "(min $1/max $2000)" [ref=e22]',
        '- button "Save draft" [ref=e18]',
      ];
      if (view === 'root') {
        lines.push('- dialog');
        lines.push('  - button "Close" [ref=e38]');
        lines.push('  - searchbox "Search categories" [ref=e39]');
        if (!clearedSearch) {
          lines.push('  - button "Clear input" [ref=e64]');
          lines.push('  - p "No results found"');
        } else {
          lines.push('  - button "Home" [ref=e92]');
          lines.push('  - button "Other" [ref=e98]');
        }
      } else if (view === 'home') {
        lines.push('- dialog');
        lines.push('  - button "Back" [ref=e103]');
        lines.push('  - button "Kitchen Bakeware" [ref=e105]');
        lines.push('  - button "Bedding" [ref=e130]');
      } else if (view === 'other') {
        lines.push('- dialog');
        lines.push('  - button "Back" [ref=e180]');
        lines.push('  - button "Daily & travel items" [ref=e181]');
        lines.push('  - button "Automotive" [ref=e182]');
      } else if (view === 'daily') {
        lines.push('- dialog');
        lines.push('  - button "Back" [ref=e180]');
        lines.push('  - button "Household supplies" [ref=e191]');
      }
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e26') view = 'root';
      else if (ref === 'e64') clearedSearch = true;
      else if (ref === 'e92') view = 'home';
      else if (ref === 'e103') view = 'root';
      else if (ref === 'e98') view = 'other';
      else if (ref === 'e181') view = 'daily';
      else if (ref === 'e191') view = 'done';
      else if (ref === 'e18') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const decisions = fakeDecisions({
    batchDecide: async (_input, choices, nouls = []) => {
      const choiceOut: BatchDecisionResult['choices'] = {};
      for (const spec of choices) {
        if (spec.id === 'category_step') {
          if (spec.options.includes('Home')) {
            const idx = spec.options.indexOf('Home');
            choiceOut[spec.id] = { selected: 'Home', selectedIndex: idx, confidence: 0.72, probability: 0.72 };
          } else if (spec.options.includes('Kitchen Bakeware')) {
            choiceOut[spec.id] = { selected: null, selectedIndex: null, confidence: 0.9, probability: 0.9 };
          } else {
            const idx = Math.max(0, spec.options.findIndex((o) => /other|daily|household/i.test(o)));
            choiceOut[spec.id] = {
              selected: spec.options[idx] ?? null,
              selectedIndex: spec.options[idx] ? idx : null,
              confidence: 0.93,
              probability: 0.93,
            };
          }
        } else {
          const idx = Math.max(0, spec.options.findIndex((o) => /good/i.test(o)));
          choiceOut[spec.id] = {
            selected: spec.options[idx] ?? null,
            selectedIndex: spec.options[idx] ? idx : null,
            confidence: 0.94,
            probability: 0.94,
          };
        }
      }
      const noulOut: BatchDecisionResult['nouls'] = {};
      for (const spec of nouls) {
        const reject = spec.id === 'category_ok';
        noulOut[spec.id] = { yes: !reject, probability: reject ? 0.1 : 0.95, confidence: 0.95 };
      }
      return { choices: choiceOut, nouls: noulOut };
    },
  });

  const kleenex = freshListing({
    draft: {
      title: 'Kleenex Facial Tissue Cube Box',
      description: '',
      price: 7,
      condition: 'Good',
      categoryHint: 'Home > Household Supplies > Facial Tissues',
      shippingTier: 'small',
    },
  });

  const outcome = await publishMercariWithDecisions(kleenex, 'draft', ['/tmp/01.jpg'], {
    decisions,
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(clicked.includes('e64'), 'cleared failed search to restore All Categories');
  assert.ok(clicked.includes('e92'), 'tried Home branch first');
  assert.ok(clicked.includes('e103'), 'backtracked out of Home');
  assert.ok(clicked.includes('e98'), 'selected Other after backtracking');
  assert.ok(clicked.includes('e191'), 'selected Household supplies leaf');
});

test('publishMercariWithDecisions opens shipping modal for exact weight/dimensions, fills L/W/H, and picks cheapest carrier deterministically', async () => {
  let dialog: 'none' | 'weight' | 'dims' | 'carriers' = 'none';
  let saved = false;
  let carrierDecisionAsked = false;
  const filledFields: { ref?: string; value?: string }[] = [];
  const clicked: string[] = [];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 801, url: 'https://www.mercari.com/sell/', title: 'Mercari' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.mercari.com/mypage/listings/draft/', title: 'Drafts', bodySnippet: 'Jacket' }
            : { url: 'https://www.mercari.com/sell/', title: 'List an item', bodySnippet: 'Product info' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (saved) return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
      const lines = [
        '- button "Cover photo thumbnail" [ref=e20]',
        '- textbox "Title" [ref=e2]',
        '- button "Clothing > Coats & Jackets" [ref=e31]',
        '- checkbox "No brand / Not sure" [ref=e33 unchecked]',
        '- radiogroup "Condition"',
        '  - radio "Good Gently used." [ref=e8 unchecked]',
        '- textbox "SelectShipping" [ref=e14 readonly value="USPS Ground Advantage"]',
        '- p "Up to 2 lb | Buyer pays $9.99"',
        '- textbox "(min $1/max $2000)" [ref=e22]',
        '- button "Save draft" [ref=e18]',
      ];
      if (dialog === 'weight') {
        lines.push('- dialog "Shipping"');
        lines.push('  - textbox "0" [ref=e301]');
        lines.push('  - textbox "0" [ref=e302]');
        lines.push('  - p "Does it fit in a shoebox?"');
        lines.push('  - radio "Yes" [ref=e303 unchecked]');
        lines.push('  - radio "No" [ref=e304 unchecked]');
        lines.push('  - button "Next" [ref=e305]');
      } else if (dialog === 'dims') {
        lines.push('- dialog "Package dimensions"');
        lines.push('  - textbox "Length" [ref=e310]');
        lines.push('  - textbox "Width" [ref=e311]');
        lines.push('  - textbox "Height" [ref=e312]');
        lines.push('  - button "Next" [ref=e313]');
      } else if (dialog === 'carriers') {
        lines.push('- dialog "Shipping"');
        lines.push('  - radio [ref=e320 unchecked]');
        lines.push('  - p "USPS Ground Advantage"');
        lines.push('  - heading "$8.99 $10.49 | 1 - 7 days" [level=5]');
        lines.push('  - radio [ref=e321 unchecked]');
        lines.push('  - p "FedEx Ground Economy"');
        lines.push('  - heading "$6.99 $8.99 | 2 - 8 days" [level=5]');
        lines.push('  - button "Save" [ref=e322]');
      }
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (cmd === 'fill') {
      if (Array.isArray(payload['fields'])) {
        for (const f of payload['fields'] as { ref?: string; value?: string }[]) filledFields.push(f);
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e14') dialog = 'weight';
      else if (ref === 'e305') dialog = 'dims';
      else if (ref === 'e313') dialog = 'carriers';
      else if (ref === 'e322') dialog = 'none';
      else if (ref === 'e18') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const decisions = fakeDecisions({
    batchDecide: async (input, choices, nouls = []) => {
      if (choices.some((c) => c.id === 'carrier')) carrierDecisionAsked = true;
      assert.ok(!nouls.some((n) => n.id === 'shipping_ok'), 'shipping_ok must be skipped when exact measurements are set');
      return fakeDecisions().batchDecide(input, choices, nouls);
    },
  });

  const item = freshListing({
    draft: {
      ...DRAFT,
      title: 'Winter Coat',
      categoryHint: 'Clothing > Coats & Jackets',
      shippingTier: 'medium',
      weight: { lbs: 1, oz: 4.5 },
      dimensions: { length: 15.2, width: 11, height: 6.1 },
    },
  });

  const outcome = await publishMercariWithDecisions(item, 'draft', ['/tmp/01.jpg'], {
    decisions,
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.equal(carrierDecisionAsked, false, 'cheapest priced carrier selected deterministically without LLM call');
  assert.deepEqual(
    filledFields.filter((f) => ['e301', 'e302'].includes(f.ref ?? '')),
    [
      { ref: 'e301', value: '1' },
      { ref: 'e302', value: '5' },
    ],
  );
  assert.deepEqual(
    filledFields.filter((f) => ['e310', 'e311', 'e312'].includes(f.ref ?? '')),
    [
      { ref: 'e310', value: '16' },
      { ref: 'e311', value: '11' },
      { ref: 'e312', value: '7' },
    ],
  );
  assert.ok(clicked.includes('e304'), 'picked No for shoebox since 15.2x11x6.1 exceeds 14x10x6');
  assert.ok(clicked.includes('e321'), 'picked cheaper FedEx Ground Economy ($6.99 < $8.99)');
});

test('publishMercariWithDecisions falls back to Gemini Decision 2 when carrier labels have no prices', async () => {
  let dialog: 'none' | 'carriers' = 'none';
  let carrierDecisionAsked = false;
  let saved = false;
  const clicked: string[] = [];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 802, url: 'https://www.mercari.com/sell/', title: 'Mercari' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.mercari.com/mypage/listings/draft/', title: 'Drafts', bodySnippet: 'Item' }
            : { url: 'https://www.mercari.com/sell/', title: 'List an item', bodySnippet: 'Product info' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (saved) return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
      const lines = [
        '- button "Cover photo thumbnail" [ref=e20]',
        '- textbox "Title" [ref=e2]',
        '- button "Toys > Plush" [ref=e31]',
        '- checkbox "No brand / Not sure" [ref=e33 unchecked]',
        '- radiogroup "Condition"',
        '  - radio "Good Gently used." [ref=e8 unchecked]',
        '- textbox "SelectShipping" [ref=e14 readonly value=""]',
        '- textbox "(min $1/max $2000)" [ref=e22]',
        '- button "Save draft" [ref=e18]',
      ];
      if (dialog === 'carriers') {
        lines.push('- dialog "Shipping"');
        lines.push('  - radio "USPS Economy" [ref=e401 unchecked]');
        lines.push('  - radio "UPS Express" [ref=e402 unchecked]');
        lines.push('  - button "Save" [ref=e403]');
      }
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e14') dialog = 'carriers';
      else if (ref === 'e403') dialog = 'none';
      else if (ref === 'e18') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const decisions = fakeDecisions({
    batchDecide: async (input, choices, nouls = []) => {
      if (choices.some((c) => c.id === 'carrier')) carrierDecisionAsked = true;
      return fakeDecisions().batchDecide(input, choices, nouls);
    },
  });

  const outcome = await publishMercariWithDecisions(freshListing(), 'draft', ['/tmp/01.jpg'], {
    decisions,
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(carrierDecisionAsked, true, 'falls back to Gemini Decision 2 when carrier prices are unavailable');
  assert.ok(clicked.includes('e401'));
});

test('publishEbayWithDecisions overwrites weight, fills package L/W/H ignoring Sleeve Length, picks cheapest eligible service, and allows Media Mail for books', async () => {
  const runCase = async (draftOverrides: Partial<typeof DRAFT>, services: string[]) => {
    let dialogOpen = false;
    let saved = false;
    const filledFields: { ref?: string; value?: string }[] = [];
    const clicked: string[] = [];

    const runner: BrowseCommandRunner = async (_bin, args) => {
      const cmd = args[0]!;
      const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
      if (cmd === 'navigate') {
        return { code: 0, stdout: JSON.stringify({ tab: 901, url: 'https://www.ebay.com/lstng?draftId=777&mode=AddItem', title: 'eBay' }), stderr: '' };
      }
      if (cmd === 'eval') {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: saved
              ? { url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', bodySnippet: 'Draft saved' }
              : { url: 'https://www.ebay.com/lstng?draftId=777&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'snapshot') {
        if (saved) return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
        const lines = [
          '- textbox "Item title" [ref=e149]',
          '- textbox "Sleeve Length" [ref=e190]',
          '- button "Format Buy It Now" [ref=e640]',
          '- textbox "Item price" [ref=e641]',
          '- group "Shipping"',
          '  - textbox "Enter weight in pounds" [ref=e701 value="9"]',
          '  - textbox "Enter weight in ounces" [ref=e702 value="9"]',
          '  - textbox "Length" [ref=e703]',
          '  - textbox "Width" [ref=e704]',
          '  - textbox "Height" [ref=e705]',
          '  - button "Primary shipping service" [ref=e706]',
          '- button "Save for later" [ref=e863]',
        ];
        if (dialogOpen) {
          lines.push('- dialog "Select shipping service"');
          services.forEach((svc, idx) => {
            lines.push(`  - radio "${svc}" [ref=e${800 + idx} unchecked]`);
          });
          lines.push('  - button "Save" [ref=e850]');
        }
        return { code: 0, stdout: lines.join('\n'), stderr: '' };
      }
      if (cmd === 'fill') {
        if (Array.isArray(payload['fields'])) {
          for (const f of payload['fields'] as { ref?: string; value?: string }[]) filledFields.push(f);
        }
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (cmd === 'click') {
        const ref = String(payload['ref'] ?? '');
        clicked.push(ref);
        if (ref === 'e706') dialogOpen = true;
        else if (ref === 'e850') dialogOpen = false;
        else if (ref === 'e863') saved = true;
        return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };

    const outcome = await publishEbayWithDecisions(
      freshListing({ draft: { ...DRAFT, ...draftOverrides } }),
      'draft',
      [],
      { decisions: fakeDecisions(), bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
    );
    return { outcome, filledFields, clicked };
  };

  // Jacket skips Media Mail and Flat Rate Box, picks USPS Ground Advantage ($6-$8 midpoint $7 < $9)
  const jacket = await runCase(
    {
      title: 'Patagonia Fleece Jacket',
      categoryHint: 'Clothing > Coats & Jackets',
      weight: { lbs: 1, oz: 4 },
      dimensions: { length: 12, width: 10, height: 4 },
    },
    [
      'USPS Media Mail — $4.63',
      'USPS Priority Mail Flat Rate Box — $10.00',
      'UPS Ground — $8.00 - $10.00',
      'USPS Ground Advantage — $6.00 - $8.00',
    ],
  );
  assert.equal(jacket.outcome.outcome, 'done');
  assert.deepEqual(
    jacket.filledFields.filter((f) => ['e701', 'e702'].includes(f.ref ?? '')),
    [
      { ref: 'e701', value: '1' },
      { ref: 'e702', value: '4' },
    ],
    'overwrote pre-filled 9 lb 9 oz weight',
  );
  assert.deepEqual(
    jacket.filledFields.filter((f) => ['e703', 'e704', 'e705'].includes(f.ref ?? '')),
    [
      { ref: 'e703', value: '12' },
      { ref: 'e704', value: '10' },
      { ref: 'e705', value: '4' },
    ],
  );
  assert.ok(!jacket.filledFields.some((f) => f.ref === 'e190'), 'ignored Item Specific Sleeve Length');
  assert.ok(jacket.clicked.includes('e803'), 'selected USPS Ground Advantage ($7 midpoint)');

  // Book DOES pick Media Mail ($4.63)
  const book = await runCase(
    {
      title: 'Dune Hardcover Book',
      categoryHint: 'Books & Magazines > Books',
      weight: { lbs: 1, oz: 8 },
      dimensions: { length: 10, width: 7, height: 2 },
    },
    ['USPS Ground Advantage — $6.00 - $8.00', 'USPS Media Mail — $4.63'],
  );
  assert.equal(book.outcome.outcome, 'done');
  assert.ok(book.clicked.includes('e801'), 'selected Media Mail for a book');
});

test('publishEbayWithDecisions falls back cleanly with draftUrl when dimension or shipping service controls are missing', async () => {
  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 909, url: 'https://www.ebay.com/lstng?draftId=888&mode=AddItem', title: 'eBay' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({ value: { url: 'https://www.ebay.com/lstng?draftId=888&mode=AddItem', title: 'eBay', bodySnippet: 'Editor' } }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      return {
        code: 0,
        stdout: [
          '- textbox "Item title" [ref=e149]',
          '- button "Format Buy It Now" [ref=e640]',
          '- textbox "Item price" [ref=e641]',
          '- textbox "Enter weight in pounds" [ref=e701]',
          '- textbox "Enter weight in ounces" [ref=e702]',
        ].join('\n'),
        stderr: '',
      };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const missingDims = await publishEbayWithDecisions(
    freshListing({
      draft: {
        ...DRAFT,
        weight: { lbs: 1, oz: 0 },
        dimensions: { length: 12, width: 10, height: 4 },
      },
    }),
    'draft',
    [],
    { decisions: fakeDecisions(), bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
  );
  assert.equal(missingDims.outcome, 'fallback');
  assert.equal(missingDims.draftUrl, 'https://www.ebay.com/lstng?draftId=888&mode=AddItem');
  assert.match(missingDims.reason, /dimension inputs not found/i);

  const missingService = await publishEbayWithDecisions(
    freshListing({
      draft: {
        ...DRAFT,
        weight: { lbs: 1, oz: 0 },
      },
    }),
    'draft',
    [],
    { decisions: fakeDecisions(), bin: '/fake/browse', run: runner, includeCoverPhoto: false, settleDelayMs: 0 },
  );
  assert.equal(missingService.outcome, 'fallback');
  assert.equal(missingService.draftUrl, 'https://www.ebay.com/lstng?draftId=888&mode=AddItem');
  assert.match(missingService.reason, /shipping service selector not found/i);
});

test('decision publishers omit keepOpen, use unique cl-* groups, close group on finish/timeout, fallback to closeTab, and skip when disconnected', async () => {
  // 1. Mercari navigate timeout after creating a tab still closes the unique group (and never sets keepOpen)
  const timeoutCalls: { cmd: string; payload: Record<string, unknown> }[] = [];
  const timeoutRunner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2]!) as Record<string, unknown>;
    timeoutCalls.push({ cmd, payload });
    if (cmd === 'navigate') return { code: 1, stdout: '', stderr: 'timed out waiting for page load' };
    return { code: 0, stdout: JSON.stringify({ closed: [1] }), stderr: '' };
  };
  const mercariTimeout = await publishMercariWithDecisions(freshListing(), 'draft', [], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: timeoutRunner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });
  assert.equal(mercariTimeout.outcome, 'fallback');
  assert.equal(timeoutCalls[0]!.payload['keepOpen'], undefined);
  const mercariGroup = timeoutCalls[0]!.payload['group'];
  assert.match(String(mercariGroup), /^cl-mercari-pub-[a-f0-9]{8}$/);
  assert.deepEqual(timeoutCalls[1], { cmd: 'tabs', payload: { action: 'close', group: mercariGroup } });

  // 2. Disconnected navigate skips close
  const discCalls: string[] = [];
  const discRunner: BrowseCommandRunner = async (_bin, args) => {
    discCalls.push(args[0]!);
    return { code: 1, stdout: '', stderr: 'Chrome is not connected' };
  };
  const discRes = await publishEbayWithDecisions(freshListing(), 'draft', [], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: discRunner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });
  assert.equal(discRes.outcome, 'done');
  assert.equal(discRes.result.status, 'error');
  assert.deepEqual(discCalls, ['navigate']);

  // 3. Fallback closes group, and falls back to closeTab(tab) when closeGroup fails
  const ebayCalls: { cmd: string; payload: Record<string, unknown> }[] = [];
  const fallbackRunner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2]!) as Record<string, unknown>;
    ebayCalls.push({ cmd, payload });
    if (cmd === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 912, url: 'https://www.ebay.com/other' }), stderr: '' };
    if (cmd === 'eval') return { code: 0, stdout: JSON.stringify({ value: { url: 'https://www.ebay.com/other', title: 'Other', bodySnippet: '' } }), stderr: '' };
    if (cmd === 'snapshot') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'tabs' && payload['group']) return { code: 1, stdout: '', stderr: 'group close failed' };
    return { code: 0, stdout: JSON.stringify({ closed: [912] }), stderr: '' };
  };
  const ebayFallback = await publishEbayWithDecisions(freshListing(), 'draft', [], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: fallbackRunner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });
  assert.equal(ebayFallback.outcome, 'fallback');
  assert.equal(ebayCalls[0]!.payload['keepOpen'], undefined);
  const ebayGroup = ebayCalls[0]!.payload['group'];
  assert.match(String(ebayGroup), /^cl-ebay-pub-[a-f0-9]{8}$/);
  assert.deepEqual(ebayCalls.slice(-2), [
    { cmd: 'tabs', payload: { action: 'close', group: ebayGroup } },
    { cmd: 'tabs', payload: { action: 'close', tab: 912 } },
  ]);
});

test('BrowseClient preserves tab metadata, logs non-zero close errors, and selectRunTabsToClose handles edge cases', async () => {
  const logs: string[] = [];
  const client = new BrowseClient({
    bin: '/fake/browse',
    log: (m) => logs.push(m),
    run: async (_bin, args) => {
      const payload = JSON.parse(args[2]!) as Record<string, unknown>;
      if (payload['action'] === 'list') {
        return {
          code: 0,
          stdout: JSON.stringify({
            tabs: [
              { tab: 10, url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', group: 'g1', opener: 9, lent: false, busy: false, handoff: { message: 'wait' }, keepOpen: true },
              { tab: 11, url: 'https://www.ebay.com/sh/ord', title: 'Orders', lent: true, busy: true },
            ],
          }),
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'tab already gone' };
    },
  });

  const listed = await client.listTabs();
  assert.deepEqual(listed, [
    { tab: 10, url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', group: 'g1', opener: 9, lent: false, busy: false, handoff: { message: 'wait' }, keepOpen: true },
    { tab: 11, url: 'https://www.ebay.com/sh/ord', title: 'Orders', lent: true, busy: true },
  ]);
  assert.equal(await client.closeTab(10), false);
  assert.equal(await client.closeTabs([10, 11]), false);
  assert.equal(await client.closeGroup('g1'), false);
  assert.equal(await client.closeTabs([]), true);
  assert.equal(logs.length, 3);
  for (const msg of logs) assert.match(msg, /tab already gone/);

  const selected = selectRunTabsToClose(
    [
      { tab: 1, url: 'https://www.ebay.com/itm/1', title: 'Old' },
      { tab: 2, url: 'https://www.ebay.com/itm/2', title: 'Grouped', group: 'run-a' },
      { tab: 3, url: 'https://other.example/x', title: 'Popup', opener: 2 },
      { tab: 4, url: 'https://other.example/y', title: 'Handoff popup', opener: 3, handoff: true },
      { tab: 5, url: 'https://www.ebay.com/itm/5', title: 'New ungrouped' },
      { tab: 6, url: 'https://www.ebay.com/itm/6', title: 'Lent', lent: true },
      { tab: 7, url: 'about:blank', title: 'Other group blank', group: 'run-b' },
      { tab: 8, url: 'about:blank', title: 'Free blank' },
    ],
    new Set(['1']),
    { group: 'run-a', hostPattern: /(?:^|\.)ebay\.com$/ },
  );
  assert.deepEqual(selected, [2, 3, 5, 8]);
});

test('publishEbayWithDecisions toggles Show HTML code and fills clean <br> HTML without <div> or &nbsp;', async () => {
  let htmlMode = false;
  let saved = false;
  const clicked: string[] = [];
  const filled: { ref?: string; value?: string }[] = [];

  const editorSnapshot = () =>
    [
      '- heading "Complete your listing" [level=1]',
      '  - heading "Photos & Video" [level=2]',
      '    - button "Add" [ref=e10]',
      '  - heading "Title" [level=2]',
      '    - textbox "Item title" [ref=e11]',
      '  - heading "Description" [level=2]',
      `    - checkbox "Show HTML code" [ref=e20 ${htmlMode ? 'checked' : 'unchecked'}]`,
      ...(htmlMode
        ? ['    - textbox "Description" [ref=e22]']
        : ['    - iframe "Description" [ref=e21]', '      - textbox "Description" [ref=e21a]']),
      '  - heading "Pricing" [level=2]',
      '    - button "Format Buy It Now" [ref=e30 expanded=false]',
      '    - textbox "Item price" [ref=e31]',
      '  - heading "List it for free." [level=2]',
      '    - button "Save for later" [ref=e40]',
    ].join('\n');

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 601, url: 'https://www.ebay.com/lstng?draftId=999&mode=AddItem', title: 'eBay' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', bodySnippet: 'Draft saved' }
            : { url: 'https://www.ebay.com/lstng?draftId=999&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (saved) return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
      return { code: 0, stdout: editorSnapshot(), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e20') htmlMode = !htmlMode;
      if (ref === 'e40') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    if (cmd === 'fill') {
      filled.push({ ref: payload['ref'] as string | undefined, value: payload['value'] as string | undefined });
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const listing = freshListing({
    draft: {
      title: 'Fisher-Price Little People Set',
      description: 'Pre-owned with play wear. \n\nTested  and\u00a0works. \n\nNo box included.',
      price: 25,
      condition: 'Good',
      categoryHint: 'Toys > Little People',
      shippingTier: 'medium',
    },
  });

  const outcome = await publishEbayWithDecisions(listing, 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(clicked.includes('e20'), 'clicked Show HTML code checkbox');
  assert.equal(filled.find((f) => f.ref === 'e21a'), undefined, 'did not fill rich-text iframe');
  assert.equal(
    filled.find((f) => f.ref === 'e22')?.value,
    'Pre-owned with play wear.<br><br>Tested and works.<br><br>No box included.',
  );
});

test('publishMercariWithDecisions polls for delayed thumbnails, handles late auto-category, dismisses brand dropdown, and navigates Select carrier / Save shipping', async () => {
  let uploadPolls = 0;
  let titleFilled = false;
  let conditionClicked = false;
  let brandDropdownOpen = false;
  let noBrandChecked = false;
  let shippingDialog: 'none' | 'weight' | 'carriers' = 'none';
  let shippingSaved = false;
  let saved = false;
  const pressedKeys: string[] = [];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 701, url: 'https://www.mercari.com/sell/', title: 'Mercari' }), stderr: '' };
    }
    if (cmd === 'eval') {
      const expr = String(payload['expression'] ?? '');
      if (expr.includes('/sell/draft/')) {
        return { code: 0, stdout: JSON.stringify({ value: 'https://www.mercari.com/sell/draft/delayed123/' }), stderr: '' };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.mercari.com/sell/draft/delayed123/', title: 'Draft', bodySnippet: 'Draft saved' }
            : { url: 'https://www.mercari.com/sell/', title: 'Sell on Mercari', bodySnippet: 'List an item' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'upload') {
      return { code: 0, stdout: JSON.stringify({ uploaded: 1 }), stderr: '' };
    }
    if (cmd === 'snapshot') {
      if (shippingDialog === 'weight') {
        return {
          code: 0,
          stdout: [
            '- dialog "Shipping"',
            '  - p "Package weight"',
            '  - textbox "1" [ref=e80]',
            '  - textbox "4" [ref=e81]',
            '  - button "Select carrier" [ref=e82]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (shippingDialog === 'carriers') {
        return {
          code: 0,
          stdout: [
            '- dialog "Shipping"',
            '  - radio "USPS Ground Advantage — $5.99" [ref=e90 unchecked]',
            '  - radio "UPS Ground — $8.99" [ref=e91 unchecked]',
            '  - button "Save shipping" [ref=e92]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (!titleFilled) uploadPolls += 1;
      const lines = [
        '- heading "List an item" [level=1]',
        ...(uploadPolls >= 3 ? ['  - button "Cover photo thumbnail" [ref=e24]'] : []),
        '  - textbox "Title" [ref=e2]',
        '  - textbox "Description" [ref=e3]',
        // Category auto-fills asynchronously only AFTER condition is clicked.
        conditionClicked
          ? '  - button "Toys & Collectibles > Action Figures & Accessories > Action Figures" [ref=e40]'
          : '  - button "Select category" [ref=e4]',
        '  - textbox "Select brand" [ref=e5]',
        ...(brandDropdownOpen ? ['  - option "Lord Jeff" [ref=e51]'] : []),
        `  - checkbox "No brand / Not sure" [ref=e33 ${noBrandChecked ? 'checked' : 'unchecked'}]`,
        '  - radiogroup "Condition"',
        `    - radio "Good" [ref=e8 ${conditionClicked ? 'checked' : 'unchecked'}]`,
        shippingSaved
          ? '  - textbox "SelectShipping" [ref=e14 readonly value="USPS Ground Advantage"]'
          : '  - textbox "SelectShipping" [ref=e14 readonly value="Add title and category"]',
        '  - textbox "(min $1/max $2000)" [ref=e22]',
        '  - button "OFF" [ref=e29]',
        '  - button "Save draft" [ref=e18]',
      ];
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (cmd === 'fill') {
      const fields = Array.isArray(payload['fields'])
        ? (payload['fields'] as { ref: string; value: string }[])
        : [{ ref: String(payload['ref'] ?? ''), value: String(payload['value'] ?? '') }];
      for (const f of fields) {
        if (f.ref === 'e2') titleFilled = true;
        if (f.ref === 'e5') brandDropdownOpen = f.value.length > 0;
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (cmd === 'press') {
      const key = String(payload['key'] ?? '');
      pressedKeys.push(key);
      if (key === 'Escape' || key === 'Tab') brandDropdownOpen = false;
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      if (ref === 'e8') conditionClicked = true;
      if (ref === 'e33') {
        if (brandDropdownOpen) {
          return { code: 1, stdout: '', stderr: 'Can\'t reach checkbox "No brand / Not sure": <li role="option">Lord Jeff</li>' };
        }
        noBrandChecked = true;
      }
      if (ref === 'e14') shippingDialog = 'weight';
      if (ref === 'e82') shippingDialog = 'carriers';
      if (ref === 'e92') {
        shippingDialog = 'none';
        shippingSaved = true;
      }
      if (ref === 'e18') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const decisions = fakeDecisions({
    batchDecide: async (_input, choices, nouls = []) => {
      const outChoices: BatchDecisionResult['choices'] = {};
      for (const spec of choices) {
        if (spec.id === 'brand_option' || spec.id === 'suggested_brand') {
          outChoices[spec.id] = { selected: null, selectedIndex: null, confidence: 0.9, probability: 0.9 };
        } else {
          outChoices[spec.id] = {
            selected: spec.options[0] ?? null,
            selectedIndex: spec.options[0] ? 0 : null,
            confidence: 0.9,
            probability: 0.9,
          };
        }
      }
      const outNouls: BatchDecisionResult['nouls'] = {};
      for (const spec of nouls) {
        outNouls[spec.id] = { yes: true, confidence: 0.9, probability: 0.9 };
      }
      return { choices: outChoices, nouls: outNouls };
    },
  });

  const listing = freshListing({
    draft: {
      title: 'Vintage Action Figure Lot',
      description: '',
      price: 22,
      condition: 'Good',
      brand: 'UnknownMaker',
      categoryHint: 'Toys > Action Figures',
      shippingTier: 'small',
      weight: { lbs: 0, oz: 12 },
    },
  });

  const outcome = await publishMercariWithDecisions(listing, 'draft', ['/tmp/01.jpg'], {
    decisions,
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(uploadPolls >= 3, 'polled until delayed thumbnail appeared');
  assert.ok(noBrandChecked, 'dismissed brand dropdown before clicking No brand / Not sure');
  assert.ok(pressedKeys.includes('Escape'), 'pressed Escape to dismiss brand dropdown');
  assert.ok(shippingSaved, 'completed Mercari shipping modal with Select carrier + Save shipping');
});

test('publishEbayWithDecisions finds spinbutton dimensions across focused snapshots and handles large Type dropdown with scaled confidence', async () => {
  let typeSelected = false;
  let brandSelected = false;
  let menuOpen: 'none' | 'type' | 'brand' = 'none';
  let shippingModalOpen = false;
  let saved = false;
  const filledDims: Record<string, string> = {};

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 702, url: 'https://www.ebay.com/lstng?draftId=777&mode=AddItem', title: 'eBay' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', bodySnippet: 'Draft saved' }
            : { url: 'https://www.ebay.com/lstng?draftId=777&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      const find = typeof payload['find'] === 'string' ? payload['find'].toLowerCase() : '';
      if (shippingModalOpen) {
        return {
          code: 0,
          stdout: [
            '- dialog "Shipping services"',
            '  - radio "USPS Ground Advantage — $5.85" [ref=e91 unchecked]',
            '  - button "Save" [ref=e95]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (menuOpen === 'type') {
        return {
          code: 0,
          stdout: [
            '- option "Action Figure" [ref=e51]',
            '- option "Action Figure Collection" [ref=e52]',
            '- option "Figurine" [ref=e53]',
            '- option "Playset" [ref=e54]',
            '- option "Doll" [ref=e55]',
            '- option "Plush" [ref=e56]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (menuOpen === 'brand') {
        return {
          code: 0,
          stdout: [
            '- option "Hasbro" [ref=e61]',
            '- option "Mattel" [ref=e62]',
            '- option "Does not apply" [ref=e63]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (find === 'length') {
        return { code: 0, stdout: '- spinbutton "Package length (in.)" [ref=e71]', stderr: '' };
      }
      if (find === 'width') {
        return { code: 0, stdout: '- spinbutton "Package width (in.)" [ref=e72]', stderr: '' };
      }
      if (find === 'height') {
        return { code: 0, stdout: '- spinbutton "Package height (in.)" [ref=e73]', stderr: '' };
      }
      return {
        code: 0,
        stdout: [
          '- textbox "Item title" [ref=e10]',
          '- group "Required"',
          '  - button "Type" [ref=e11]',
          `  - button "${typeSelected ? 'Action Figure' : 'Select'}" [ref=e12 expanded=false]`,
          '  - button "Brand" [ref=e13]',
          `  - button "${brandSelected ? 'Does not apply' : 'Select'}" [ref=e14 expanded=false]`,
          '- button "Format: Buy It Now" [ref=e20]',
          '- textbox "Item price" [ref=e21]',
          '- heading "Shipping" [level=2]',
          '  - spinbutton "Weight in pounds" [ref=e70]',
          '  - spinbutton "Weight in ounces" [ref=e70b]',
          '  - button "Primary shipping service" [ref=e80]',
          '- button "Save for later" [ref=e99]',
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      if (ref === 'e12') menuOpen = 'type';
      if (ref === 'e51') {
        typeSelected = true;
        menuOpen = 'none';
      }
      if (ref === 'e14') menuOpen = 'brand';
      if (ref === 'e63') {
        brandSelected = true;
        menuOpen = 'none';
      }
      if (ref === 'e80') shippingModalOpen = true;
      if (ref === 'e95') shippingModalOpen = false;
      if (ref === 'e99') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    if (cmd === 'fill') {
      const fields = Array.isArray(payload['fields'])
        ? (payload['fields'] as { ref: string; value: string }[])
        : [{ ref: String(payload['ref'] ?? ''), value: String(payload['value'] ?? '') }];
      for (const f of fields) {
        if (f.ref === 'e71' || f.ref === 'e72' || f.ref === 'e73') filledDims[f.ref] = f.value;
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const decisions = fakeDecisions({
    batchDecide: async (_input, choices) => {
      const outChoices: BatchDecisionResult['choices'] = {};
      for (const spec of choices) {
        if (spec.options.length >= 6) {
          // Simulate split probability mass (0.52) across 6+ overlapping Type options.
          outChoices[spec.id] = {
            selected: spec.options[0] ?? null,
            selectedIndex: 0,
            confidence: 0.52,
            probability: 0.52,
          };
        } else {
          // Simulate low confidence on Brand -> should pick neutral "Does not apply".
          outChoices[spec.id] = { selected: null, selectedIndex: null, confidence: 0.8, probability: 0.8 };
        }
      }
      return { choices: outChoices, nouls: {} };
    },
  });

  const listing = freshListing({
    draft: {
      title: 'Collectible Action Figure',
      description: '',
      price: 25,
      condition: 'Good',
      categoryHint: 'Toys > Action Figures',
      shippingTier: 'small',
      weight: { lbs: 0, oz: 10 },
      dimensions: { length: 8, width: 6, height: 4 },
    },
  });

  const outcome = await publishEbayWithDecisions(listing, 'draft', ['/tmp/01.jpg'], {
    decisions,
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(typeSelected, 'selected Type with 0.52 confidence across 6+ options');
  assert.ok(brandSelected, 'fell back to neutral Does not apply option');
  assert.deepEqual(filledDims, { e71: '8', e72: '6', e73: '4' });
});

test('publishEbayWithDecisions recognizes eBay package depth input as height', async () => {
  let shippingModalOpen = false;
  let saved = false;
  const filledDims: Record<string, string> = {};

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 703, url: 'https://www.ebay.com/lstng?draftId=888&mode=AddItem', title: 'eBay' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', bodySnippet: 'Draft saved' }
            : { url: 'https://www.ebay.com/lstng?draftId=888&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (shippingModalOpen) {
        return {
          code: 0,
          stdout: [
            '- dialog "Shipping services"',
            '  - radio "UPS Ground Saver — $6.04" [ref=e91 unchecked]',
            '  - button "Save" [ref=e95]',
          ].join('\n'),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: [
          '- textbox "Item title" [ref=e10]',
          '- button "Format: Buy It Now" [ref=e20]',
          '- textbox "Item price" [ref=e21]',
          '- heading "Shipping" [level=2]',
          '  - textbox "Enter weight in pounds" [ref=e70]',
          '  - textbox "Enter weight in ounces" [ref=e70b]',
          '  - textbox "Enter package length in inches" [ref=e71]',
          '  - textbox "Enter package width in inches" [ref=e72]',
          '  - textbox "Enter package depth in inches" [ref=e73]',
          '  - button "Primary shipping service" [ref=e80]',
          '- button "Save for later" [ref=e99]',
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      if (ref === 'e80') shippingModalOpen = true;
      if (ref === 'e95') shippingModalOpen = false;
      if (ref === 'e99') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    if (cmd === 'fill') {
      const fields = Array.isArray(payload['fields'])
        ? (payload['fields'] as { ref: string; value: string }[])
        : [{ ref: String(payload['ref'] ?? ''), value: String(payload['value'] ?? '') }];
      for (const f of fields) {
        if (f.ref === 'e71' || f.ref === 'e72' || f.ref === 'e73') filledDims[f.ref] = f.value;
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const listing = freshListing({
    draft: {
      title: 'Cascade Yarns LUNA Cotton Yarn Lot of 3',
      description: '',
      price: 20,
      condition: 'New',
      categoryHint: 'Crafts > Yarn',
      shippingTier: 'medium',
      weight: { lbs: 1, oz: 0 },
      dimensions: { length: 15, width: 12, height: 9 },
    },
  });

  const outcome = await publishEbayWithDecisions(listing, 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.deepEqual(filledDims, { e71: '15', e72: '12', e73: '9' });
});

test('publishMercariWithDecisions re-snapshots after filling inline dimensions so disabled Next enables', async () => {
  let dialog: 'none' | 'form' | 'carriers' = 'none';
  let shoeboxNo = false;
  let weightEntered = false;
  let dimsEntered = false;
  let carrierPicked = false;
  let saved = false;
  const clicked: string[] = [];

  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 802, url: 'https://www.mercari.com/sell/', title: 'Mercari' }), stderr: '' };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: saved
            ? { url: 'https://www.mercari.com/mypage/listings/draft/', title: 'Drafts', bodySnippet: 'Plush' }
            : { url: 'https://www.mercari.com/sell/', title: 'List an item', bodySnippet: 'Product info' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (saved) return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
      const lines = [
        '- button "Cover photo thumbnail" [ref=e20]',
        '- textbox "Title" [ref=e2]',
        '- button "Toys & Collectibles > Stuffed Animals" [ref=e31]',
        '- checkbox "No brand / Not sure" [ref=e33 unchecked]',
        '- radiogroup "Condition"',
        '  - radio "Fair Used." [ref=e9 unchecked]',
        '- textbox "SelectShipping" [ref=e14 readonly value="UPS Ground Saver"]',
        '- textbox "(min $1/max $2000)" [ref=e22]',
        '- button "Save draft" [ref=e18]',
      ];
      if (dialog === 'form') {
        const nextDisabled = !(weightEntered && shoeboxNo && dimsEntered);
        lines.push('- dialog "Shipping"');
        lines.push('  - heading "How heavy will the package be?" [level=3]');
        lines.push('    - textbox "0" [ref=e54]');
        lines.push('    - p "lb"');
        lines.push('    - textbox "0" [ref=e55]');
        lines.push('    - p "oz"');
        lines.push('  - heading "Will your item fit in a shoebox?" [level=3]');
        lines.push('    - p "A standard shoebox measures 14” x 10” x 5”."');
        lines.push('    - radio "Yes" [ref=e57 unchecked]');
        lines.push(`    - radio "No" [ref=e58 ${shoeboxNo ? 'checked' : 'unchecked'}]`);
        if (shoeboxNo) {
          lines.push('  - heading "How big will the package be?" [level=3]');
          lines.push('    - heading "Length" [level=6]');
          lines.push('      - textbox "0" [ref=e61]');
          lines.push('    - heading "Width" [level=6]');
          lines.push('      - textbox "0" [ref=e62]');
          lines.push('    - heading "Height" [level=6]');
          lines.push('      - textbox "0" [ref=e63]');
          lines.push(`    - button "Next" [ref=e59${nextDisabled ? ' disabled' : ''}]`);
          lines.push('    - button "Skip dimension input" [ref=e64]');
        } else {
          lines.push('    - button "Next" [ref=e59 disabled]');
        }
      } else if (dialog === 'carriers') {
        lines.push('- dialog "Shipping"');
        lines.push(`  - radio [ref=e68 ${carrierPicked ? 'checked' : 'unchecked'}]`);
        lines.push('  - p "USPS Ground Advantage"');
        lines.push('  - heading "$7.99 $8.99 | 1 - 7 days" [level=5]');
        lines.push('  - radio [ref=e69 unchecked]');
        lines.push('  - p "UPS Ground Saver"');
        lines.push('  - heading "$8.09 $9.79 | 2 - 8 days" [level=5]');
        lines.push(`  - button "Save" [ref=e75${carrierPicked ? '' : ' disabled'}]`);
      }
      return { code: 0, stdout: lines.join('\n'), stderr: '' };
    }
    if (cmd === 'fill') {
      const fields = Array.isArray(payload['fields'])
        ? (payload['fields'] as { ref?: string; value?: string }[])
        : [{ ref: String(payload['ref'] ?? ''), value: String(payload['value'] ?? '') }];
      if (fields.some((f) => f.ref === 'e54')) weightEntered = true;
      if (fields.some((f) => f.ref === 'e61') && fields.some((f) => f.ref === 'e62') && fields.some((f) => f.ref === 'e63')) {
        dimsEntered = true;
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e14') dialog = 'form';
      else if (ref === 'e58') shoeboxNo = true;
      else if (ref === 'e59') dialog = 'carriers';
      else if (ref === 'e68') carrierPicked = true;
      else if (ref === 'e75') dialog = 'none';
      else if (ref === 'e18') saved = true;
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const item = freshListing({
    draft: {
      ...DRAFT,
      title: 'Vintage 1990s Hasbro Puppy Surprise Plush',
      condition: 'Fair',
      categoryHint: 'Toys & Collectibles > Stuffed Animals',
      shippingTier: 'medium',
      weight: { lbs: 1, oz: 0 },
      dimensions: { length: 15, width: 12, height: 9 },
    },
  });

  const outcome = await publishMercariWithDecisions(item, 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(clicked.includes('e58'), 'clicked No on shoebox question');
  assert.ok(clicked.includes('e59'), 'clicked Next after dimensions enabled it');
  assert.ok(clicked.includes('e68'), 'picked cheapest carrier USPS Ground Advantage');
  assert.ok(clicked.includes('e75'), 'clicked Save after carrier enabled it');
});

test('publishEbayWithDecisions fills Quantity when > 1, falls back if Quantity input missing, and buildItemDecisionInput keeps quantity eBay-only', async () => {
  const multiQtyListing = freshListing({
    draft: { ...DRAFT, quantity: 3 },
  });

  // buildItemDecisionInput includes quantity for eBay only, not Mercari
  const ebayInputText = buildItemDecisionInput(multiQtyListing, 'ebay', [], false)
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('\n');
  assert.match(ebayInputText, /"quantity": 3/);
  const mercariInputText = buildItemDecisionInput(multiQtyListing, 'mercari', [], false)
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('\n');
  assert.doesNotMatch(mercariInputText, /"quantity":/);

  const runEbay = async (includeQtyField: boolean, qty?: number) => {
    let saved = false;
    const filled: { ref?: string; value?: string }[] = [];
    const runner: BrowseCommandRunner = async (_bin, args) => {
      const cmd = args[0]!;
      const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
      if (cmd === 'navigate') {
        return { code: 0, stdout: JSON.stringify({ tab: 910, url: 'https://www.ebay.com/lstng?draftId=888&mode=AddItem', title: 'eBay' }), stderr: '' };
      }
      if (cmd === 'eval') {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: saved
              ? { url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', bodySnippet: 'Draft saved' }
              : { url: 'https://www.ebay.com/lstng?draftId=888&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' },
          }),
          stderr: '',
        };
      }
      if (cmd === 'snapshot') {
        if (saved) return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
        const lines = [
          '- textbox "Item title" [ref=e149]',
          '- button "Format Buy It Now" [ref=e640]',
          '- textbox "Item price" [ref=e641]',
          ...(includeQtyField ? ['- textbox "Quantity" [ref=e642 value="1"]'] : []),
          '- button "Save for later" [ref=e900]',
        ];
        return { code: 0, stdout: lines.join('\n'), stderr: '' };
      }
      if (cmd === 'fill') {
        filled.push({ ref: String(payload['ref'] ?? ''), value: String(payload['value'] ?? '') });
        return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      }
      if (cmd === 'click') {
        if (String(payload['ref'] ?? '') === 'e900') saved = true;
        return { code: 0, stdout: JSON.stringify({ clicked: payload['ref'] }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };
    const item = freshListing({
      draft: { ...DRAFT, ...(qty ? { quantity: qty } : {}) },
    });
    const outcome = await publishEbayWithDecisions(item, 'draft', ['/tmp/01.jpg'], {
      decisions: fakeDecisions(),
      bin: '/fake/browse',
      run: runner,
      includeCoverPhoto: false,
      settleDelayMs: 0,
    });
    return { outcome, filled };
  };

  // Fills Quantity when > 1
  const okRes = await runEbay(true, 3);
  assert.equal(okRes.outcome.outcome, 'done');
  assert.ok(okRes.filled.some((f) => f.ref === 'e642' && f.value === '3'), 'filled eBay Quantity input with 3');

  // Falls back if Quantity input is missing when quantity > 1
  const fallbackRes = await runEbay(false, 3);
  assert.equal(fallbackRes.outcome.outcome, 'fallback');
  if (fallbackRes.outcome.outcome === 'fallback') {
    assert.match(fallbackRes.outcome.reason, /Quantity/i);
  }

  // Does not require or touch Quantity input when quantity is omitted (defaults to 1)
  const singleRes = await runEbay(false);
  assert.equal(singleRes.outcome.outcome, 'done');
  assert.ok(!singleRes.filled.some((f) => f.ref === 'e642'));
});

test('publishEbayWithDecisions finds truncated Continue without match, handles delayed Continue dialog, and handles direct /lstng navigation', async () => {
  const editorSnap = [
    '- button "Upload from computer" [ref=e147]',
    '- textbox "Item title" [ref=e149]',
    '- button "Format Buy It Now" [ref=e640]',
    '- textbox "Item price" [ref=e641]',
    '- textbox "Enter weight in pounds" [ref=e799]',
    '- textbox "Enter weight in ounces" [ref=e800]',
    '- button "Save for later" [ref=e863]',
    '- button "List it" [ref=e862]',
  ].join('\n');

  // Case 1: "Continue without match" is truncated out of initial snapshot, found via `find`,
  // condition modal renders on retry wait, and modal submit button is labeled "Continue".
  {
    let stage: 'identify_truncated' | 'loading_modal' | 'condition_modal' | 'editor' | 'drafts' = 'identify_truncated';
    let loadingSnapshots = 0;
    const clicked: string[] = [];
    const findQueries: string[] = [];

    const runner: BrowseCommandRunner = async (_bin, args) => {
      const cmd = args[0]!;
      const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
      if (cmd === 'navigate') {
        return { code: 0, stdout: JSON.stringify({ tab: 401, url: 'https://www.ebay.com/sl/prelist/identify?title=Swim', title: 'eBay' }), stderr: '' };
      }
      if (cmd === 'eval') {
        const url =
          stage === 'editor'
            ? 'https://www.ebay.com/lstng?draftId=5324118501501&mode=AddItem'
            : stage === 'drafts'
              ? 'https://www.ebay.com/sh/lst/drafts'
              : 'https://www.ebay.com/sl/prelist/identify?title=Swim';
        return { code: 0, stdout: JSON.stringify({ value: { url, title: 'eBay', bodySnippet: 'Listing' } }), stderr: '' };
      }
      if (cmd === 'snapshot') {
        const find = typeof payload['find'] === 'string' ? payload['find'] : undefined;
        if (find) findQueries.push(find);
        if (stage === 'identify_truncated') {
          if (find && /continue without match/i.test(find)) {
            return { code: 0, stdout: '- button "Continue without match" [ref=e237]', stderr: '' };
          }
          return { code: 0, stdout: '- heading "Find a match" [level=1]\n- button "Catalog Match 1" [ref=e101]', stderr: '' };
        }
        if (stage === 'loading_modal') {
          loadingSnapshots++;
          if (loadingSnapshots >= 2) {
            stage = 'condition_modal';
          } else {
            return { code: 0, stdout: '- heading "Find a match" [level=1]', stderr: '' };
          }
        }
        if (stage === 'condition_modal') {
          return {
            code: 0,
            stdout: [
              '- dialog "Select the condition of your item"',
              '  - radio "New" [ref=e240 unchecked]',
              '  - radio "Used" [ref=e241 unchecked]',
              '  - button "Continue" [ref=e242]',
            ].join('\n'),
            stderr: '',
          };
        }
        return { code: 0, stdout: editorSnap, stderr: '' };
      }
      if (cmd === 'click') {
        const ref = String(payload['ref'] ?? '');
        clicked.push(ref);
        if (ref === 'e237') stage = 'loading_modal';
        else if (ref === 'e242') stage = 'editor';
        else if (ref === 'e863') stage = 'drafts';
        return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };

    const res = await publishEbayWithDecisions(freshListing(), 'draft', ['/tmp/01.jpg'], {
      decisions: fakeDecisions(),
      bin: '/fake/browse',
      run: runner,
      includeCoverPhoto: false,
      settleDelayMs: 0,
    });
    assert.equal(res.outcome, 'done');
    assert.ok(findQueries.includes('Continue without match'), 'searched for truncated Continue without match button');
    assert.ok(clicked.includes('e237'), 'clicked Continue without match');
    assert.ok(clicked.includes('e241'), 'picked condition radio after delayed modal render');
    assert.ok(clicked.includes('e242'), 'clicked dialog Continue button');
  }

  // Case 2: "Continue without match" navigates straight to /lstng (no Continue to listing button).
  {
    let stage: 'identify' | 'editor' | 'drafts' = 'identify';
    const runner: BrowseCommandRunner = async (_bin, args) => {
      const cmd = args[0]!;
      const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
      if (cmd === 'navigate') {
        return { code: 0, stdout: JSON.stringify({ tab: 402, url: 'https://www.ebay.com/sl/prelist/identify?title=Swim', title: 'eBay' }), stderr: '' };
      }
      if (cmd === 'eval') {
        const url =
          stage === 'editor'
            ? 'https://www.ebay.com/lstng?draftId=5324118501502&mode=AddItem'
            : stage === 'drafts'
              ? 'https://www.ebay.com/sh/lst/drafts'
              : 'https://www.ebay.com/sl/prelist/identify?title=Swim';
        return { code: 0, stdout: JSON.stringify({ value: { url, title: 'eBay', bodySnippet: 'Listing' } }), stderr: '' };
      }
      if (cmd === 'snapshot') {
        if (stage === 'identify') {
          return { code: 0, stdout: '- button "Continue without match" [ref=e337]', stderr: '' };
        }
        return { code: 0, stdout: editorSnap, stderr: '' };
      }
      if (cmd === 'click') {
        const ref = String(payload['ref'] ?? '');
        if (ref === 'e337') stage = 'editor';
        else if (ref === 'e863') stage = 'drafts';
        return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };

    const res = await publishEbayWithDecisions(freshListing(), 'draft', ['/tmp/01.jpg'], {
      decisions: fakeDecisions(),
      bin: '/fake/browse',
      run: runner,
      includeCoverPhoto: false,
      settleDelayMs: 0,
    });
    assert.equal(res.outcome, 'done');
    assert.equal(res.result.url, 'https://www.ebay.com/lstng?draftId=5324118501502&mode=AddItem');
  }
});

test('publishEbayWithDecisions opens shipping service picker via More options menu and logs controls when missing', async () => {
  const clicked: string[] = [];
  let stage: 'editor' | 'more_menu' | 'service_modal' | 'drafts' = 'editor';
  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return {
        code: 0,
        stdout: JSON.stringify({ tab: 501, url: 'https://www.ebay.com/lstng?draftId=5324999999999&mode=AddItem', title: 'eBay' }),
        stderr: '',
      };
    }
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value:
            stage === 'drafts'
              ? { url: 'https://www.ebay.com/sh/lst/drafts', title: 'Drafts', bodySnippet: 'Draft saved' }
              : { url: 'https://www.ebay.com/lstng?draftId=5324999999999&mode=AddItem', title: 'Complete your listing', bodySnippet: 'Editor' },
        }),
        stderr: '',
      };
    }
    if (cmd === 'snapshot') {
      if (stage === 'drafts') return { code: 0, stdout: '- heading "Drafts" [level=1]', stderr: '' };
      if (stage === 'more_menu') {
        return {
          code: 0,
          stdout: [
            '- menu "More options"',
            '  - menuitem "Change service" [ref=e812]',
            '  - menuitem "Delete" [ref=e813]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (stage === 'service_modal') {
        return {
          code: 0,
          stdout: [
            '- dialog "Select a shipping service"',
            '  - radio "USPS Ground Advantage" [ref=e820 unchecked]',
            '  - p "$6.71 - $16.30"',
            '  - radio "UPS Ground Saver" [ref=e821 unchecked]',
            '  - p "$7.10 - $18.40"',
            '  - button "Save" [ref=e825]',
          ].join('\n'),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: [
          '- textbox "Item title" [ref=e149]',
          '- button "Format Buy It Now" [ref=e640]',
          '- textbox "Item price" [ref=e641]',
          '- heading "Shipping" [level=2]',
          '  - button "Shipping method Standard shipping: Small to medium items" [ref=e790]',
          '  - textbox "Enter weight in pounds" [ref=e799]',
          '  - textbox "Enter weight in ounces" [ref=e800]',
          '  - textbox "Enter package length in inches" [ref=e801]',
          '  - textbox "Enter package width in inches" [ref=e802]',
          '  - textbox "Enter package depth in inches" [ref=e803]',
          '  - button "Cost type Calculated: Cost varies by buyer location" [ref=e805]',
          '  - button "More options" [ref=e810]',
          '  - button "Add additional services" [ref=e811]',
          '- button "Save for later" [ref=e900]',
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e810') stage = 'more_menu';
      else if (ref === 'e812') stage = 'service_modal';
      else if (ref === 'e825') stage = 'editor';
      else if (ref === 'e900') stage = 'drafts';
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const item = freshListing({
    draft: {
      ...DRAFT,
      weight: { lbs: 3, oz: 0 },
      dimensions: { length: 15, width: 12, height: 9 },
    },
  });

  const outcome = await publishEbayWithDecisions(item, 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(clicked.includes('e810'), 'clicked More options on primary service card');
  assert.ok(clicked.includes('e812'), 'clicked Change service in More options menu');
  assert.ok(clicked.includes('e820'), 'picked cheapest eligible service USPS Ground Advantage');
  assert.ok(clicked.includes('e825'), 'clicked Save in shipping service modal');
});

test('publishEbayWithDecisions handles unrelated prelist dialogs, non-dialog Continue, /mys/drafts, and avoids wasted shipping find queries', async () => {
  const clicked: string[] = [];
  const findQueries: string[] = [];
  let stage: 'identify' | 'condition_page' | 'editor' | 'more_menu' | 'service_modal' | 'drafts' = 'identify';
  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
    if (cmd === 'navigate') {
      return {
        code: 0,
        stdout: JSON.stringify({ tab: 502, url: 'https://www.ebay.com/sl/prelist/identify?title=Swim', title: 'eBay' }),
        stderr: '',
      };
    }
    if (cmd === 'eval') {
      const url =
        stage === 'editor' || stage === 'more_menu' || stage === 'service_modal'
          ? 'https://www.ebay.com/lstng?draftId=5324999999998&mode=AddItem'
          : stage === 'drafts'
            ? 'https://www.ebay.com/mys/drafts'
            : 'https://www.ebay.com/sl/prelist/identify?title=Swim';
      return { code: 0, stdout: JSON.stringify({ value: { url, title: 'eBay', bodySnippet: 'Manage drafts' } }), stderr: '' };
    }
    if (cmd === 'snapshot') {
      const find = typeof payload['find'] === 'string' ? payload['find'] : undefined;
      if (find) findQueries.push(find);
      if (stage === 'identify') {
        return {
          code: 0,
          stdout: [
            '- dialog "Cookie preferences"',
            '  - button "Accept all" [ref=e10]',
            '- heading "Find a match" [level=1]',
            '- button "Continue without match" [ref=e237]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (stage === 'condition_page') {
        return {
          code: 0,
          stdout: [
            '- heading "Select the condition of your item" [level=1]',
            '- radio "New" [ref=e240 unchecked]',
            '- radio "Used" [ref=e241 unchecked]',
            '- button "Continue" [ref=e242]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (stage === 'more_menu') {
        return {
          code: 0,
          stdout: [
            '- menu "More options"',
            '  - menuitem "Edit shipping" [ref=e812]',
          ].join('\n'),
          stderr: '',
        };
      }
      if (stage === 'service_modal') {
        return {
          code: 0,
          stdout: [
            '- dialog "Select a shipping service"',
            '  - radio "USPS Ground Advantage" [ref=e820 unchecked]',
            '  - p "$5.99 - $8.95"',
            '  - button "Done" [ref=e825]',
          ].join('\n'),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: [
          '- textbox "Item title" [ref=e149]',
          '- button "Format Buy It Now" [ref=e640]',
          '- textbox "Item price" [ref=e641]',
          '- heading "Shipping" [level=2]',
          '  - textbox "Enter weight in pounds" [ref=e799]',
          '  - textbox "Enter weight in ounces" [ref=e800]',
          '  - textbox "Enter package length in inches" [ref=e801]',
          '  - textbox "Enter package width in inches" [ref=e802]',
          '  - textbox "Enter package depth in inches" [ref=e803]',
          '  - button "More options" [ref=e810]',
          '- button "Save for later" [ref=e900]',
        ].join('\n'),
        stderr: '',
      };
    }
    if (cmd === 'click') {
      const ref = String(payload['ref'] ?? '');
      clicked.push(ref);
      if (ref === 'e237') stage = 'condition_page';
      else if (ref === 'e242') stage = 'editor';
      else if (ref === 'e810') stage = 'more_menu';
      else if (ref === 'e812') stage = 'service_modal';
      else if (ref === 'e825') stage = 'editor';
      else if (ref === 'e900') stage = 'drafts';
      return { code: 0, stdout: JSON.stringify({ clicked: ref }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  const item = freshListing({
    draft: {
      ...DRAFT,
      weight: { lbs: 1, oz: 0 },
      dimensions: { length: 10, width: 8, height: 6 },
    },
  });

  const outcome = await publishEbayWithDecisions(item, 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });

  assert.equal(outcome.outcome, 'done');
  assert.equal(outcome.result.status, 'draft');
  assert.ok(clicked.includes('e237'), 'clicked Continue without match despite unrelated dialog');
  assert.ok(clicked.includes('e242'), 'clicked non-dialog Continue button after picking condition');
  assert.ok(clicked.includes('e810') && clicked.includes('e812'), 'opened More options > Edit shipping');
  assert.ok(
    !findQueries.some((q) => /primary service|shipping service|usps|ups|fedex/i.test(q)),
    `expected no wasted shipping find queries when More options is already visible, got: ${JSON.stringify(findQueries)}`,
  );
});

test('checkSellerSessionViaBrowse detects sign-in redirect vs signed-in prelist page and closes its temp tab', async () => {
  const makeRunner = (meta: { url: string; title: string; bodySnippet: string }) => {
    let closedGroup: string | undefined;
    const runner: BrowseCommandRunner = async (_bin, args) => {
      const cmd = args[0]!;
      const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>;
      if (cmd === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 42 }), stderr: '' };
      if (cmd === 'wait') return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
      if (cmd === 'eval') return { code: 0, stdout: JSON.stringify({ value: meta }), stderr: '' };
      if (cmd === 'tabs' && payload['action'] === 'close') {
        closedGroup = String(payload['group'] ?? '');
        return { code: 0, stdout: JSON.stringify({ closed: 1 }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    };
    return { runner, getClosedGroup: () => closedGroup };
  };

  const gated = makeRunner({
    url: 'https://signin.ebay.com/ws/eBayISAPI.dll?SignIn',
    title: 'Sign in or Register | eBay',
    bodySnippet: 'Sign in to eBay',
  });
  const gatedRes = await checkSellerSessionViaBrowse('ebay', { bin: '/fake/browse', run: gated.runner });
  assert.equal(gatedRes.status, 'needs_human');
  assert.match(gatedRes.detail ?? '', /Sign in or Register/);
  assert.match(gated.getClosedGroup() ?? '', /^cl-ebay-auth-/);

  const signedIn = makeRunner({
    url: 'https://www.ebay.com/sl/prelist/home?sr=shListingsCTA',
    title: 'Start your listing | eBay',
    bodySnippet: 'Tell us what you are selling',
  });
  const okRes = await checkSellerSessionViaBrowse('ebay', { bin: '/fake/browse', run: signedIn.runner });
  assert.equal(okRes.status, 'signed_in');
  assert.match(signedIn.getClosedGroup() ?? '', /^cl-ebay-auth-/);
});

test('publishEbayWithDecisions marks initial sign-in gate as preFormGate and does not defer retry to browser agent', async () => {
  const runner: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0]!;
    if (cmd === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 99 }), stderr: '' };
    if (cmd === 'wait') return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
    if (cmd === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: 'https://signin.ebay.com/ws/eBayISAPI.dll?SignIn',
            title: 'Sign in or Register | eBay',
            bodySnippet: 'Sign in to your account',
          },
        }),
        stderr: '',
      };
    }
    return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
  };

  // Attempt 1 hits login gate -> preFormGate: true
  const first = await publishEbayWithDecisions(freshListing(), 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });
  assert.equal(first.outcome, 'done');
  assert.equal(first.result.status, 'needs_human');
  assert.equal(first.result.preFormGate, true);

  // Attempt 2 with attempts=2 and preFormGate=true is NOT deferred to browser agent
  const retryItem = freshListing({
    platforms: {
      ebay: platform('publishing', { attempts: 2, preFormGate: true }),
      mercari: platform('pending'),
    },
  });
  const second = await publishEbayWithDecisions(retryItem, 'draft', ['/tmp/01.jpg'], {
    decisions: fakeDecisions(),
    bin: '/fake/browse',
    run: runner,
    includeCoverPhoto: false,
    settleDelayMs: 0,
  });
  assert.equal(second.outcome, 'done', 'should run direct publisher instead of deferring to browser agent');
  assert.equal(second.result.status, 'needs_human');
});
