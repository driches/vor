import { describe, expect, it } from 'vitest';
import {
  makePostInlineCommentTool,
  makePostInlineCommentsTool,
  normalizeSuggestion,
} from './post-inline-comment.js';
import { buildFakeDeps, callTool, getResultJson, makeFile } from './test-helpers.js';

describe('post_inline_comment tool', () => {
  it('accepts a valid critical comment with suggestion', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'critical',
      file_path: 'src/foo.ts',
      line: 10,
      side: 'RIGHT',
      category: 'bug',
      title: 'Off by one in loop',
      why_it_matters: 'Causes out-of-bounds read on the last iteration.',
      suggestion: 'for (let i = 0; i < arr.length; i++)',
      confidence: 'high',
    });
    const json = getResultJson(result) as { accepted: boolean };
    expect(json.accepted).toBe(true);
    expect(deps.aggregator.acceptedComments).toHaveLength(1);
    expect(deps.aggregator.acceptedComments[0]!.severity).toBe('critical');
  });

  it('rejects critical without suggestion', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'critical',
      file_path: 'src/foo.ts',
      line: 10,
      side: 'RIGHT',
      category: 'bug',
      title: 'Bug here',
      why_it_matters: 'It will crash on certain inputs and lose user data.',
      confidence: 'high',
    });
    const json = getResultJson(result) as { accepted: boolean; reason: string };
    expect(json.accepted).toBe(false);
    expect(json.reason).toContain('requires a suggestion');
  });

  it('rejects comment on line outside reviewable range', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'minor',
      file_path: 'src/foo.ts',
      line: 50,
      side: 'RIGHT',
      category: 'readability',
      title: 'Some minor thing',
      why_it_matters: 'Could be clearer in how it names the variable.',
      confidence: 'high',
    });
    const json = getResultJson(result) as { accepted: boolean; reason: string; hint: string };
    expect(json.accepted).toBe(false);
    expect(json.hint).toContain('10-15');
  });

  it('rejects unknown file_path with nearest-match hint', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'minor',
      file_path: 'src/bar.ts',
      line: 10,
      side: 'RIGHT',
      category: 'bug',
      title: 'A clear title',
      why_it_matters: 'Reason for this finding goes here.',
      confidence: 'high',
    });
    const json = getResultJson(result) as { accepted: boolean; hint: string };
    expect(json.accepted).toBe(false);
    expect(json.hint).toContain('src/foo.ts');
  });

  it('rejects start_line >= line', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'minor',
      file_path: 'src/foo.ts',
      line: 10,
      start_line: 10,
      side: 'RIGHT',
      category: 'readability',
      title: 'A clear title',
      why_it_matters: 'Reason for this finding goes here.',
      confidence: 'high',
    });
    const json = getResultJson(result) as { accepted: boolean; reason: string };
    expect(json.accepted).toBe(false);
    expect(json.reason).toContain('start_line');
  });

  it('defaults `side` to RIGHT and `confidence` to high when omitted (PR #12 regression)', async () => {
    // The Zod schema declares `.default('RIGHT')` for side and
    // `.default('high')` for confidence. The `tool()` helper parses raw tool
    // input through the schema before this handler runs, so those defaults
    // fire and the in-memory PostedComment carries concrete values. If `side`
    // landed as undefined, the post-filter scanner-vs-AI dedup would fail its
    // `ai.side === c.side` check (the scanner adapter hard-codes 'RIGHT'), and
    // a scanner finding co-located with an AI security comment would ship as a
    // duplicate. PR #12 and PR #16 smoke tests both reproduced exactly this.
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'minor',
      file_path: 'src/foo.ts',
      line: 10,
      category: 'readability',
      title: 'A reasonably descriptive title',
      why_it_matters: 'A short rationale that makes future readers care.',
    });
    const json = getResultJson(result) as { accepted: boolean };
    expect(json.accepted).toBe(true);
    expect(deps.aggregator.acceptedComments).toHaveLength(1);
    const stored = deps.aggregator.acceptedComments[0]!;
    expect(stored.side).toBe('RIGHT');
    expect(stored.confidence).toBe('high');
  });

  it('rejects an out-of-enum `side`/`confidence` at the schema boundary', async () => {
    // The `tool()` helper parses raw tool input through the Zod schema before
    // the handler runs, so an out-of-enum value (e.g. lowercase 'left' or an
    // unknown confidence) is rejected rather than cast through unchecked. The
    // throw is surfaced to the agent as a tool error so it can self-correct;
    // no malformed value lands in the aggregator.
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    await expect(
      callTool(tool, {
        severity: 'minor',
        file_path: 'src/foo.ts',
        line: 10,
        side: 'left',
        category: 'readability',
        title: 'A reasonably descriptive title',
        why_it_matters: 'A short rationale that makes future readers care.',
        confidence: 'maybe',
      } as unknown as Parameters<typeof callTool>[1]),
    ).rejects.toThrow(/Invalid arguments for post_inline_comment/);
    expect(deps.aggregator.acceptedComments).toHaveLength(0);
  });

  it('preserves valid `side: LEFT` and `confidence: medium` when explicitly provided', async () => {
    // Pins the pass-through of a valid non-default enum value: LEFT/medium
    // must survive the schema parse unchanged and reach the aggregator as-is.
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'minor',
      file_path: 'src/foo.ts',
      line: 10,
      side: 'LEFT',
      category: 'readability',
      title: 'A reasonably descriptive title',
      why_it_matters: 'A short rationale that makes future readers care.',
      confidence: 'medium',
    });
    const json = getResultJson(result) as { accepted: boolean };
    expect(json.accepted).toBe(true);
    const stored = deps.aggregator.acceptedComments[0]!;
    expect(stored.side).toBe('LEFT');
    expect(stored.confidence).toBe('medium');
  });

  it('strips an accidental outer ```suggestion fence from suggestion input', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'important',
      file_path: 'src/foo.ts',
      line: 10,
      category: 'bug',
      title: 'Fix the loop bound here',
      why_it_matters: 'The current loop reads past the end and returns NaN.',
      suggestion: '```suggestion\nfor (let i = 0; i < arr.length; i++) { sum += arr[i]; }\n```',
    });

    const json = getResultJson(result) as { accepted: boolean };
    expect(json.accepted).toBe(true);
    expect(deps.aggregator.acceptedComments[0]!.suggestion).toBe(
      'for (let i = 0; i < arr.length; i++) { sum += arr[i]; }',
    );
  });

  it('accepts critical/important architecture findings with multi-file remediation instead of suggestion', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);
    const result = await callTool(tool, {
      severity: 'important',
      file_path: 'src/foo.ts',
      line: 10,
      category: 'architecture',
      title: 'Domain service depends directly on PG pool',
      why_it_matters: 'Couples core business logic to SQL driver details across modules.',
      remediation:
        'Extract OrderRepository port in domain/ports.ts and move SQL queries into adapters/pg-order-repo.ts.',
    });
    const json = getResultJson(result) as { accepted: boolean };
    expect(json.accepted).toBe(true);
    expect(deps.aggregator.acceptedComments[0]!.remediation).toContain('OrderRepository');
    expect(deps.aggregator.acceptedComments[0]!.suggestion).toBeUndefined();
  });

  it('rejects remediation for non-architecture categories and requires fix when missing', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentTool(deps);

    const wrongCat = await callTool(tool, {
      severity: 'important',
      file_path: 'src/foo.ts',
      line: 10,
      category: 'security',
      title: 'Unsanitized query input',
      why_it_matters: 'Untrusted input flows directly into raw SQL execution.',
      remediation: 'Refactor repository queries across the data access layer to bind parameters.',
    });
    const wrongJson = getResultJson(wrongCat) as { accepted: boolean; reason: string };
    expect(wrongJson.accepted).toBe(false);
    expect(wrongJson.reason).toContain("only supported when category is 'architecture'");

    const missingBoth = await callTool(tool, {
      severity: 'important',
      file_path: 'src/foo.ts',
      line: 10,
      category: 'architecture',
      title: 'Layer boundary leak',
      why_it_matters: 'Importing adapters from domain creates circular coupling.',
    });
    const missingJson = getResultJson(missingBoth) as { accepted: boolean; reason: string };
    expect(missingJson.accepted).toBe(false);
    expect(missingJson.reason).toContain('suggestion or multi-file remediation');
  });
});

describe('normalizeSuggestion', () => {
  it('passes plain replacement code through', () => {
    expect(normalizeSuggestion('const x = 1;\n')).toBe('const x = 1;');
  });

  it('strips generic code fences too', () => {
    expect(normalizeSuggestion('```ts\nconst x = 2;\n```')).toBe('const x = 2;');
  });
});

describe('post_inline_comments batch tool', () => {
  it('accepts multiple distinct comments and catches intra-batch duplicates and invalid entries without dropping valid siblings', async () => {
    const deps = buildFakeDeps({ files: [makeFile()] });
    const tool = makePostInlineCommentsTool(deps);

    const res = await callTool(tool, {
      comments: [
        {
          severity: 'minor',
          file_path: 'src/foo.ts',
          line: 10,
          category: 'bug',
          title: 'First issue title',
          why_it_matters: 'First issue explanation is concrete and actionable.',
        },
        {
          severity: 'minor',
          file_path: 'src/foo.ts',
          line: 10,
          category: 'bug',
          title: 'First issue title',
          why_it_matters: 'Duplicate within the same batch must be rejected.',
        },
        {
          severity: 'critical',
          file_path: 'src/foo.ts',
          line: 12,
          category: 'security',
          title: 'Missing fix suggestion',
          why_it_matters: 'Critical findings without suggestions must fail validation.',
        },
        {
          severity: 'important',
          file_path: 'src/foo.ts',
          line: 14,
          category: 'bug',
          title: 'Second valid finding',
          why_it_matters: 'Second issue explanation with concrete fix included.',
          suggestion: 'const y = 2;',
        },
      ],
    });

    const json = getResultJson(res) as {
      results: Array<{
        index: number;
        accepted: boolean;
        comment_id?: string;
        reason?: string;
      }>;
      accepted_count: number;
      rejected_count: number;
      comments_so_far: number;
    };

    expect(json.accepted_count).toBe(2);
    expect(json.rejected_count).toBe(2);
    expect(json.comments_so_far).toBe(2);
    expect(json.results[0]).toEqual({ index: 0, accepted: true, comment_id: 'c_1' });
    expect(json.results[1]?.accepted).toBe(false);
    expect(json.results[1]?.reason).toContain('duplicate');
    expect(json.results[2]?.accepted).toBe(false);
    expect(json.results[2]?.reason).toContain('requires a suggestion');
    expect(json.results[3]).toEqual({ index: 3, accepted: true, comment_id: 'c_2' });
    expect(deps.aggregator.acceptedComments).toHaveLength(2);
  });
});
