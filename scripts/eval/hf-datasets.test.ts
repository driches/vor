import { describe, expect, it } from 'vitest';
import {
  formatQodoRulesMarkdown,
  invertUnifiedDiff,
  isCodePathForCircl,
  parseGitHubPrUrl,
  stratifyRoundRobin,
} from './hf-datasets.js';
import { aggregateJudgeOutput, parseJudgeJson, scoreHfCase } from './hf-judge.js';
import { summarizeDataset } from './hf-runner.js';
import type { PostedComment } from '../../src/types.js';

describe('hf-datasets helpers', () => {
  it('parses Qodo GitHub PR URLs accurately', () => {
    expect(parseGitHubPrUrl('https://github.com/agentic-review-benchmarks/Ghost/pull/12')).toEqual({
      owner: 'agentic-review-benchmarks',
      repo: 'Ghost',
      pull_number: 12,
    });
    expect(() => parseGitHubPrUrl('https://example.com/foo')).toThrow(/Invalid GitHub PR URL/);
  });

  it('stratifies round-robin across subgroups', () => {
    const items = [
      { repo: 'a', id: 1 },
      { repo: 'a', id: 2 },
      { repo: 'b', id: 3 },
      { repo: 'c', id: 4 },
    ];
    expect(stratifyRoundRobin(items, (x) => x.repo, 3).map((x) => x.id)).toEqual([1, 3, 4]);
  });

  it('formats Qodo repo rules into concise markdown', () => {
    const md = formatQodoRulesMarkdown('Ghost', [
      {
        title: 'Use Yarn',
        objective: 'Standardize package manager commands.',
        success_criteria: 'Docs reference yarn',
        failure_criteria: 'Docs reference npm install',
      },
    ]);
    expect(md).toContain('# Repository Engineering Rules (Ghost)');
    expect(md).toContain('## Rule 1: Use Yarn');
    expect(md).toContain('**Violation:** Docs reference npm install');
  });

  it('filters test and doc paths out of CIRCL code evaluation', () => {
    expect(isCodePathForCircl('src/auth/verify.ts')).toBe(true);
    expect(isCodePathForCircl('tests/unit/test_sql.py')).toBe(false);
    expect(isCodePathForCircl('docs/changelog.md')).toBe(false);
  });

  it('inverts unified security fix diffs into vulnerable PRs with line-aligned content', () => {
    const rawFix = [
      'From 1234 Mon Sep 17 00:00:00 2001',
      'Subject: [PATCH] fix path traversal',
      '',
      'diff --git a/tests/test_files.py b/tests/test_files.py',
      'index 111..222 100644',
      '--- a/tests/test_files.py',
      '+++ b/tests/test_files.py',
      '@@ -1,2 +1,3 @@',
      ' def test_ok():',
      '+    assert True',
      '     pass',
      'diff --git a/src/files.py b/src/files.py',
      'index 333..444 100644',
      '--- a/src/files.py',
      '+++ b/src/files.py',
      '@@ -10,4 +10,4 @@ def read_item(name):',
      ' def read_item(name):',
      '-    return open(name).read()',
      '+    safe = sanitize(name)',
      '+    return open(safe).read()',
    ].join('\n');

    const inverted = invertUnifiedDiff(rawFix);
    expect(inverted).not.toBeNull();
    // Test file must be filtered out; only src/files.py remains.
    expect(inverted!.files).toHaveLength(1);
    const file = inverted!.files[0]!;
    expect(file.path).toBe('src/files.py');
    expect(file.addedLineRanges).toEqual([[11, 11]]);
    // After content (the vulnerable state) places `return open(name).read()` at line 11.
    expect(file.afterContent.split('\n')[10]).toBe('    return open(name).read()');
    expect(inverted!.diff).toContain('+    return open(name).read()');
    expect(inverted!.diff).toContain('-    safe = sanitize(name)');
  });

  it('scores HF cases cleanly in location-overlap mode without judge calls', async () => {
    const comment = (over: Partial<PostedComment>): PostedComment => ({
      severity: 'important',
      file_path: 'ghost/core/boot.js',
      line: 365,
      side: 'LEFT',
      category: 'bug',
      title: 'Removed slack.listen()',
      why_it_matters: 'Slack listeners never register.',
      confidence: 'high',
      ...over,
    });

    const res = await scoreHfCase({
      case_id: 'qodo:Ghost#1',
      dataset: 'qodo',
      subgroup: 'Ghost',
      allowLeftSide: true,
      truths: [
        {
          id: 't1',
          file_path: 'ghost/core/boot.js',
          line_range: [351, 377],
          title: 'Slack listeners never registered',
        },
        {
          id: 't2',
          file_path: 'ghost/core/boot.js',
          line_range: [313, 313],
          title: 'NPM referenced instead of Yarn',
        },
      ],
      findings: [comment({})],
    });

    expect(res.loc_tp).toBe(1);
    expect(res.loc_fn).toBe(1);
    expect(res.loc_fp).toBe(0);
    expect(res.recall).toBe(0.5);
    expect(res.precision).toBe(1);
  });

  it('parses judge JSON even when preceded or followed by explanatory prose', () => {
    const raw = `Here is the matching output:
{"truth_matches": [{"truth_id": "t-0", "finding_index": 1, "reason": "Exact match"}], "unmatched_assessments": []}
Note that comment 0 did not match any ground truth.`;
    const parsed = parseJudgeJson(raw);
    expect(parsed.truth_matches).toHaveLength(1);
    expect(parsed.truth_matches[0]?.truth_id).toBe('t-0');
    expect(parsed.truth_matches[0]?.finding_index).toBe(1);
    expect(parsed.unmatched_assessments).toEqual([]);
  });

  it('counts multi-component findings matching a single truth without flagging companion findings as false positives', () => {
    const score = aggregateJudgeOutput({
      case_id: 'circl-vuln:CVE-2026-54782',
      dataset: 'circl',
      subgroup: 'CWE-290',
      truths: [
        {
          id: 'circl-0',
          file_path: 'src/Saml.cs',
          line_range: [60, 98],
          title: 'SAML signature bypass',
        },
      ],
      findings: [
        {
          severity: 'critical',
          file_path: 'src/Saml.cs',
          line: 60,
          side: 'RIGHT',
          category: 'security',
          title: 'RequireSignedTokens removed',
          why_it_matters: 'Unsigned tokens accepted.',
          confidence: 'high',
        },
        {
          severity: 'critical',
          file_path: 'src/Saml.cs',
          line: 89,
          side: 'RIGHT',
          category: 'security',
          title: 'SignValidator is a no-op',
          why_it_matters: 'Signature never verified.',
          confidence: 'high',
        },
      ],
      loc: { tp: 1, fn: 0, fp: 1 },
      judged: {
        truth_matches: [
          {
            truth_id: 'circl-0',
            finding_index: 0,
            finding_indices: [0, 1],
            reason: 'Both findings identify parts of the SAML bypass.',
          },
        ],
        unmatched_assessments: [],
      },
    });

    expect(score.judge_tp).toBe(1);
    expect(score.judge_fn).toBe(0);
    expect(score.judge_fp).toBe(0);
    expect(score.adjusted_precision).toBe(1);
    expect(score.false_positives).toEqual([]);
  });

  it('allows one consolidated finding to satisfy multiple ground-truth entries without invalid strict precision', () => {
    const score = aggregateJudgeOutput({
      case_id: 'qodo:firefox-ios#1',
      dataset: 'qodo',
      subgroup: 'firefox-ios',
      truths: [
        {
          id: 'qodo-7',
          file_path: 'focus-ios/UIConstants.swift',
          line_range: [203, 203],
          title: 'Line 203 exceeds SwiftLint limit',
        },
        {
          id: 'qodo-8',
          file_path: 'focus-ios/UIConstants.swift',
          line_range: [204, 204],
          title: 'Line 204 exceeds SwiftLint limit',
        },
      ],
      findings: [
        {
          severity: 'minor',
          file_path: 'focus-ios/UIConstants.swift',
          line: 203,
          side: 'RIGHT',
          category: 'readability',
          title: '[repo-rules Rule 2] Lines 203 and 204 exceed 125-char limit',
          why_it_matters: 'Violates SwiftLint line_length rule on lines 203-204.',
          confidence: 'high',
        },
      ],
      loc: { tp: 1, fn: 1, fp: 0 },
      judged: {
        truth_matches: [
          {
            truth_id: 'qodo-7',
            finding_index: 0,
            reason: 'Consolidated finding explicitly flags line 203.',
          },
          {
            truth_id: 'qodo-8',
            finding_index: 0,
            reason: 'Same consolidated finding explicitly flags line 204.',
          },
        ],
        unmatched_assessments: [],
      },
    });

    expect(score.judge_tp).toBe(2);
    expect(score.judge_fn).toBe(0);
    expect(score.judge_fp).toBe(0);
    expect(score.precision).toBe(1);
    expect(score.adjusted_precision).toBe(1);
    expect(score.false_positives).toEqual([]);
  });

  it('uses maximum bipartite matching for location-based scoring regardless of finding order', async () => {
    const comment = (over: Partial<PostedComment>): PostedComment => ({
      severity: 'important',
      file_path: 'src/a.ts',
      line: 10,
      side: 'RIGHT',
      category: 'bug',
      title: 'Issue',
      why_it_matters: 'Bug.',
      confidence: 'high',
      ...over,
    });
    const res = await scoreHfCase({
      case_id: 'order-check',
      dataset: 'qodo',
      subgroup: 'test',
      lineSlack: 12,
      truths: [
        { id: 't1', file_path: 'src/a.ts', line_range: [20, 20], title: 'Issue 1' },
        { id: 't2', file_path: 'src/a.ts', line_range: [40, 40], title: 'Issue 2' },
      ],
      findings: [
        comment({ file_path: 'src/a.ts', line: 30, title: 'Near 20 and 40' }),
        comment({ file_path: 'src/a.ts', line: 10, title: 'Near 20 only' }),
      ],
    });
    expect(res.loc_tp).toBe(2);
    expect(res.loc_fn).toBe(0);
    expect(res.loc_fp).toBe(0);
    expect(res.recall).toBe(1);
    expect(res.precision).toBe(1);
  });

  it('aggregates dataset precision using unique matched findings rather than judge_tp', () => {
    const comment = (over: Partial<PostedComment>): PostedComment => ({
      severity: 'important',
      file_path: 'src/a.ts',
      line: 10,
      side: 'RIGHT',
      category: 'bug',
      title: 'Issue',
      why_it_matters: 'Bug.',
      confidence: 'high',
      ...over,
    });
    const score = aggregateJudgeOutput({
      case_id: 'consolidated-plus-fp',
      dataset: 'qodo',
      subgroup: 'test',
      truths: [
        { id: 't1', file_path: 'src/a.ts', line_range: [10, 10], title: 'Issue 1' },
        { id: 't2', file_path: 'src/a.ts', line_range: [11, 11], title: 'Issue 2' },
      ],
      findings: [
        comment({ file_path: 'src/a.ts', line: 10, title: 'Consolidated' }),
        comment({ file_path: 'src/a.ts', line: 50, title: 'Noise' }),
      ],
      loc: { tp: 1, fn: 1, fp: 1 },
      judged: {
        truth_matches: [
          { truth_id: 't1', finding_index: 0, reason: 'Matched t1' },
          { truth_id: 't2', finding_index: 0, reason: 'Matched t2' },
        ],
        unmatched_assessments: [
          { finding_index: 1, verdict: 'false_positive', reason: 'Unrelated' },
        ],
      },
    });
    const summary = summarizeDataset('qodo', [
      {
        case_id: 'consolidated-plus-fp',
        dataset: 'qodo',
        subgroup: 'test',
        pr_or_advisory: '1',
        score,
        findings: [],
        cost_usd: 0,
        turns: 1,
        wall_ms: 10,
        ended_reason: 'summary_posted',
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
      },
    ]);
    expect(summary.recall).toBe(1);
    expect(summary.precision).toBe(0.5);
    expect(summary.adjusted_precision).toBe(0.5);
  });
});
