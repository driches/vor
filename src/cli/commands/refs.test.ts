import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import type { ReviewConfig } from '../../config/types.js';
import { DiskReferenceCache, sha256Hex } from '../../references/cache.js';
import { canonicalWorkspaceId, type LoadedReferenceCorpus } from '../../references/loader.js';
import {
  buildActiveCacheMatcher,
  findContextIncludeOverlaps,
  narrowSourcesForId,
  readCachedReferenceById,
  renderRefsPrune,
  renderRefsStatus,
  renderRefsSync,
} from './refs.js';

describe('vor refs renderers', () => {
  it('renders sync and cache status output cleanly without emoji', () => {
    const content = '# Standards\nUse domain events.';
    const sha = sha256Hex(content);
    const corpus: LoadedReferenceCorpus = {
      docs: [
        {
          id: 'docs/std.md',
          title: 'Standards',
          source: 'docs/std.md',
          kind: 'repo',
          placement: 'inline',
          content,
          byte_length: Buffer.byteLength(content),
          content_sha256: sha,
          headings: ['Standards'],
          truncated: false,
          cache_status: 'hit',
        },
      ],
      inline_docs: [
        {
          id: 'docs/std.md',
          title: 'Standards',
          source: 'docs/std.md',
          kind: 'repo',
          placement: 'inline',
          content,
          byte_length: Buffer.byteLength(content),
          content_sha256: sha,
          headings: ['Standards'],
          truncated: false,
          cache_status: 'hit',
        },
      ],
      on_demand_docs: [],
      total_inline_bytes: Buffer.byteLength(content),
      total_bytes: Buffer.byteLength(content),
      corpus_digest: 'abcdef1234567890',
      cache_dir: '/tmp/vor-refs-cache',
      cache_stats: { hits: 1, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
      warnings: [],
    };

    const syncOut = renderRefsSync(corpus);
    expect(syncOut).toContain('VOR reference documentation sync');
    expect(syncOut).toContain('docs/std.md');
    expect(syncOut).toContain('1 hit');

    const nowMs = Date.parse('2026-11-20T12:10:00.000Z');
    const statusOut = renderRefsStatus({
      enabled: true,
      configured_sources: 1,
      cache_dir: '/tmp/vor-refs-cache',
      nowMs,
      cache_bytes: 500,
      max_cache_bytes: 1000,
      max_inline_bytes: 20,
      overlap_warnings: [
        "Reference source 'docs/std.md' overlaps with context.include entry 'docs/**'.",
      ],
      entries: [
        {
          version: 1,
          key: 'url:https://example.com/std.md',
          source_id: 'docs/std.md',
          title: 'Standards',
          kind: 'url',
          content_sha256: sha,
          etag: '"v1"',
          fetched_at: '2026-11-20T12:00:00.000Z',
          ttl_seconds: 3600,
          byte_length: 30,
          headings: ['Standards'],
        },
      ],
    });
    expect(statusOut).toContain('fresh');
    expect(statusOut).toContain('etag');
    expect(statusOut).toContain('~8 tok');
    expect(statusOut).toContain('disk cache: 500B / 1000B (50%)');
    expect(statusOut).toContain('exceeds max_inline_bytes');
    expect(statusOut).toContain('Warning: Reference source');
  });

  it('detects context.include overlaps, narrows show sources, reads cached entries, and prunes orphans', () => {
    const cfg: ReviewConfig = {
      ...DEFAULT_CONFIG,
      context: { ...DEFAULT_CONFIG.context, include: ['AGENTS.md', 'docs/guides/**'] },
      references: {
        ...DEFAULT_CONFIG.references,
        enabled: true,
        sources: [
          'AGENTS.md',
          'docs/guides/api.md',
          'docs/adr/*.md',
          'https://example.com/std.md',
          'github:acme/rules/security.md@main',
        ],
      },
    };

    const overlaps = findContextIncludeOverlaps(cfg);
    expect(overlaps).toHaveLength(2);
    expect(overlaps[0]).toContain('AGENTS.md');
    expect(overlaps[1]).toContain('docs/guides/api.md');

    expect(narrowSourcesForId(cfg, 'docs/guides/api.md')).toEqual(['docs/guides/api.md']);
    expect(narrowSourcesForId(cfg, 'docs/adr/001.md')).toEqual(['docs/adr/*.md']);
    expect(narrowSourcesForId(cfg, 'example.com/std.md')).toEqual(['https://example.com/std.md']);
    expect(narrowSourcesForId(cfg, 'github:acme/rules/security.md')).toEqual([
      'github:acme/rules/security.md@main',
    ]);
    expect(narrowSourcesForId(cfg, 'nonexistent.md')).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'vor-refs-cli-test-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const t0 = Date.parse('2026-12-01T12:00:00.000Z');
      cache.set(
        'url:https://example.com/std.md',
        {
          version: 1,
          key: 'url:https://example.com/std.md',
          source_id: 'example.com/std.md',
          title: 'Active URL',
          kind: 'url',
          content_sha256: sha256Hex('active'),
          fetched_at: new Date(t0).toISOString(),
          ttl_seconds: 3600,
          byte_length: 6,
          headings: [],
        },
        'active',
      );
      cache.set(
        'url:https://removed.example.com/old.md',
        {
          version: 1,
          key: 'url:https://removed.example.com/old.md',
          source_id: 'removed.example.com/old.md',
          title: 'Orphan URL',
          kind: 'url',
          content_sha256: sha256Hex('old'),
          fetched_at: new Date(t0).toISOString(),
          ttl_seconds: 3600,
          byte_length: 3,
          headings: [],
        },
        'old',
      );

      const cached = readCachedReferenceById(cache, 'example.com/std.md', t0 + 1000, {
        workspaceDir: '/tmp/ws-current',
        config: cfg,
      });
      expect(cached?.status).toBe('hit');
      expect(cached?.content).toBe('active');
      expect(readCachedReferenceById(cache, 'missing.md', t0 + 1000)).toBeNull();

      const pruned = cache.prune({
        nowMs: t0 + 1000,
        stale: false,
        isActive: buildActiveCacheMatcher(cfg),
      });
      expect(pruned.removed_ids).toEqual(['removed.example.com/old.md']);
      const rendered = renderRefsPrune({ ...pruned, cache_dir: dir, dry_run: false });
      expect(rendered).toContain('Removed 1 cache entry');
      expect(rendered).toContain('removed.example.com/old.md');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scopes cached reference lookups to the current workspace and configured sources', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-refs-ws-scope-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const t0 = Date.parse('2026-12-01T12:00:00.000Z');
      const wsA = '/tmp/vor-ws-a';
      const wsB = '/tmp/vor-ws-b';
      const wsC = '/tmp/vor-ws-c';
      const keyA = `repo:local/local:ws:${canonicalWorkspaceId(wsA)}:guide.md`;
      const keyB = `repo:local/local:ws:${canonicalWorkspaceId(wsB)}:guide.md`;
      const otherGhKey = 'github:other/org@main:shared.md';

      cache.set(
        keyA,
        {
          version: 1,
          key: keyA,
          source_id: 'guide.md',
          title: 'Guide A',
          kind: 'repo',
          content_sha256: sha256Hex('project A'),
          fetched_at: new Date(t0).toISOString(),
          ttl_seconds: 3600,
          byte_length: 9,
          headings: [],
        },
        'project A',
      );
      cache.set(
        keyB,
        {
          version: 1,
          key: keyB,
          source_id: 'guide.md',
          title: 'Guide B',
          kind: 'repo',
          content_sha256: sha256Hex('project B'),
          fetched_at: new Date(t0).toISOString(),
          ttl_seconds: 3600,
          byte_length: 9,
          headings: [],
        },
        'project B',
      );
      cache.set(
        otherGhKey,
        {
          version: 1,
          key: otherGhKey,
          source_id: 'shared',
          title: 'Other Shared',
          kind: 'github',
          content_sha256: sha256Hex('other org'),
          fetched_at: new Date(t0).toISOString(),
          ttl_seconds: 3600,
          byte_length: 9,
          headings: [],
        },
        'other org',
      );

      const guideCfg: ReviewConfig = {
        ...DEFAULT_CONFIG,
        references: { ...DEFAULT_CONFIG.references, enabled: true, sources: ['guide.md'] },
      };
      expect(
        readCachedReferenceById(cache, 'guide.md', t0 + 1000, {
          workspaceDir: wsB,
          config: guideCfg,
        })?.content,
      ).toBe('project B');
      expect(
        readCachedReferenceById(cache, 'guide.md', t0 + 1000, {
          workspaceDir: wsC,
          config: guideCfg,
        }),
      ).toBeNull();
      // Custom ID belonging to another repo not configured in wsB must not match by source_id.
      expect(
        readCachedReferenceById(cache, 'shared', t0 + 1000, {
          workspaceDir: wsB,
          config: guideCfg,
        }),
      ).toBeNull();

      // Workspace-scoped orphan pruning: wsB removing `old.md` must prune wsB's orphan
      // without deleting wsA's `guide.md` or unattributed shared remote entries.
      const wsBOrphanKey = `repo:local/local:ws:${canonicalWorkspaceId(wsB)}:old.md`;
      cache.set(
        wsBOrphanKey,
        {
          version: 1,
          key: wsBOrphanKey,
          source_id: 'old.md',
          title: 'Old B',
          kind: 'repo',
          content_sha256: sha256Hex('old b'),
          fetched_at: new Date(t0).toISOString(),
          ttl_seconds: 3600,
          byte_length: 5,
          headings: [],
        },
        'old b',
      );
      const sharedPrune = cache.prune({
        nowMs: t0 + 1000,
        stale: false,
        isActive: buildActiveCacheMatcher(guideCfg, { workspaceDir: wsB, sharedCache: true }),
      });
      expect(sharedPrune.removed_ids).toEqual(['old.md']);
      expect(
        cache
          .list()
          .map((m) => m.key)
          .sort(),
      ).toEqual([otherGhKey, keyA, keyB].sort());

      // Paths containing `@` (such as `docs/guide@v2.md`) are preserved without ref-delimiter truncation.
      const atPath = 'docs/guide@v2.md';
      const atKey = `repo:local/local:ws:${canonicalWorkspaceId(wsB)}:${atPath}`;
      cache.set(
        atKey,
        {
          version: 1,
          key: atKey,
          source_id: atPath,
          title: 'Guide v2',
          kind: 'repo',
          content_sha256: sha256Hex('at content'),
          fetched_at: new Date(t0).toISOString(),
          ttl_seconds: 3600,
          byte_length: 10,
          headings: [],
        },
        'at content',
      );
      const atCfg: ReviewConfig = {
        ...DEFAULT_CONFIG,
        references: { ...DEFAULT_CONFIG.references, enabled: true, sources: ['guide.md', atPath] },
      };
      expect(
        readCachedReferenceById(cache, atPath, t0 + 1000, {
          workspaceDir: wsB,
          config: atCfg,
        })?.content,
      ).toBe('at content');
      const atPrune = cache.prune({
        nowMs: t0 + 1000,
        stale: false,
        isActive: buildActiveCacheMatcher(atCfg, { workspaceDir: wsB, sharedCache: true }),
      });
      expect(atPrune.removed_ids).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
