import { describe, expect, it } from 'vitest';
import { sha256Hex } from './cache.js';
import type { LoadedReferenceCorpus, LoadedReferenceDoc } from './loader.js';
import {
  listReferenceCatalog,
  readReferenceSection,
  readReferenceSlice,
  searchReferenceCorpus,
} from './search.js';
import { extractDocumentSections } from './text.js';

function makeSingleDocCorpus(content: string): LoadedReferenceCorpus {
  return {
    docs: [
      {
        id: 'oversized',
        title: 'Oversized Doc',
        source: 'docs/oversized.txt',
        kind: 'repo',
        placement: 'on_demand',
        content,
        byte_length: Buffer.byteLength(content, 'utf-8'),
        content_sha256: sha256Hex(content),
        headings: [],
        truncated: false,
        cache_status: 'miss',
      },
    ],
    inline_docs: [],
    on_demand_docs: [],
    total_inline_bytes: 0,
    total_bytes: Buffer.byteLength(content, 'utf-8'),
    corpus_digest: 'digest-oversized',
    cache_dir: '/tmp/cache',
    cache_stats: { hits: 0, revalidated: 0, misses: 1, stale_fallbacks: 0, uncached: 0 },
    warnings: [],
  };
}

describe('readReferenceSlice', () => {
  it('caps an oversized first line within MAX_SLICE_BYTES on a UTF-8 boundary', () => {
    const longFirstLine = 'a'.repeat(12_000);
    const corpus = makeSingleDocCorpus(`${longFirstLine}\nsecond line`);

    const res = readReferenceSlice(corpus, { id: 'oversized', start_line: 1 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.truncated).toBe(true);
    expect(res.content.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(res.content, 'utf-8')).toBeLessThanOrEqual(8_192);
    expect(res.content).toContain('(truncated at 8192 bytes)');
    expect(res.returned_range).toEqual([1, 1]);
  });

  it('stops before adding subsequent lines that would exceed MAX_SLICE_BYTES', () => {
    const line = 'b'.repeat(5_000);
    const corpus = makeSingleDocCorpus(`${line}\n${line}\n${line}`);

    const res = readReferenceSlice(corpus, { id: 'oversized', start_line: 1 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.truncated).toBe(true);
    expect(res.returned_range).toEqual([1, 1]);
    expect(Buffer.byteLength(res.content, 'utf-8')).toBeLessThanOrEqual(8_192);
  });

  it('sets truncated to false when an explicit end_line completes and true when default slicing stops early', () => {
    const lines = Array.from({ length: 160 }, (_, idx) => `line ${idx + 1}`).join('\n');
    const corpus = makeSingleDocCorpus(lines);

    const explicit = readReferenceSlice(corpus, { id: 'oversized', start_line: 1, end_line: 2 });
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;
    expect(explicit.truncated).toBe(false);
    expect(explicit.returned_range).toEqual([1, 2]);

    const defaulted = readReferenceSlice(corpus, { id: 'oversized', start_line: 1 });
    expect(defaulted.ok).toBe(true);
    if (!defaulted.ok) return;
    expect(defaulted.truncated).toBe(true);
    expect(defaulted.returned_range).toEqual([1, 120]);

    const largeLine = 'c'.repeat(5_000);
    const byteCapped = readReferenceSlice(
      makeSingleDocCorpus(`${largeLine}\n${largeLine}\n${largeLine}`),
      { id: 'oversized', start_line: 1, end_line: 3 },
    );
    expect(byteCapped.ok).toBe(true);
    if (!byteCapped.ok) return;
    expect(byteCapped.truncated).toBe(true);
    expect(byteCapped.returned_range).toEqual([1, 1]);

    const customBudget = readReferenceSlice(
      makeSingleDocCorpus(`${'d'.repeat(1_000)}\n${'e'.repeat(1_000)}`),
      { id: 'oversized', start_line: 1, max_bytes: 1_200 },
    );
    expect(customBudget.ok).toBe(true);
    if (!customBudget.ok) return;
    expect(customBudget.truncated).toBe(true);
    expect(customBudget.returned_range).toEqual([1, 1]);

    const pastEof = readReferenceSlice(makeSingleDocCorpus('line 1\nline 2\nline 3'), {
      id: 'oversized',
      start_line: 1,
      end_line: 100,
    });
    expect(pastEof.ok).toBe(true);
    if (!pastEof.ok) return;
    expect(pastEof.truncated).toBe(false);
    expect(pastEof.returned_range).toEqual([1, 3]);
    expect(pastEof.total_lines).toBe(3);

    const outOfBounds = readReferenceSlice(makeSingleDocCorpus('line 1\nline 2\nline 3'), {
      id: 'oversized',
      start_line: 10,
    });
    expect(outOfBounds.ok).toBe(true);
    if (!outOfBounds.ok) return;
    expect(outOfBounds.content).toBe('');
    expect(outOfBounds.returned_range).toEqual([10, 10]);
    expect(outOfBounds.total_lines).toBe(3);
    expect(outOfBounds.truncated).toBe(false);
  });
});

function buildRichDoc(
  id: string,
  title: string,
  source: string,
  content: string,
): LoadedReferenceDoc {
  return {
    id,
    title,
    source,
    kind: 'repo',
    placement: 'on_demand',
    content,
    byte_length: Buffer.byteLength(content, 'utf-8'),
    content_sha256: sha256Hex(content),
    headings: [],
    sections: extractDocumentSections(content, source),
    truncated: false,
    cache_status: 'hit',
  };
}

describe('BM25 searchReferenceCorpus & readReferenceSection', () => {
  it('scores multi-line sections, boosts headings/phrases, returns +-2 context, and caps per-doc hits', () => {
    const authLines = [
      '# Authentication Standards',
      'General overview.',
      '## Token Rotation',
      'Rotate refresh tokens on every exchange.',
      'Bind session rotation state to device fingerprint.',
      '## Key Algorithm',
      'Line 1',
      'Line 2',
      'Sign JWT assertions strictly with RS256 asymmetric keys.',
      'Reject unsigned tokens immediately.',
      'End of key section.',
      '## Section 3',
      'jwt rs256 rotation note.',
      '## Section 4',
      'jwt rs256 rotation extra.',
      '## Section 5',
      'jwt rs256 rotation extra.',
      '## Section 6',
      'jwt rs256 rotation extra.',
    ].join('\n');

    const paymentsLines = [
      '# Payments Runbook',
      '## Retry Backoff',
      'Use exponential backoff for transient 503 responses.',
      'Also apply idempotency keys when retrying jwt-signed webhook calls.',
    ].join('\n');

    const docs = [
      buildRichDoc('auth', 'Auth Standards', 'docs/auth.md', authLines),
      buildRichDoc('payments', 'Payments Runbook', 'docs/payments.md', paymentsLines),
    ];
    const corpus: LoadedReferenceCorpus = {
      docs,
      inline_docs: [],
      on_demand_docs: docs,
      total_inline_bytes: 0,
      total_bytes: docs.reduce((s, d) => s + d.byte_length, 0),
      corpus_digest: 'digest-multi',
      cache_dir: '/tmp/cache',
      cache_stats: { hits: 2, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
      warnings: [],
    };

    // Multi-line query spans heading ("Token Rotation") + body lines ("device fingerprint").
    const multiLine = searchReferenceCorpus(corpus, 'token rotation device fingerprint');
    expect(multiLine.length).toBeGreaterThan(0);
    expect(multiLine[0]).toMatchObject({
      id: 'auth',
      section: 'Token Rotation',
      start_line: 3,
      end_line: 5,
    });
    expect(multiLine[0]!.score).toBeGreaterThan(0);
    expect(multiLine[0]!.snippet).toContain('Rotate refresh tokens on every exchange.');

    // +-2 context window around line 9 ("Sign JWT assertions...") includes lines 7-11.
    const jwtHits = searchReferenceCorpus(corpus, 'rs256 asymmetric');
    const keyAlgoHit = jwtHits.find((h) => h.section === 'Key Algorithm');
    expect(keyAlgoHit).toBeDefined();
    expect(keyAlgoHit!.line).toBe(9);
    expect(keyAlgoHit!.snippet).toContain('Line 1');
    expect(keyAlgoHit!.snippet).toContain('End of key section.');

    // Per-doc diversity cap (maxPerDoc=3) prevents auth's 5 sections from crowding out payments.
    const diverse = searchReferenceCorpus(corpus, 'jwt', { maxMatches: 5 });
    const authHits = diverse.filter((h) => h.id === 'auth');
    const payHits = diverse.filter((h) => h.id === 'payments');
    expect(authHits.length).toBe(3);
    expect(payHits.length).toBe(1);

    // Scoped `id` search bypasses the cross-doc cap of 3.
    const singleDoc = searchReferenceCorpus(corpus, 'jwt', { id: 'auth', maxMatches: 10 });
    expect(singleDoc.every((h) => h.id === 'auth')).toBe(true);
    expect(singleDoc.length).toBeGreaterThan(3);
  });

  it('jumps directly to matching section via readReferenceSection and reports available sections on miss', () => {
    const doc = buildRichDoc(
      'auth',
      'Auth Standards',
      'docs/auth.md',
      [
        '# Overview',
        'Intro.',
        '## Token Rotation',
        'Rotate tokens cleanly.',
        '## Logout',
        'Clear cookies.',
      ].join('\n'),
    );
    const corpus: LoadedReferenceCorpus = {
      docs: [doc],
      inline_docs: [],
      on_demand_docs: [doc],
      total_inline_bytes: 0,
      total_bytes: doc.byte_length,
      corpus_digest: 'digest-sec',
      cache_dir: '/tmp/cache',
      cache_stats: { hits: 1, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
      warnings: [],
    };

    const exact = readReferenceSection(corpus, { id: 'auth', section: 'token rotation' });
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      expect(exact.returned_range).toEqual([3, 4]);
      expect(exact.content).toBe('## Token Rotation\nRotate tokens cleanly.');
    }

    const substr = readReferenceSection(corpus, { id: 'auth', section: 'Rotation' });
    expect(substr.ok).toBe(true);
    if (substr.ok) {
      expect(substr.returned_range).toEqual([3, 4]);
    }

    const missing = readReferenceSection(corpus, { id: 'auth', section: 'Nonexistent' });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toContain("Available sections: 'Overview', 'Token Rotation', 'Logout'");
    }
  });

  it('caps section outlines returned by listReferenceCatalog for heading-heavy documents', () => {
    const manyHeadings = Array.from(
      { length: 50 },
      (_, i) => `## Section ${i + 1}\nBody ${i + 1}.`,
    ).join('\n');
    const doc = buildRichDoc('big', 'Big Doc', 'docs/big.md', manyHeadings);
    const corpus: LoadedReferenceCorpus = {
      docs: [doc],
      inline_docs: [],
      on_demand_docs: [doc],
      total_inline_bytes: 0,
      total_bytes: doc.byte_length,
      corpus_digest: 'digest-big',
      cache_dir: '/tmp/cache',
      cache_stats: { hits: 1, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
      warnings: [],
    };

    const catalog = listReferenceCatalog(corpus);
    expect(catalog).toHaveLength(1);
    expect(catalog[0]!.sections).toHaveLength(12);
    expect(catalog[0]!.total_sections).toBe(50);
    expect(catalog[0]!.sections_truncated).toBe(true);
  });
});
