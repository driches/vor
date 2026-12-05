import { describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logger } from '../util/logger.js';
import {
  DiskReferenceCache,
  resolveReferenceCacheDir,
  sha256Hex,
  type ReferenceCacheMeta,
} from './cache.js';

function makeMeta(
  over: Partial<ReferenceCacheMeta> = {},
  content = 'hello world',
): ReferenceCacheMeta {
  return {
    version: 1,
    key: 'url:https://example.com/std.md',
    source_id: 'std.md',
    title: 'Standards',
    kind: 'url',
    content_sha256: sha256Hex(content),
    fetched_at: new Date('2026-11-20T12:00:00.000Z').toISOString(),
    ttl_seconds: 3600,
    byte_length: Buffer.byteLength(content, 'utf-8'),
    headings: ['Standards'],
    ...over,
  };
}

describe('DiskReferenceCache', () => {
  it('stores, hits within TTL, marks stale past TTL, touches, lists, and clears', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-cache-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const key = 'url:https://example.com/std.md';
      const content = '# Standards\nUse hexagonal.';
      const fetchedMs = Date.parse('2026-11-20T12:00:00.000Z');
      cache.set(key, makeMeta({ fetched_at: new Date(fetchedMs).toISOString() }, content), content);

      const hit = cache.get(key, fetchedMs + 1_000);
      expect(hit.status).toBe('hit');
      if (hit.status === 'hit') expect(hit.content).toBe(content);

      const stale = cache.get(key, fetchedMs + 4_000_000);
      expect(stale.status).toBe('stale');

      cache.touch(key, {
        fetched_at: new Date(fetchedMs + 4_000_000).toISOString(),
        etag: '"v2"',
      });
      const reHit = cache.get(key, fetchedMs + 4_001_000);
      expect(reHit.status).toBe('hit');
      if (reHit.status === 'hit') expect(reHit.meta.etag).toBe('"v2"');

      expect(cache.list()).toHaveLength(1);
      expect(cache.clear('std.md')).toBe(1);
      expect(cache.list()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('degrades checksum-corrupted cache entries to miss', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-corrupt-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const key = 'url:https://example.com/std.md';
      const fetchedMs = Date.parse('2026-11-20T12:00:00.000Z');
      cache.set(
        key,
        makeMeta({ fetched_at: new Date(fetchedMs).toISOString() }, 'original'),
        'original',
      );
      writeFileSync(join(dir, 'blobs', `${sha256Hex('original')}.txt`), 'tampered', 'utf-8');
      expect(cache.get(key, fetchedMs + 1000).status).toBe('miss');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects escaping relative cache dir overrides', () => {
    const resolved = resolveReferenceCacheDir('../outside-cache', '/tmp/ws');
    expect(resolved).not.toContain('outside-cache');
  });

  it('returns false without throwing when the cache directory is not writable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-cache-file-'));
    try {
      const blockingFile = join(dir, 'not-a-directory');
      writeFileSync(blockingFile, 'occupied', 'utf-8');
      const cache = new DiskReferenceCache(blockingFile);
      expect(cache.set('url:https://example.com/std.md', makeMeta(), 'hello world')).toBe(false);
      expect(cache.list()).toEqual([]);
      expect(cache.clear()).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evaluates freshness against a lowered ttlSecondsOverride', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-ttl-override-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const key = 'url:https://example.com/std.md';
      const fetchedMs = Date.parse('2026-01-01T00:00:00Z');
      cache.set(
        key,
        makeMeta(
          { fetched_at: new Date(fetchedMs).toISOString(), ttl_seconds: 86_400 },
          'cached text',
        ),
        'cached text',
      );

      expect(cache.get(key, fetchedMs + 10_000).status).toBe('hit');
      expect(cache.get(key, fetchedMs + 10_000, 5).status).toBe('stale');
      expect(cache.get(key, fetchedMs, 0).status).toBe('stale');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('confines absolute configured cache dirs to safe workspace, temp, or VOR roots', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ref-abs-ws-'));
    const tempCache = join(tmpdir(), 'vor-ref-abs-sub');
    const wsCache = join(ws, '.vor-custom-cache');
    try {
      expect(resolveReferenceCacheDir(wsCache, ws)).toContain('.vor-custom-cache');
      expect(resolveReferenceCacheDir(tempCache, ws)).toContain('vor-ref-abs-sub');

      const rejected = resolveReferenceCacheDir('/etc/vor-cache-test', ws);
      expect(rejected).not.toContain('vor-cache-test');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('rejects relative cache dirs that escape workspace via symlink or dangling symlink', () => {
    const ws = mkdtempSync(join(tmpdir(), 'vor-ref-rel-sym-ws-'));
    const outside = mkdtempSync(join(tmpdir(), 'vor-ref-rel-sym-out-'));
    try {
      mkdirSync(join(ws, '.vor'), { recursive: true });
      symlinkSync(outside, join(ws, '.vor/escaped-cache'));
      symlinkSync(join(outside, 'missing-target'), join(ws, '.vor/dangling-cache'));
      symlinkSync(ws, join(ws, '.vor/inside-link'));

      const escapedResolved = resolveReferenceCacheDir('.vor/escaped-cache', ws);
      expect(escapedResolved).not.toBe(realpathSync(outside));
      expect(escapedResolved).not.toContain('escaped-cache');

      const danglingResolved = resolveReferenceCacheDir('.vor/dangling-cache', ws);
      expect(danglingResolved).not.toContain('dangling-cache');

      const insideResolved = resolveReferenceCacheDir('.vor/inside-link/cache', ws);
      expect(insideResolved).toBe(join(realpathSync(ws), 'cache'));
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects symlinked cache dirs and symlinked entry files on write, read, and touch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-entry-sym-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'vor-ref-outside-'));
    try {
      const sentinelContent = join(outsideDir, 'sentinel-content.txt');
      const sentinelMeta = join(outsideDir, 'sentinel-meta.json');
      writeFileSync(sentinelContent, 'ORIGINAL-SENTINEL', 'utf-8');
      writeFileSync(sentinelMeta, 'ORIGINAL-META-SENTINEL', 'utf-8');

      // 1. Direct symlinked cacheDir
      const symlinkCacheDir = join(outsideDir, 'linked-cache-dir');
      symlinkSync(dir, symlinkCacheDir);
      const linkedCache = new DiskReferenceCache(symlinkCacheDir);
      expect(linkedCache.set('url:https://example.com/a.md', makeMeta(), 'hello')).toBe(false);

      // 2. Symlinked .content and .meta.json entry destinations
      const cache = new DiskReferenceCache(dir);
      const key = 'url:https://example.com/std.md';
      const hash = sha256Hex(key);
      symlinkSync(sentinelContent, join(dir, `${hash}.content`));

      expect(cache.set(key, makeMeta({}, 'OVERWRITE'), 'OVERWRITE')).toBe(false);
      expect(readFileSync(sentinelContent, 'utf-8')).toBe('ORIGINAL-SENTINEL');
      expect(cache.get(key).status).toBe('miss');

      // Also guard .meta.json symlink alone (without a .content symlink) on set() and touch()
      const key2 = 'url:https://example.com/meta-only.md';
      const hash2 = sha256Hex(key2);
      symlinkSync(sentinelMeta, join(dir, `${hash2}.meta.json`));
      expect(cache.set(key2, makeMeta({ key: key2 }, 'payload'), 'payload')).toBe(false);
      expect(readFileSync(sentinelMeta, 'utf-8')).toBe('ORIGINAL-META-SENTINEL');
      expect(cache.touch(key2, { etag: '"x"' })).toBeNull();
      expect(readFileSync(sentinelMeta, 'utf-8')).toBe('ORIGINAL-META-SENTINEL');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('logs a warning on ELOOP/symlink cache read failure while keeping ENOENT misses silent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-eloop-warn-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'vor-ref-eloop-out-'));
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => Promise.resolve());
    try {
      const cache = new DiskReferenceCache(dir);

      expect(cache.get('url:https://example.com/missing.md').status).toBe('miss');
      expect(warnSpy).not.toHaveBeenCalled();

      const symlinkKey = 'url:https://example.com/linked.md';
      const hash = sha256Hex(symlinkKey);
      const target = join(outsideDir, 'meta.json');
      writeFileSync(target, '{}', 'utf-8');
      symlinkSync(target, join(dir, `${hash}.meta.json`));

      expect(cache.get(symlinkKey).status).toBe('miss');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toMatch(/ELOOP|symlinked/);
    } finally {
      warnSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('supports legacy <hash>.content read fallback and rejects tampered legacy content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-legacy-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const key = 'url:https://example.com/legacy.md';
      const hash = sha256Hex(key);
      const content = '# Legacy doc\nBody';
      const fetchedMs = Date.parse('2026-11-20T12:00:00.000Z');
      writeFileSync(
        join(dir, `${hash}.meta.json`),
        JSON.stringify(makeMeta({ key, fetched_at: new Date(fetchedMs).toISOString() }, content)),
        'utf-8',
      );
      writeFileSync(join(dir, `${hash}.content`), content, 'utf-8');

      const hit = cache.get(key, fetchedMs + 1000);
      expect(hit.status).toBe('hit');
      if (hit.status === 'hit') expect(hit.content).toBe(content);

      writeFileSync(join(dir, `${hash}.content`), 'tampered legacy', 'utf-8');
      expect(cache.get(key, fetchedMs + 2000).status).toBe('miss');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes atomically with zero stray temp files and deduplicates shared content blobs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-dedup-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const shared = '# Identical Guide\nRule 1';
      const k1 = 'repo:a/b:docs/g.md:blob:1';
      const k2 = 'repo:a/b:docs/g.md:blob:2';
      expect(cache.set(k1, makeMeta({ key: k1, source_id: 'g1' }, shared), shared)).toBe(true);
      expect(cache.set(k2, makeMeta({ key: k2, source_id: 'g2' }, shared), shared)).toBe(true);

      const topFiles = readdirSync(dir);
      expect(topFiles.some((f) => f.endsWith('.tmp'))).toBe(false);
      expect(topFiles.filter((f) => f.endsWith('.content'))).toEqual([]);
      const blobFiles = readdirSync(join(dir, 'blobs'));
      expect(blobFiles).toEqual([`${sha256Hex(shared)}.txt`]);

      // Clearing one key preserves the shared blob until the last reference is removed.
      expect(cache.clear('g1')).toBe(1);
      expect(existsSync(join(dir, 'blobs', `${sha256Hex(shared)}.txt`))).toBe(true);
      expect(cache.clear()).toBe(1);
      expect(readdirSync(join(dir, 'blobs'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evicts least-recently-accessed entries when exceeding maxBytes and cleans orphan blobs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-lru-'));
    try {
      const docA = 'A'.repeat(400);
      const docB = 'B'.repeat(400);
      const docC = 'C'.repeat(400);
      // Budget (~1700B) holds 2 entries (~1500B total with .meta.json) and evicts on the 3rd.
      const cache = new DiskReferenceCache(dir, 1700);
      const t0 = Date.parse('2026-11-20T12:00:00.000Z');

      cache.set(
        'k:a',
        makeMeta({ key: 'k:a', source_id: 'a', fetched_at: new Date(t0).toISOString() }, docA),
        docA,
      );
      cache.set(
        'k:b',
        makeMeta(
          { key: 'k:b', source_id: 'b', fetched_at: new Date(t0 + 10_000).toISOString() },
          docB,
        ),
        docB,
      );

      // Promote k:a via get() so k:b becomes least recently accessed.
      expect(cache.get('k:a', t0 + 20_000).status).toBe('hit');

      cache.set(
        'k:c',
        makeMeta(
          { key: 'k:c', source_id: 'c', fetched_at: new Date(t0 + 30_000).toISOString() },
          docC,
        ),
        docC,
      );

      const remainingIds = cache.list().map((m) => m.source_id);
      expect(remainingIds).toEqual(['a', 'c']);
      expect(existsSync(join(dir, 'blobs', `${sha256Hex(docB)}.txt`))).toBe(false);
      expect(existsSync(join(dir, 'blobs', `${sha256Hex(docA)}.txt`))).toBe(true);
      expect(existsSync(join(dir, 'blobs', `${sha256Hex(docC)}.txt`))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes stale entries, orphan entries via isActive, stale temp files, and supports dryRun', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-prune-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const t0 = Date.parse('2026-11-20T12:00:00.000Z');
      cache.set(
        'url:https://a.example/fresh',
        makeMeta(
          {
            key: 'url:https://a.example/fresh',
            source_id: 'fresh',
            fetched_at: new Date(t0).toISOString(),
            ttl_seconds: 3600,
          },
          'fresh',
        ),
        'fresh',
      );
      cache.set(
        'url:https://a.example/stale',
        makeMeta(
          {
            key: 'url:https://a.example/stale',
            source_id: 'stale',
            fetched_at: new Date(t0 - 10_000_000).toISOString(),
            ttl_seconds: 60,
          },
          'stale',
        ),
        'stale',
      );
      cache.set(
        'url:https://a.example/orphan',
        makeMeta(
          {
            key: 'url:https://a.example/orphan',
            source_id: 'orphan',
            fetched_at: new Date(t0).toISOString(),
            ttl_seconds: 3600,
          },
          'orphan',
        ),
        'orphan',
      );
      cache.setAuxJson('tree:x/y@main', [['a.md', '123']], t0);

      // Plant a stale orphaned .tmp file inside blobs/
      const staleTmp = join(dir, 'blobs', 'leftover.tmp');
      writeFileSync(staleTmp, 'partial', 'utf-8');
      utimesSync(staleTmp, new Date(t0 - 120_000), new Date(t0 - 120_000));

      const dry = cache.prune({
        nowMs: t0 + 1000,
        stale: true,
        isActive: (m) => m.source_id !== 'orphan',
        dryRun: true,
      });
      expect(dry.removed_entries).toBe(2);
      expect(dry.removed_ids.sort()).toEqual(['orphan', 'stale']);
      expect(dry.freed_bytes).toBeGreaterThan(0);
      expect(cache.list()).toHaveLength(3);
      expect(existsSync(staleTmp)).toBe(true);

      const applied = cache.prune({
        nowMs: t0 + 1000,
        stale: true,
        isActive: (m) => m.source_id !== 'orphan',
      });
      expect(applied.removed_entries).toBe(2);
      expect(applied.removed_blobs).toBe(2);
      expect(cache.list().map((m) => m.source_id)).toEqual(['fresh']);
      expect(existsSync(staleTmp)).toBe(false);

      // clear() without arguments wipes entries, blobs, and aux/ files.
      expect(cache.totalSizeBytes()).toBeGreaterThan(0);
      expect(cache.clear()).toBe(1);
      expect(readdirSync(join(dir, 'blobs'))).toEqual([]);
      expect(readdirSync(join(dir, 'aux'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces maxBytes across aux/ files and prunes expired aux entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-aux-budget-'));
    try {
      const budget = 1024;
      const cache = new DiskReferenceCache(dir, budget);
      const t0 = Date.parse('2026-12-01T12:00:00.000Z');

      // Oversized single aux write (> maxBytes) is skipped rather than exceeding budget.
      const hugeTree = Array.from({ length: 120 }, (_, i) => [`docs/file-${i}.md`, `sha-${i}`]);
      cache.setAuxJson('tree:huge/repo@main', hugeTree, t0, 3600);
      expect(cache.totalSizeBytes()).toBeLessThanOrEqual(budget);

      // Moderate aux entry fits, then writing a larger doc triggers LRU eviction of the aux entry.
      const smallTree = Array.from({ length: 10 }, (_, i) => [`docs/f-${i}.md`, `s-${i}`]);
      cache.setAuxJson('tree:small/repo@main', smallTree, t0, 60);
      expect(cache.getAuxJson('tree:small/repo@main', t0 + 1000, 60)).toEqual(smallTree);

      const bigDoc = 'X'.repeat(550);
      expect(
        cache.set(
          'k:doc',
          makeMeta(
            { key: 'k:doc', source_id: 'doc', fetched_at: new Date(t0 + 2000).toISOString() },
            bigDoc,
          ),
          bigDoc,
        ),
      ).toBe(true);
      expect(cache.totalSizeBytes()).toBeLessThanOrEqual(budget);
      expect(cache.getAuxJson('tree:small/repo@main', t0 + 2000, 60)).toBeNull();

      // Expired aux entries are removed by prune({ stale: true }).
      cache.setAuxJson('tree:expiring@main', [['a.md', '1']], t0, 30);
      expect(readdirSync(join(dir, 'aux'))).toHaveLength(1);
      cache.prune({ nowMs: t0 + 40_000, stale: true });
      expect(readdirSync(join(dir, 'aux'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips persisting single document entries that exceed maxBytes without evicting existing entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-doc-oversize-'));
    try {
      const budget = 1024;
      const cache = new DiskReferenceCache(dir, budget);
      const t0 = Date.parse('2026-12-01T12:00:00.000Z');
      const small = 'small entry';
      expect(
        cache.set(
          'k:small',
          makeMeta(
            { key: 'k:small', source_id: 'small', fetched_at: new Date(t0).toISOString() },
            small,
          ),
          small,
        ),
      ).toBe(true);

      const oversized = 'Z'.repeat(5000);
      expect(
        cache.set(
          'k:oversized',
          makeMeta(
            {
              key: 'k:oversized',
              source_id: 'oversized',
              fetched_at: new Date(t0 + 1000).toISOString(),
            },
            oversized,
          ),
          oversized,
        ),
      ).toBe(false);

      expect(cache.totalSizeBytes()).toBeLessThanOrEqual(budget);
      expect(cache.list().map((m) => m.source_id)).toEqual(['small']);
      expect(cache.get('k:small', t0 + 2000).status).toBe('hit');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves recent in-flight blobs during eviction sweeps, deduplicates shared blobs under maxBytes, and cleans migrated legacy .content files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-concurrent-legacy-'));
    try {
      const budget = 1400;
      const budgeted = new DiskReferenceCache(dir, budget);
      const t0 = Date.parse('2026-12-01T12:00:00.000Z');
      // 500B shared blob + ~350B x 2 sidecars (~1200B <= 1400B) fits without double-counting the blob.
      const sharedBody = 'S'.repeat(500);
      expect(
        budgeted.set(
          'k:orig',
          makeMeta(
            { key: 'k:orig', source_id: 'orig', fetched_at: new Date(t0).toISOString() },
            sharedBody,
          ),
          sharedBody,
        ),
      ).toBe(true);
      expect(
        budgeted.set(
          'k:dup',
          makeMeta(
            { key: 'k:dup', source_id: 'dup', fetched_at: new Date(t0 + 1000).toISOString() },
            sharedBody,
          ),
          sharedBody,
        ),
      ).toBe(true);
      expect(budgeted.list().map((m) => m.source_id)).toEqual(['dup', 'orig']);
      expect(budgeted.totalSizeBytes()).toBeLessThanOrEqual(budget);

      // Recent unreferenced in-flight blob written <60s ago survives opportunistic sweep in set().
      const inFlightSha = sha256Hex('in-flight content');
      const inFlightBlobPath = join(dir, 'blobs', `${inFlightSha}.txt`);
      writeFileSync(inFlightBlobPath, 'in-flight content', 'utf-8');

      // Migrating a legacy `<hash>.content` entry via set() removes the legacy file.
      const legacyKey = 'url:https://example.com/migrated.md';
      const legacyHash = sha256Hex(legacyKey);
      const legacyPath = join(dir, `${legacyHash}.content`);
      writeFileSync(legacyPath, 'stale legacy payload', 'utf-8');
      expect(
        budgeted.set(
          legacyKey,
          makeMeta(
            {
              key: legacyKey,
              source_id: 'migrated',
              fetched_at: new Date(t0 + 2000).toISOString(),
            },
            'new blob body',
          ),
          'new blob body',
        ),
      ).toBe(true);
      expect(existsSync(legacyPath)).toBe(false);
      expect(existsSync(inFlightBlobPath)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores LRU access times in a separate .atime file so get() never overwrites .meta.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-atime-iso-'));
    try {
      const cache = new DiskReferenceCache(dir);
      const key = 'url:https://example.com/concurrent.md';
      const t0 = Date.parse('2026-12-01T12:00:00.000Z');
      cache.set(
        key,
        makeMeta(
          { key, source_id: 'concurrent', etag: '"v1"', fetched_at: new Date(t0).toISOString() },
          'body v1',
        ),
        'body v1',
      );
      const metaPath = join(dir, `${sha256Hex(key)}.meta.json`);
      const beforeMeta = readFileSync(metaPath, 'utf-8');

      const hit = cache.get(key, t0 + 10_000);
      expect(hit.status).toBe('hit');
      if (hit.status === 'hit') {
        expect(hit.meta.last_accessed_at).toBe(new Date(t0 + 10_000).toISOString());
      }
      // Sidecar .meta.json bytes are completely untouched by LRU reads.
      expect(readFileSync(metaPath, 'utf-8')).toBe(beforeMeta);
      expect(existsSync(join(dir, `${sha256Hex(key)}.atime`))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reclaims superseded blobs immediately when refreshing the same key within maxBytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vor-ref-supersede-'));
    try {
      const budget = 4096;
      const cache = new DiskReferenceCache(dir, budget);
      const t0 = Date.parse('2026-12-01T12:00:00.000Z');
      const key = 'repo:local/local:ws:abc:docs.md';

      for (const version of [1, 2, 3]) {
        const body = `${version}`.repeat(3000);
        expect(
          cache.set(
            key,
            makeMeta(
              {
                key,
                source_id: 'docs.md',
                fetched_at: new Date(t0 + version * 1000).toISOString(),
              },
              body,
            ),
            body,
          ),
        ).toBe(true);
      }

      expect(cache.totalSizeBytes()).toBeLessThanOrEqual(budget);
      expect(readdirSync(join(dir, 'blobs'))).toEqual([`${sha256Hex('3'.repeat(3000))}.txt`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
