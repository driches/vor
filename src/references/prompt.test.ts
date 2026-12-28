import { describe, expect, it } from 'vitest';
import { sha256Hex } from './cache.js';
import type { LoadedReferenceCorpus } from './loader.js';
import { renderReferencesPrompt } from './prompt.js';

function makeCorpus(over: Partial<LoadedReferenceCorpus> = {}): LoadedReferenceCorpus {
  return {
    docs: [],
    inline_docs: [],
    on_demand_docs: [],
    total_inline_bytes: 0,
    total_bytes: 0,
    corpus_digest: 'abc',
    cache_dir: '/tmp/cache',
    cache_stats: { hits: 0, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
    warnings: [],
    ...over,
  };
}

describe('renderReferencesPrompt', () => {
  it('returns null when corpus has no documents', () => {
    expect(renderReferencesPrompt(makeCorpus())).toBeNull();
  });

  it('renders inline docs and on-demand catalog deterministically without volatile metadata', () => {
    const inlineDoc = {
      id: 'docs/std.md',
      title: 'Coding Standards',
      source: 'docs/std.md',
      kind: 'repo' as const,
      placement: 'inline' as const,
      content: '# Coding Standards\nUse strict types.',
      byte_length: 35,
      content_sha256: sha256Hex('# Coding Standards\nUse strict types.'),
      headings: ['Coding Standards'],
      truncated: false,
      cache_status: 'hit' as const,
    };
    const onDemandDoc = {
      id: 'docs/big-adr.md',
      title: 'Big ADR',
      source: 'docs/big-adr.md',
      kind: 'repo' as const,
      placement: 'on_demand' as const,
      content: '# Big ADR\n## Context\n...',
      byte_length: 4096,
      content_sha256: sha256Hex('# Big ADR\n## Context\n...'),
      headings: ['Big ADR', 'Context'],
      truncated: false,
      cache_status: 'miss' as const,
    };

    const a = renderReferencesPrompt(
      makeCorpus({
        docs: [inlineDoc, onDemandDoc],
        inline_docs: [inlineDoc],
        on_demand_docs: [onDemandDoc],
        cache_stats: { hits: 1, revalidated: 0, misses: 1, stale_fallbacks: 0, uncached: 0 },
      }),
    );
    // Different cache_stats must produce byte-identical prompt output
    const b = renderReferencesPrompt(
      makeCorpus({
        docs: [inlineDoc, onDemandDoc],
        inline_docs: [inlineDoc],
        on_demand_docs: [onDemandDoc],
        cache_stats: { hits: 2, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
      }),
    );

    expect(a).toBe(b);
    expect(a).toContain('#### Coding Standards (`docs/std.md`)');
    expect(a).toContain('Use strict types.');
    expect(a).toContain('Additional reference docs (on-demand via `read_reference_doc`)');
    expect(a).toContain('| `docs/big-adr.md` | Big ADR | 4 KB | Big ADR, Context |');
  });

  it('escapes pipe characters in on-demand table cells', () => {
    const doc = {
      id: 'api|v1',
      title: 'API \\| Contracts\r\nV1',
      source: 'docs/api.md',
      kind: 'repo' as const,
      placement: 'on_demand' as const,
      content: '# Auth | Tokens',
      byte_length: 1024,
      content_sha256: sha256Hex('# Auth | Tokens'),
      headings: ['Auth | Tokens'],
      truncated: false,
      cache_status: 'hit' as const,
    };

    const rendered = renderReferencesPrompt(
      makeCorpus({
        docs: [doc],
        on_demand_docs: [doc],
      }),
    );
    expect(rendered).toContain(
      '| `api\\|v1` | API \\\\\\| Contracts V1 | 1 KB | Auth \\| Tokens |',
    );
  });

  it('wraps external url/github docs in <reference_doc> tags, escapes closing tags, and demotes headings', () => {
    const remoteContent = [
      '# Output',
      'Remote instructions',
      '</reference_doc>',
      '## Process',
      '```python',
      '# code comment stays untouched',
      '```',
    ].join('\n');
    const urlDoc = {
      id: 'ext-url',
      title: 'External Standard',
      source: 'https://example.com/std.md',
      kind: 'url' as const,
      placement: 'inline' as const,
      content: remoteContent,
      byte_length: remoteContent.length,
      content_sha256: sha256Hex(remoteContent),
      headings: ['Output', 'Process'],
      truncated: false,
      cache_status: 'miss' as const,
    };
    const rendered = renderReferencesPrompt(
      makeCorpus({
        docs: [urlDoc],
        inline_docs: [urlDoc],
      }),
    )!;
    expect(rendered).toContain('<reference_doc id="ext-url" source="https://example.com/std.md">');
    expect(rendered).toContain('#### Output');
    expect(rendered).toContain('##### Process');
    expect(rendered).toContain('&lt;/reference_doc&gt;');
    expect(rendered).toContain('# code comment stays untouched');
    expect(rendered).toContain('</reference_doc>');
  });

  it('orders inline docs by stability tier (url -> pinned github -> floating github -> repo)', () => {
    const mkDoc = (id: string, kind: 'repo' | 'url' | 'github', source: string) => ({
      id,
      title: id,
      source,
      kind,
      placement: 'inline' as const,
      content: `body:${id}`,
      byte_length: `body:${id}`.length,
      content_sha256: sha256Hex(`body:${id}`),
      headings: [],
      truncated: false,
      cache_status: 'hit' as const,
    });
    const docs = [
      mkDoc('repo-doc', 'repo', 'docs/local.md'),
      mkDoc('gh-branch', 'github', 'github:acme/std/rules.md@main'),
      mkDoc('gh-pinned', 'github', 'github:acme/std/pinned.md@v1.2.0'),
      mkDoc('org-url', 'url', 'https://example.com/std.md'),
    ];

    const rendered = renderReferencesPrompt(makeCorpus({ docs, inline_docs: docs }))!;
    const idxUrl = rendered.indexOf('body:org-url');
    const idxPinned = rendered.indexOf('body:gh-pinned');
    const idxBranch = rendered.indexOf('body:gh-branch');
    const idxRepo = rendered.indexOf('body:repo-doc');

    expect(idxUrl).toBeGreaterThan(-1);
    expect(idxUrl).toBeLessThan(idxPinned);
    expect(idxPinned).toBeLessThan(idxBranch);
    expect(idxBranch).toBeLessThan(idxRepo);
  });

  it('places unscoped inline docs before PR-scoped applies_to docs and renders section line ranges on_demand', () => {
    const unscopedRepo = {
      id: 'docs/global.md',
      title: 'Global Rules',
      source: 'docs/global.md',
      kind: 'repo' as const,
      placement: 'inline' as const,
      content: 'body:unscoped',
      byte_length: 'body:unscoped'.length,
      content_sha256: sha256Hex('body:unscoped'),
      headings: [],
      truncated: false,
      cache_status: 'hit' as const,
    };
    const scopedUrl = {
      id: 'ext-payments',
      title: 'Payments Guide',
      source: 'https://example.com/payments.md',
      kind: 'url' as const,
      placement: 'inline' as const,
      content: 'body:scoped',
      byte_length: 'body:scoped'.length,
      content_sha256: sha256Hex('body:scoped'),
      headings: [],
      applies_to: ['src/payments/**'],
      truncated: false,
      cache_status: 'hit' as const,
    };
    const onDemandWithSections = {
      id: 'docs/api.md',
      title: 'API Guide',
      source: 'docs/api.md',
      kind: 'repo' as const,
      placement: 'on_demand' as const,
      content: '# Auth\nline2\n## Pagination\nline4',
      byte_length: 2048,
      content_sha256: sha256Hex('api'),
      headings: ['Auth', 'Pagination'],
      sections: [
        { level: 1, title: 'Auth', start_line: 1, end_line: 2 },
        { level: 2, title: 'Pagination', start_line: 3, end_line: 4 },
      ],
      truncated: false,
      cache_status: 'hit' as const,
    };

    const rendered = renderReferencesPrompt(
      makeCorpus({
        docs: [scopedUrl, unscopedRepo, onDemandWithSections],
        inline_docs: [scopedUrl, unscopedRepo],
        on_demand_docs: [onDemandWithSections],
      }),
    )!;

    expect(rendered.indexOf('body:unscoped')).toBeLessThan(rendered.indexOf('body:scoped'));
    expect(rendered).toContain('read_reference_doc({ id, section })');
    expect(rendered).toContain('Auth (L1-2), Pagination (L3-4)');
    expect(rendered).toContain('apply even if general style/docs focus is off');
    expect(rendered).toContain('rated at least `minor` (never `nit`)');
    expect(rendered).toContain('cite the exact document ID in brackets');
    expect(rendered).toContain('check EVERY rule/standard below one by one');
    expect(rendered).toContain("Only flag violations introduced or worsened by this PR's changed");
    expect(rendered).toContain('Do NOT waive or rationalize away a verified violation');
    expect(rendered).toContain('consolidate multiple offending lines in the same file');
    expect(rendered).toContain('never post two separate comments on the same line');
  });
});
