import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findNode, findSectionNodes, parseSnapshot } from '../src/browse-client.ts';
import { publishEbayWithDecisions, publishMercariWithDecisions } from '../src/decision-publisher.ts';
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
