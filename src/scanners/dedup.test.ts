/**
 * Tests for the two-pass scanner-finding dedup utilities.
 *
 * Pass 1 (cross-scanner): collapses duplicate findings produced by multiple
 * scanners in the same run. The higher-confidence one wins; ties break to
 * the earlier-listed scanner so the runner's perScanner-order metric stays
 * deterministic.
 *
 * Pass 2 (post-filter cross-AI): drops scanner-sourced comments that overlap
 * a surviving AI comment in a security-adjacent category within 3 lines,
 * EXCEPT for dependency-cve findings which carry hard CVE evidence and
 * should never be silently suppressed. Runs over the post-filter kept list
 * so scanner findings only lose to AI comments that actually post.
 */
import { describe, expect, it } from 'vitest';
import type { Category, Confidence, PostedComment, ScannerId, Severity } from '../types.js';
import { dedupAcrossScanners, dedupKeptScannerComments } from './dedup.js';
import type { ScanFinding } from './types.js';

// -----------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------

function makeFinding(over: Partial<ScanFinding> = {}): ScanFinding {
  const scanner: ScannerId = over.scanner ?? 'secrets';
  return {
    scanner,
    rule_id: 'secret:aws-access-key-id',
    file_path: 'src/foo.ts',
    line: 10,
    severity: 'critical',
    category: 'vulnerability',
    title: 'Possible AWS access key id',
    description: 'desc',
    confidence: 'high',
    evidence: { kind: 'secret', masked_match: 'AKIA...CDEF', pattern_id: 'aws-access-key-id' },
    fingerprint: 'fp-1',
    ...over,
  };
}

function makeScannerComment(
  over: Partial<PostedComment> & { scanner?: ScannerId } = {},
): PostedComment {
  const scanner = over.scanner ?? 'secrets';
  // Build base then override; explicitly forward `source` so callers can opt
  // out (e.g. by passing source: undefined for the "no source means AI" path
  // tested below).
  return {
    severity: 'critical' as Severity,
    file_path: 'src/foo.ts',
    line: 10,
    side: 'RIGHT',
    category: 'vulnerability' as Category,
    title: 'Possible AWS access key id',
    why_it_matters: 'desc',
    confidence: 'high' as Confidence,
    source: { kind: 'scanner', scanner, rule_id: 'secret:aws-access-key-id' },
    ...over,
  };
}

function makeAiComment(over: Partial<PostedComment> = {}): PostedComment {
  return {
    severity: 'important',
    file_path: 'src/foo.ts',
    line: 10,
    side: 'RIGHT',
    category: 'security' as Category,
    title: 'Hardcoded credential',
    why_it_matters: 'Anyone with read access to this repo can exfiltrate it.',
    confidence: 'high' as Confidence,
    source: { kind: 'agent', model: 'claude-sonnet-4-6' },
    ...over,
  };
}

// -----------------------------------------------------------------
// dedupAcrossScanners
// -----------------------------------------------------------------

describe('dedupAcrossScanners', () => {
  it('collapses two findings with identical fingerprint, keeping the higher-confidence one', () => {
    const lowConf = makeFinding({
      scanner: 'secrets',
      confidence: 'low',
      fingerprint: 'fp-shared',
    });
    const highConf = makeFinding({
      scanner: 'dependency-cve',
      confidence: 'high',
      fingerprint: 'fp-shared',
    });
    const out = dedupAcrossScanners([lowConf, highConf]);
    expect(out).toHaveLength(1);
    expect(out[0]!.confidence).toBe('high');
    expect(out[0]!.scanner).toBe('dependency-cve');
  });

  it('keeps both findings when fingerprints and (file,line,rule_id) triples differ', () => {
    const a = makeFinding({ fingerprint: 'fp-a', line: 10, rule_id: 'rule-a' });
    const b = makeFinding({ fingerprint: 'fp-b', line: 20, rule_id: 'rule-b' });
    const out = dedupAcrossScanners([a, b]);
    expect(out).toHaveLength(2);
  });

  it('collapses on identical (file_path, line, rule_id) even when fingerprints differ', () => {
    const a = makeFinding({ fingerprint: 'fp-a', confidence: 'low' });
    const b = makeFinding({ fingerprint: 'fp-b', confidence: 'high' });
    // Same file_path, line, rule_id but different fingerprints — should
    // still collapse to one finding (the high-confidence one).
    const out = dedupAcrossScanners([a, b]);
    expect(out).toHaveLength(1);
    expect(out[0]!.confidence).toBe('high');
  });

  it('on equal confidence, ties break to the earlier-listed scanner (input order)', () => {
    const first = makeFinding({
      scanner: 'secrets',
      fingerprint: 'fp-shared',
      title: 'first',
    });
    const second = makeFinding({
      scanner: 'dependency-cve',
      fingerprint: 'fp-shared',
      title: 'second',
    });
    const out = dedupAcrossScanners([first, second]);
    expect(out).toHaveLength(1);
    expect(out[0]!.title).toBe('first');
  });

  it('returns an empty array for an empty input', () => {
    expect(dedupAcrossScanners([])).toEqual([]);
  });

  it('merges two previously-disjoint slots when a third finding bridges their keys', () => {
    // Regression for the divergent-fp/triple bug: scanner A reports a
    // finding with (fp=X, triple=t1), scanner B reports a finding with
    // (fp=Y, triple=t2). They land in distinct slots. Then scanner C
    // reports (fp=X, triple=t2) — which matches A by fingerprint AND B by
    // triple. Without the merge, A and B remain as separate entries in
    // the output (silent duplicate). With the merge, all three collapse
    // into one finding.
    const a = makeFinding({
      scanner: 'secrets',
      fingerprint: 'fp-X',
      file_path: 'a.ts',
      line: 1,
      rule_id: 'rule-1',
      confidence: 'low',
      title: 'A',
    });
    const b = makeFinding({
      scanner: 'secrets',
      fingerprint: 'fp-Y',
      file_path: 'a.ts',
      line: 2,
      rule_id: 'rule-2',
      confidence: 'medium',
      title: 'B',
    });
    const c = makeFinding({
      scanner: 'secrets',
      fingerprint: 'fp-X', // matches A
      file_path: 'a.ts',
      line: 2,
      rule_id: 'rule-2', // matches B's triple
      confidence: 'high',
      title: 'C',
    });
    const out = dedupAcrossScanners([a, b, c]);
    expect(out).toHaveLength(1);
    // The highest-confidence finding wins.
    expect(out[0]!.confidence).toBe('high');
    expect(out[0]!.title).toBe('C');
  });
});

// -----------------------------------------------------------------
// dedupKeptScannerComments (Pass 2 — post-filter)
// -----------------------------------------------------------------

describe('dedupKeptScannerComments', () => {
  it('drops a scanner comment that overlaps an AI security comment within 3 lines', () => {
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const ai = makeAiComment({ category: 'security', line: 12 });
    const out = dedupKeptScannerComments([scanner, ai]);
    // Only the AI comment survives.
    expect(out).toEqual([ai]);
  });

  it('keeps a scanner comment at boundary distance=3 only if the category misses', () => {
    // distance=3 is INSIDE the window. Pair with a non-adjacent category to
    // verify the category check is what saves it.
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const ai = makeAiComment({ category: 'readability', line: 7 });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([scanner, ai]);
  });

  it('drops the scanner comment at boundary distance=3 with a security-adjacent AI category', () => {
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const ai = makeAiComment({ category: 'data-loss', line: 7 });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([ai]);
  });

  it('keeps a scanner comment when the line distance exceeds 3', () => {
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const ai = makeAiComment({ category: 'security', line: 15 });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([scanner, ai]);
  });

  it('protects dependency-cve scanner comments even when an AI comment overlaps closely', () => {
    const cve = makeScannerComment({
      scanner: 'dependency-cve',
      line: 10,
      source: {
        kind: 'scanner',
        scanner: 'dependency-cve',
        rule_id: 'osv:CVE-2021-1234',
        cve_id: 'CVE-2021-1234',
      },
    });
    const ai = makeAiComment({ category: 'vulnerability', line: 10 });
    const out = dedupKeptScannerComments([cve, ai]);
    expect(out).toEqual([cve, ai]);
  });

  it('keeps a scanner comment when the overlapping AI comment is non-security-adjacent', () => {
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const ai = makeAiComment({ category: 'readability', line: 10 });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([scanner, ai]);
  });

  it('keeps the scanner comment when the overlapping AI comment is category=bug', () => {
    // Rationale (Codex P2 on the prior fix): `bug` is too broad to count as
    // security-adjacent. A nearby unrelated bug note (e.g. null deref) must
    // NOT suppress a real scanner secret/SAST finding by line proximity alone.
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const ai = makeAiComment({ category: 'bug', line: 7 });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([scanner, ai]);
  });

  it('keeps the scanner comment when the AI comment is on a different file', () => {
    const scanner = makeScannerComment({ scanner: 'secrets', file_path: 'src/foo.ts', line: 10 });
    const ai = makeAiComment({ category: 'security', file_path: 'src/bar.ts', line: 10 });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([scanner, ai]);
  });

  it('passes scanner comments through unchanged when there are no AI comments in the kept list', () => {
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const out = dedupKeptScannerComments([scanner]);
    expect(out).toEqual([scanner]);
  });

  it('returns an empty array for an empty kept list', () => {
    expect(dedupKeptScannerComments([])).toEqual([]);
  });

  it('keeps the scanner comment when the AI comment is on a different side (LEFT vs RIGHT)', () => {
    // A LEFT-side AI comment anchors at the PR's BASE blob; a RIGHT-side
    // scanner finding points at HEAD. They reference different code
    // positions even though file_path + line numerically overlap, so they
    // must NOT cross-dedup. Without the `side` check the LEFT-side AI
    // would silently suppress the RIGHT-side scanner finding.
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10, side: 'RIGHT' });
    const ai = makeAiComment({ category: 'security', line: 10, side: 'LEFT' });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([scanner, ai]);
  });

  it('drops a secrets scanner finding on the SAME line as a sourceless AI security comment (PR #12 regression)', () => {
    // Smoke-test PR #12 reproduction: agent posts category='security' on line
    // 11 (sourceless — production AI comments do not set `source`), secrets
    // scanner emits category='vulnerability' on the same line 11. Both
    // shipped in production; the scanner finding should have been suppressed.
    // Distance is 0 (same line), well inside the ±3 window. AI category is
    // 'security' which is security-adjacent. Scanner is 'secrets' (not the
    // protected dependency-cve), so suppression must fire.
    const ai: PostedComment = {
      severity: 'critical',
      file_path: 'examples/smoke-test-bad-code.ts',
      line: 11,
      side: 'RIGHT',
      category: 'security',
      title: 'Hardcoded AWS access key ID',
      why_it_matters:
        'Committing an AKIA key in source code leaks credentials to anyone with repo access.',
      confidence: 'high',
    };
    const scanner = makeScannerComment({
      scanner: 'secrets',
      file_path: 'examples/smoke-test-bad-code.ts',
      line: 11,
      category: 'vulnerability',
      title: 'Possible AWS access key id in smoke-test-bad-code.ts',
    });
    const out = dedupKeptScannerComments([ai, scanner]);
    expect(out).toEqual([ai]);
  });

  it('treats a comment with no `source` as AI (backward compat) and dedups against it', () => {
    // `source` is optional on PostedComment; absence is treated as AI per the
    // type comment. A scanner finding overlapping a sourceless security
    // comment should still be suppressed.
    const scanner = makeScannerComment({ scanner: 'secrets', line: 10 });
    const ai: PostedComment = {
      severity: 'important',
      file_path: 'src/foo.ts',
      line: 12,
      side: 'RIGHT',
      category: 'security',
      title: 'Sourceless AI comment',
      why_it_matters: 'AI-originated; source field omitted for backward compat.',
      confidence: 'high',
    };
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([ai]);
  });

  it('architecture: keeps AI comment with suggestion and preserves matched static rule_id within ±1 line', () => {
    const scanner = makeScannerComment({
      scanner: 'architecture',
      category: 'architecture',
      line: 10,
      source: {
        kind: 'scanner',
        scanner: 'architecture',
        rule_id: 'arch:layer:domain-to-infra',
      },
    });
    const ai = makeAiComment({
      category: 'architecture',
      line: 11,
      suggestion: 'import type { OrderRepo } from "../domain/ports";',
      why_it_matters: 'Domain must depend on ports rather than concrete adapters.',
    });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toHaveLength(1);
    expect(out[0]?.source?.kind).toBe('agent');
    expect(out[0]?.suggestion).toBe('import type { OrderRepo } from "../domain/ports";');
    expect(out[0]?.why_it_matters).toContain('_matched static rule: `arch:layer:domain-to-infra`_');
  });

  it('architecture: keeps deterministic scanner finding and drops duplicate AI comment when AI lacks suggestion', () => {
    const scanner = makeScannerComment({
      scanner: 'architecture',
      category: 'architecture',
      line: 10,
      source: {
        kind: 'scanner',
        scanner: 'architecture',
        rule_id: 'arch:layer:domain-to-infra',
      },
    });
    const ai = makeAiComment({
      category: 'architecture',
      line: 10,
      why_it_matters: 'Layer violation without concrete suggestion.',
    });
    const out = dedupKeptScannerComments([ai, scanner]);
    expect(out).toEqual([scanner]);
  });

  it('architecture: keeps both findings when AI architecture comment is 2-3 lines below static import violation', () => {
    const scanner = makeScannerComment({
      scanner: 'architecture',
      category: 'architecture',
      line: 10,
      source: {
        kind: 'scanner',
        scanner: 'architecture',
        rule_id: 'arch:layer:domain-to-infra',
      },
    });
    const ai = makeAiComment({
      category: 'architecture',
      line: 12,
      why_it_matters: 'Service class mixes orchestration and persistence logic.',
    });
    const out = dedupKeptScannerComments([scanner, ai]);
    expect(out).toEqual([scanner, ai]);
  });

  it('architecture: AI security or data-loss comment within ±3 lines never suppresses architecture scanner', () => {
    const scanner = makeScannerComment({
      scanner: 'architecture',
      category: 'architecture',
      line: 10,
      source: {
        kind: 'scanner',
        scanner: 'architecture',
        rule_id: 'arch:layer:domain-to-infra',
      },
    });
    const aiSec = makeAiComment({ category: 'security', line: 10 });
    const aiLoss = makeAiComment({ category: 'data-loss', line: 12 });
    const out = dedupKeptScannerComments([scanner, aiSec, aiLoss]);
    expect(out).toEqual([scanner, aiSec, aiLoss]);
  });

  it('architecture: preserves AI finding with multi-file remediation over co-located static rule', () => {
    const scanner = makeScannerComment({
      scanner: 'architecture',
      category: 'architecture',
      line: 10,
      source: {
        kind: 'scanner',
        scanner: 'architecture',
        rule_id: 'arch:layer:domain-to-infra',
      },
    });
    const ai = makeAiComment({
      category: 'architecture',
      line: 10,
      suggestion: undefined,
      remediation:
        'Extract OrderRepository port in domain/ and inject implementation in composition root.',
      why_it_matters: 'Direct DB import couples domain logic to infrastructure.',
    });
    const out = dedupKeptScannerComments([ai, scanner]);
    expect(out).toHaveLength(1);
    expect(out[0]!.remediation).toContain('OrderRepository');
    expect(out[0]!.why_it_matters).toContain('_matched static rule: `arch:layer:domain-to-infra`_');
  });
});
