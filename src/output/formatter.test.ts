import { describe, expect, it } from 'vitest';
import type { PostedComment, ReviewDraft, SummaryInput } from '../types.js';
import type { ScanFinding } from '../scanners/types.js';
import { _clearRegisteredSecrets, registerSecret } from '../util/secrets.js';
import { renderSummary } from './formatter.js';

const baseSummary = (over: Partial<SummaryInput> = {}): SummaryInput => ({
  strengths: ['Clear naming.', 'Tests cover the happy path.'],
  assessment: 'comment',
  assessment_reasoning: 'Solid change with one significant concern.',
  ...over,
});

const baseDraft = (over: Partial<ReviewDraft> = {}): ReviewDraft => ({
  comments: [],
  skipped: [],
  summary: baseSummary(),
  ...over,
});

const c = (severity: PostedComment['severity']): PostedComment => ({
  severity,
  file_path: 'a.ts',
  line: 1,
  side: 'RIGHT',
  category: 'bug',
  title: 't',
  why_it_matters: 'why',
  confidence: 'high',
});

describe('renderSummary — severity header', () => {
  it('shows "Critical findings" when at least one critical comment is posted', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('critical'), c('important'), c('minor')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'claude-sonnet-4-6',
    });
    expect(r.body).toContain('### Critical findings');
  });

  it('shows "Important findings" when highest severity is important', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('important'), c('minor'), c('nit')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('### Important findings');
    expect(r.body).not.toContain('### Critical');
  });

  it('shows "Minor findings" when highest severity is minor', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('minor'), c('nit')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('### Minor findings');
  });

  it('shows "Notes only" when only nits are posted', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('nit'), c('nit')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('### Notes only');
  });

  it('shows "No findings" when no comments were posted', () => {
    const r = renderSummary({
      draft: baseDraft({ summary: baseSummary({ assessment: 'approve' }) }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('### No findings');
  });

  it('never uses the literal assessment words (Approve / Request changes / Comment) as a section header', () => {
    const r = renderSummary({
      draft: baseDraft({ summary: baseSummary({ assessment: 'approve' }) }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).not.toContain('### Approve');
    expect(r.body).not.toContain('### Request changes');
    expect(r.body).not.toContain('### Comment');
  });
});

describe('renderSummary — body content', () => {
  it('emits strengths and finding counts', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('critical'), c('important'), c('minor')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'claude-sonnet-4-6',
    });
    expect(r.body).toContain('Strengths');
    expect(r.body).toContain('Clear naming');
    expect(r.body).toContain('Findings');
    expect(r.body).toContain('1 critical, 1 important, 1 minor');
    expect(r.body).toContain('claude-sonnet-4-6');
  });

  it('mentions truncated comments', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('minor')],
      truncatedCount: 7,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('7 additional comment');
  });

  it('emits coverage_note when present', () => {
    const r = renderSummary({
      draft: baseDraft({
        summary: baseSummary({ coverage_note: 'Skipped generated protobuf files.' }),
      }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('Coverage');
    expect(r.body).toContain('Skipped generated protobuf');
  });

  it('lists unreviewed_paths', () => {
    const r = renderSummary({
      draft: baseDraft({
        summary: baseSummary({ unreviewed_paths: ['a.ts', 'b.ts', 'c.ts'] }),
      }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('Skipped');
    expect(r.body).toContain('a.ts, b.ts, c.ts');
  });

  it('merges orchestrator-scoped unreviewed paths with summary paths', () => {
    const r = renderSummary({
      draft: baseDraft({
        summary: baseSummary({ unreviewed_paths: ['a.ts'] }),
      }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      unreviewedPaths: ['a.ts', 'dist/bundle.js'],
    });
    expect(r.body).toContain('a.ts, dist/bundle.js');
  });

  it('synthesizes a body from comments when the agent skipped post_summary', () => {
    const r = renderSummary({
      draft: { comments: [], skipped: [] },
      keptComments: [c('important'), c('minor')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'claude-sonnet-4-6',
      agentEnded: 'max_turns',
    });
    // No apologetic standalone-body placeholder.
    expect(r.body).not.toMatch(/^_Code review completed by/);
    // Real lede + findings count derived from inline comments.
    expect(r.body).toContain('### Important findings');
    expect(r.body).toContain('### Findings');
    expect(r.body).toContain('1 important, 1 minor');
    // The incomplete-run warning is present and names the ended reason.
    // NB: `max_turns` in the runner actually means "model stopped early",
    // not "turn-cap hit" (real cap exhaustion → budget_exceeded), so the
    // wording must reflect what happened, not the enum name.
    expect(r.body).toContain('did not call `post_summary`');
    expect(r.body).toContain('model stopped replying');
    expect(r.body).toContain('ended: max_turns');
    expect(r.body).not.toContain('turn limit');
    // Footer still attaches.
    expect(r.body).toContain('claude-sonnet-4-6');
    // No assessment → COMMENT.
    expect(r.event).toBe('COMMENT');
  });

  it('warns prominently even when there are zero findings + no summary (avoids false-negative clean reviews)', () => {
    const r = renderSummary({
      draft: { comments: [], skipped: [] },
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      agentEnded: 'budget_exceeded',
    });
    expect(r.event).toBe('COMMENT');
    // Header still reflects the (empty) inline findings honestly...
    expect(r.body).toContain('### No findings');
    // ...but the warning sits right after it so a PR reader can't mistake
    // a truncated run for a clean review.
    const headerIdx = r.body.indexOf('### No findings');
    const warningIdx = r.body.indexOf('did not call `post_summary`');
    expect(warningIdx).toBeGreaterThan(headerIdx);
    // `budget_exceeded` covers both turn-cap and token-cap exhaustion, so
    // the wording must not commit to one over the other.
    expect(r.body).toContain('exceeded a configured budget');
    expect(r.body).toContain('ended: budget_exceeded');
    // No strengths/coverage sections sneak in.
    expect(r.body).not.toContain('### Strengths');
    expect(r.body).not.toContain('### Coverage');
  });

  it('still surfaces the truncated-comments line when summary is missing', () => {
    const r = renderSummary({
      draft: { comments: [], skipped: [] },
      keptComments: [c('minor')],
      truncatedCount: 3,
      configEvent: 'COMMENT',
      modelName: 'm',
      agentEnded: 'error',
    });
    expect(r.body).toContain('3 additional comment');
    expect(r.body).toContain('errored out');
  });

  it('falls back to a generic warning when agentEnded is not supplied', () => {
    const r = renderSummary({
      draft: { comments: [], skipped: [] },
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('did not call `post_summary`');
    // No `ended:` annotation when we don't know how it ended.
    expect(r.body).not.toContain('ended:');
  });

  it('does NOT emit the missing-summary warning when summary IS present', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('minor')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      agentEnded: 'summary_posted',
    });
    expect(r.body).not.toContain('did not call `post_summary`');
  });

  it('clamps to COMMENT when no summary is present, even when configEvent ceiling is REQUEST_CHANGES', () => {
    // The point of the no-summary → COMMENT default: without an agent
    // assessment, we cannot justify escalating the review event, regardless of
    // what the repo config would otherwise permit.
    const r = renderSummary({
      draft: { comments: [], skipped: [] },
      keptComments: [c('critical')],
      truncatedCount: 0,
      configEvent: 'REQUEST_CHANGES',
      modelName: 'm',
    });
    expect(r.event).toBe('COMMENT');
  });

  it('clamps to COMMENT when no summary is present, even when configEvent ceiling is APPROVE', () => {
    // APPROVE has a different rank than REQUEST_CHANGES in chooseEvent, so
    // it's a distinct code path through the clamp logic.
    const r = renderSummary({
      draft: { comments: [], skipped: [] },
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'APPROVE',
      modelName: 'm',
    });
    expect(r.event).toBe('COMMENT');
  });

  it('emits a Security sub-line when scanner-sourced comments are kept', () => {
    const scannerComment: PostedComment = {
      ...c('important'),
      category: 'vulnerability',
      source: { kind: 'scanner', scanner: 'dependency-cve', cve_id: 'CVE-2024-0001' },
    };
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('critical'), scannerComment],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('Security:');
    expect(r.body).toContain('dependency CVE');
  });

  it('formats singular and plural image OCR finding labels in Security breakdown', () => {
    const ocrInline = (line: number): PostedComment => ({
      ...c('important'),
      line,
      category: 'security',
      source: { kind: 'scanner', scanner: 'image-ocr', rule_id: 'aws-access-key-id' },
    });

    const single = renderSummary({
      draft: baseDraft(),
      keptComments: [ocrInline(1)],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(single.body).toContain('**Security:** 1 finding from scanners (1 image OCR finding)');

    const plural = renderSummary({
      draft: baseDraft(),
      keptComments: [ocrInline(1), ocrInline(2)],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(plural.body).toContain('**Security:** 2 findings from scanners (2 image OCR findings)');
  });

  it('omits the Security sub-line when no scanner-sourced comments are kept', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('critical'), c('important')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).not.toContain('Security:');
  });

  it('emits an Architecture sub-line without counting architecture under Security', () => {
    const archComment: PostedComment = {
      ...c('important'),
      category: 'architecture',
      source: {
        kind: 'scanner',
        scanner: 'architecture',
        rule_id: 'arch:layer:domain-to-adapters_out',
      },
    };
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [archComment],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).not.toContain('Security:');
    expect(r.body).toContain('**Architecture:** 1 finding (1 static, 0 semantic)');
  });

  it('summarizes combined static and semantic architecture findings', () => {
    const staticArch: PostedComment = {
      ...c('important'),
      category: 'architecture',
      source: {
        kind: 'scanner',
        scanner: 'architecture',
        rule_id: 'arch:layer:domain-to-adapters_out',
      },
    };
    const semanticArch1: PostedComment = {
      ...c('important'),
      category: 'architecture',
      line: 20,
      source: { kind: 'agent', model: 'm' },
    };
    const semanticArch2: PostedComment = {
      ...c('nit'),
      category: 'architecture',
      line: 30,
    };
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [staticArch, semanticArch1, semanticArch2],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).toContain('**Architecture:** 3 findings (1 static, 2 semantic)');
  });

  it('does not count dependency-hygiene scanner findings as semantic architecture findings', () => {
    const hygieneFinding: PostedComment = {
      ...c('important'),
      category: 'architecture',
      source: {
        kind: 'scanner',
        scanner: 'dependency-hygiene',
        rule_id: 'hygiene:unpinned-dep',
      },
    };
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [hygieneFinding],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).not.toContain('**Architecture:**');
    expect(r.body).toContain('1 dependency issue');
  });
});

describe('renderSummary — event selection (unchanged)', () => {
  it('returns APPROVE event when agent approves and config allows', () => {
    const r = renderSummary({
      draft: baseDraft({ summary: baseSummary({ assessment: 'approve' }) }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'APPROVE',
      modelName: 'm',
    });
    expect(r.event).toBe('APPROVE');
  });

  it('downgrades agent APPROVE to COMMENT when config ceiling is COMMENT', () => {
    const r = renderSummary({
      draft: baseDraft({ summary: baseSummary({ assessment: 'approve' }) }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.event).toBe('COMMENT');
  });

  it('downgrades agent REQUEST_CHANGES to COMMENT when config ceiling is COMMENT', () => {
    const r = renderSummary({
      draft: baseDraft({
        summary: baseSummary({ assessment: 'request_changes' }),
      }),
      keptComments: [c('critical')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.event).toBe('COMMENT');
  });

  it('emits REQUEST_CHANGES when config ceiling permits', () => {
    const r = renderSummary({
      draft: baseDraft({
        summary: baseSummary({ assessment: 'request_changes' }),
      }),
      keptComments: [c('critical')],
      truncatedCount: 0,
      configEvent: 'REQUEST_CHANGES',
      modelName: 'm',
    });
    expect(r.event).toBe('REQUEST_CHANGES');
  });
});

describe('renderSummary — binary-file findings (non-inline channel)', () => {
  const ocrFinding = (over: Partial<ScanFinding> = {}): ScanFinding => ({
    scanner: 'image-ocr',
    rule_id: 'aws-access-key-id',
    file_path: 'docs/login.png',
    line: 1,
    severity: 'critical',
    category: 'security',
    title: 'AWS access key in image',
    description: 'A live-looking AWS key was OCR’d out of a committed screenshot.',
    confidence: 'high',
    evidence: {
      kind: 'ocr',
      masked_match: 'AKIA…WXYZ',
      pattern_id: 'aws-access-key-id',
      ocr_confidence: 92.4,
    },
    fingerprint: 'aws-access-key-id:docs/login.png',
    ...over,
  });

  it('renders a dedicated section with masked match, pattern, and OCR confidence', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      binaryFindings: [ocrFinding()],
    });
    expect(r.body).toContain('### Security findings in binary files');
    expect(r.body).toContain('`docs/login.png`');
    expect(r.body).toContain('AWS access key in image');
    expect(r.body).toContain('pattern `aws-access-key-id`');
    expect(r.body).toContain('OCR confidence 92%');
    expect(r.body).toContain('masked match `AKIA…WXYZ`');
  });

  it('counts a binary finding toward the severity headline even with no inline comments', () => {
    const r = renderSummary({
      draft: baseDraft({ summary: undefined }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      binaryFindings: [ocrFinding({ severity: 'critical' })],
    });
    expect(r.body).toContain('### Critical findings');
    expect(r.body).not.toContain('### No findings');
  });

  it('omits the section entirely when there are no binary findings', () => {
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [c('minor')],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(r.body).not.toContain('Security findings in binary files');
  });

  it('caps the list and appends a "+N more" tail', () => {
    const many = Array.from({ length: 23 }, (_, i) =>
      ocrFinding({ file_path: `img/${i}.png`, fingerprint: `k:${i}` }),
    );
    const r = renderSummary({
      draft: baseDraft(),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      binaryFindings: many,
    });
    expect(r.body).toContain('_+3 more_');
  });

  it('renders unanchored rename architecture findings in summary and includes severity in headline', () => {
    const renameFinding: ScanFinding = {
      scanner: 'architecture',
      rule_id: 'arch:layer:domain-to-adapters_out',
      file_path: 'src/domain/order.ts',
      line: 3,
      severity: 'important',
      category: 'architecture',
      title: "Layer 'domain' cannot import 'adapters_out'",
      description: 'Domain imports adapters_out after rename.',
      confidence: 'high',
      evidence: {
        kind: 'architecture',
        rule: 'arch:layer:domain-to-adapters_out',
        specifier: '../adapters/out/repo',
      },
      fingerprint: 'rename-arch-1',
    };
    const r = renderSummary({
      draft: baseDraft({ summary: undefined }),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      unanchoredFindings: [renameFinding],
    });
    expect(r.body).toContain('### Important findings');
    expect(r.body).toContain('### Architecture findings on renamed files');
    expect(r.body).toContain('`src/domain/order.ts:3`');
    expect(r.body).toContain('`arch:layer:domain-to-adapters_out`');
    expect(r.body).toContain('import `../adapters/out/repo`');
  });
});

describe('renderSummary — scanner status', () => {
  const render = (scannerStatus: Parameters<typeof renderSummary>[0]['scannerStatus']) =>
    renderSummary({
      draft: baseDraft(),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      ...(scannerStatus !== undefined ? { scannerStatus } : {}),
    }).body;

  it('names each scanner that did not complete, so a clean review is not mistaken for a clean scan', () => {
    const body = render({
      failures: [
        { scanner: 'dependency-cve', message: 'OSV batch query failed (cache-only fallback)' },
        { scanner: 'sast', message: 'scanner sast timed out after 240000ms' },
      ],
      skipped: [],
    });
    expect(body).toContain('### Scanner coverage');
    expect(body).toContain('findings they would have raised may be missing');
    expect(body).toContain('- `dependency-cve`: OSV batch query failed (cache-only fallback)');
    expect(body).toContain('- `sast`: scanner sast timed out after 240000ms');
  });

  it('groups several errors from one scanner on one line and caps them', () => {
    const body = render({
      failures: ['a', 'b', 'c', 'd', 'e'].map((m) => ({ scanner: 'sast', message: `linter ${m}` })),
      skipped: [],
    });
    expect(body).toContain('- `sast`: linter a; linter b; linter c (+2 more)');
    expect(body.match(/- `sast`/g)).toHaveLength(1);
  });

  it('flattens, truncates and redacts error text before it reaches a PR comment', () => {
    registerSecret('sk-live-abcdefghijklmnop');
    try {
      const body = render({
        failures: [
          {
            scanner: 'sast',
            message: `ruff failed:\n  token=sk-live-abcdefghijklmnop \`rm\` ${'x'.repeat(400)}`,
          },
        ],
        skipped: [],
      });
      const line = body.split('\n').find((l) => l.startsWith('- `sast`'))!;
      expect(line).not.toContain('sk-live-abcdefghijklmnop');
      expect(line).not.toContain('`rm`');
      expect(line).toContain('ruff failed: token=');
      expect(line.endsWith('…')).toBe(true);
      expect(line.length).toBeLessThan(260);
    } finally {
      _clearRegisteredSecrets();
    }
  });

  it('lists tools that were not installed on a single line, without a section header', () => {
    const body = render({
      failures: [],
      skipped: [
        { name: 'semgrep', reason: 'not installed' },
        { name: 'knip', reason: 'not installed' },
        { name: 'semgrep', reason: 'not installed' },
      ],
    });
    expect(body).not.toContain('### Scanner coverage');
    expect(body).toContain(
      '_Static tools not run (not installed in this workspace):_ semgrep, knip',
    );
  });

  it('adds nothing when every scanner completed', () => {
    expect(render({ failures: [], skipped: [] })).toBe(render(undefined));
    expect(render(undefined)).not.toContain('Scanner coverage');
    expect(render(undefined)).not.toContain('Static tools not run');
  });
});

describe('renderSummary — reference status', () => {
  const render = (referenceStatus: Parameters<typeof renderSummary>[0]['referenceStatus']) =>
    renderSummary({
      draft: baseDraft(),
      keptComments: [],
      truncatedCount: 0,
      configEvent: 'COMMENT',
      modelName: 'm',
      ...(referenceStatus !== undefined ? { referenceStatus } : {}),
    }).body;

  it('renders ### Reference coverage with sanitized and capped warnings', () => {
    registerSecret('ghp_secretref123456789');
    try {
      const body = render({
        warnings: [
          'Failed URL https://example.com/?token=ghp_secretref123456789 `oops`',
          'Missing ref docs/a.md',
          'Missing ref docs/b.md',
          'Missing ref docs/c.md',
          'Missing ref docs/d.md',
          'Missing ref docs/e.md',
          'Missing ref docs/f.md',
        ],
      });
      expect(body).toContain('### Reference coverage');
      expect(body).not.toContain('ghp_secretref123456789');
      expect(body).not.toContain('`oops`');
      expect(body).toContain('- _+2 more_');
    } finally {
      _clearRegisteredSecrets();
    }
  });

  it('adds nothing when reference warnings are empty or omitted', () => {
    expect(render({ warnings: [] })).toBe(render(undefined));
    expect(render(undefined)).not.toContain('Reference coverage');
  });

  it('includes high-severity advisory only when critical or important comments are dropped by caps', () => {
    const withHighDrops = renderSummary({
      draft: baseDraft(),
      keptComments: [c('critical')],
      truncatedCount: 4,
      truncatedBySeverity: { critical: 1, important: 2, minor: 1, nit: 0 },
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(withHighDrops.body).toContain(
      '4 additional comment(s) were dropped due to per-file or global caps (including 1 critical, 2 important — consider raising severity.max_comments_per_file or severity.max_comments_total)',
    );

    const lowDropsOnly = renderSummary({
      draft: baseDraft(),
      keptComments: [c('minor')],
      truncatedCount: 3,
      truncatedBySeverity: { critical: 0, important: 0, minor: 2, nit: 1 },
      configEvent: 'COMMENT',
      modelName: 'm',
    });
    expect(lowDropsOnly.body).toContain(
      '_3 additional comment(s) were dropped due to per-file or global caps._',
    );
    expect(lowDropsOnly.body).not.toContain('including');
  });
});
