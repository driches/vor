/**
 * Persistent content-addressed disk cache for reference documentation & standards.
 *
 * Uses SHA-256 cache keys with sidecar metadata (`.meta.json` + `.content`) so:
 *   - Remote HTTP/HTTPS docs avoid redundant fetches via TTL and conditional
 *     ETag / `If-Modified-Since` (`304 Not Modified`) revalidation.
 *   - Offline / flaky network runs can degrade to cached content (`stale_on_error`).
 *   - CI workflows can persist `~/.vor/cache` or `$VOR_CACHE_DIR` with `actions/cache`.
 *
 * Deliberately reads `$VOR_HOME` / `$VOR_CACHE_DIR` directly rather than
 * importing `src/local/store.ts` so `dist/index.js` stays isolated from `src/local/`.
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { isSafeRelativePath } from '../architecture/loader.js';
import { logger } from '../util/logger.js';

export interface ReferenceCacheMeta {
  version: 1;
  key: string;
  source_id: string;
  title: string;
  kind: 'repo' | 'url' | 'github';
  content_sha256: string;
  etag?: string;
  last_modified?: string;
  resolved_url?: string;
  source_fingerprint?: string;
  fetched_at: string;
  last_accessed_at?: string;
  ttl_seconds: number;
  byte_length: number;
  headings: string[];
}

export interface PruneCacheOptions {
  nowMs?: number;
  stale?: boolean;
  maxAgeSeconds?: number;
  activeKeys?: ReadonlySet<string>;
  isActive?: (meta: ReferenceCacheMeta) => boolean;
  dryRun?: boolean;
}

export interface PruneCacheResult {
  removed_entries: number;
  removed_blobs: number;
  freed_bytes: number;
  removed_ids: string[];
}

const cacheMetaSchema = z.object({
  version: z.literal(1),
  key: z.string().min(1),
  source_id: z.string().min(1),
  title: z.string().min(1),
  kind: z.enum(['repo', 'url', 'github']),
  content_sha256: z.string().min(1),
  etag: z.string().optional(),
  last_modified: z.string().optional(),
  resolved_url: z.string().optional(),
  source_fingerprint: z.string().optional(),
  fetched_at: z.string().min(1),
  last_accessed_at: z.string().optional(),
  ttl_seconds: z.number().int().nonnegative(),
  byte_length: z.number().int().nonnegative(),
  headings: z.array(z.string()),
});

export type CacheLookupResult =
  | { status: 'hit'; meta: ReferenceCacheMeta; content: string }
  | { status: 'stale'; meta: ReferenceCacheMeta; content: string }
  | { status: 'miss' };

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf-8').digest('hex');
}

function defaultCacheDir(): string {
  const cacheOverride = process.env.VOR_CACHE_DIR?.trim();
  if (cacheOverride) {
    return join(resolve(cacheOverride), 'references');
  }
  const vorHomeOverride = process.env.VOR_HOME?.trim();
  const vorHome = vorHomeOverride ? resolve(vorHomeOverride) : join(homedir(), '.vor');
  return join(vorHome, 'cache', 'references');
}

function resolveCanonicalCachePath(absPath: string): string | null {
  const resolved = resolve(absPath);
  const missingSegs: string[] = [];
  let cursor = resolved;
  while (true) {
    let exists = false;
    try {
      lstatSync(cursor);
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return null;
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return null;
      }
      missingSegs.push(basename(cursor));
      cursor = parent;
    }
    if (exists) {
      // `lstatSync` succeeded, so any `realpathSync` failure here (including
      // ENOENT on a dangling symlink) must fail closed rather than walking up.
      try {
        const real = realpathSync(cursor);
        return missingSegs.length === 0 ? real : join(real, ...missingSegs.reverse());
      } catch {
        return null;
      }
    }
  }
}

function isInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isAllowedCanonicalCacheDir(canonicalPath: string, workspaceDir?: string): boolean {
  const roots = [workspaceDir ?? process.cwd(), tmpdir()];
  const runnerTemp = process.env.RUNNER_TEMP?.trim();
  if (runnerTemp) roots.push(runnerTemp);
  const vorCache = process.env.VOR_CACHE_DIR?.trim();
  if (vorCache) roots.push(vorCache);
  const vorHome = process.env.VOR_HOME?.trim();
  roots.push(vorHome ? vorHome : join(homedir(), '.vor'));

  return roots.some((root) => {
    const canonicalRoot = resolveCanonicalCachePath(root);
    return canonicalRoot !== null && isInsideRoot(canonicalPath, canonicalRoot);
  });
}

function isSafeExistingCacheDir(cacheDir: string): boolean {
  try {
    const st = lstatSync(cacheDir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false; // missing or inaccessible cache directory
  }
}

function ensureSafeWritableCacheDir(cacheDir: string): void {
  try {
    const st = lstatSync(cacheDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Cache directory '${cacheDir}' must be a real non-symlink directory.`);
    }
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  mkdirSync(cacheDir, { recursive: true });
  // Defense-in-depth post-create check; `O_NOFOLLOW` on subsequent `openSync` calls
  // is the kernel-level guard against concurrent symlink replacement races.
  const created = lstatSync(cacheDir);
  if (created.isSymbolicLink() || !created.isDirectory()) {
    throw new Error(`Cache directory '${cacheDir}' must be a real non-symlink directory.`);
  }
}

function assertRegularOrMissingFile(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(
        `Refusing to write cache entry through symlinked or non-regular path '${filePath}'.`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}

function writeFileAtomicNoFollow(filePath: string, data: string): void {
  assertRegularOrMissingFile(filePath);
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  // Open temp file exclusively so symlink swaps or concurrent writers cannot collide.
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag,
    0o600,
  );
  try {
    try {
      writeFileSync(fd, data, 'utf-8');
    } finally {
      closeSync(fd);
    }
    // On POSIX, rename(2) atomically replaces the destination path itself
    // (not its target if swapped to a symlink), so the initial
    // `assertRegularOrMissingFile` above is the guard before temp creation.
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup after failed atomic write.
    }
    throw err;
  }
}

function safeRegularFileSize(filePath: string): number {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile() ? st.size : 0;
  } catch {
    return 0; // missing or inaccessible file contributes 0 bytes
  }
}

function isValidSha256Hex(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

function readFileNoFollow(filePath: string): string {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(
      `Refusing to read cache entry from symlinked or non-regular path '${filePath}'.`,
    );
  }
  // O_NOFOLLOW is undefined on Windows; the lstatSync check above is the primary guard there.
  const noFollowFlag = constants.O_NOFOLLOW ?? 0;
  const fd = openSync(filePath, constants.O_RDONLY | noFollowFlag);
  try {
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolve the cache directory for reference docs.
 * Relative configured dirs are canonically confined inside `workspaceDir`;
 * absolute paths are confined to trusted workspace, temp (`os.tmpdir()` / `$RUNNER_TEMP`),
 * or VOR cache/home directories.
 */
export function resolveReferenceCacheDir(configuredDir?: string, workspaceDir?: string): string {
  if (configuredDir && configuredDir.trim().length > 0) {
    const trimmed = configuredDir.trim();
    if (isAbsolute(trimmed)) {
      const canonical = resolveCanonicalCachePath(trimmed);
      if (canonical && isAllowedCanonicalCacheDir(canonical, workspaceDir)) {
        return canonical;
      }
      void logger.warn(
        `Configured references.cache.dir '${configuredDir}' is outside allowed workspace/temp/cache roots; falling back to default cache dir.`,
      );
      return defaultCacheDir();
    }
    const base = workspaceDir ?? process.cwd();
    if (isSafeRelativePath(base, trimmed)) {
      const canonicalBase = resolveCanonicalCachePath(base);
      const canonicalTarget = resolveCanonicalCachePath(resolve(base, trimmed));
      if (canonicalBase && canonicalTarget && isInsideRoot(canonicalTarget, canonicalBase)) {
        return canonicalTarget;
      }
      void logger.warn(
        `Configured references.cache.dir '${configuredDir}' resolves outside workspace root via symlink; falling back to default cache dir.`,
      );
      return defaultCacheDir();
    }
    void logger.warn(
      `Configured references.cache.dir '${configuredDir}' escapes workspace root; falling back to default cache dir.`,
    );
  }
  return defaultCacheDir();
}

function readAtimeMs(atimePath: string): number {
  try {
    const n = Number(readFileNoFollow(atimePath).trim());
    return Number.isFinite(n) ? n : Number.NaN;
  } catch {
    return Number.NaN; // missing or symlinked atime file falls back to meta timestamp
  }
}

export class DiskReferenceCache {
  constructor(
    public readonly cacheDir: string,
    public readonly maxBytes?: number,
  ) {}

  private entryPaths(key: string): {
    hash: string;
    metaPath: string;
    contentPath: string;
    atimePath: string;
  } {
    const hash = sha256Hex(key);
    return {
      hash,
      metaPath: join(this.cacheDir, `${hash}.meta.json`),
      contentPath: join(this.cacheDir, `${hash}.content`),
      atimePath: join(this.cacheDir, `${hash}.atime`),
    };
  }

  private get blobsDir(): string {
    return join(this.cacheDir, 'blobs');
  }

  private get auxDir(): string {
    return join(this.cacheDir, 'aux');
  }

  private blobPathForSha(sha: string): string {
    if (!isValidSha256Hex(sha)) {
      throw new Error(`Invalid content SHA-256 hash '${sha}'`);
    }
    return join(this.blobsDir, `${sha}.txt`);
  }

  get(key: string, nowMs: number = Date.now(), ttlSecondsOverride?: number): CacheLookupResult {
    if (!isSafeExistingCacheDir(this.cacheDir)) {
      return { status: 'miss' };
    }
    const { metaPath, contentPath, atimePath } = this.entryPaths(key);

    let metaRaw: string;
    try {
      metaRaw = readFileNoFollow(metaPath);
    } catch (err) {
      const errno = err as NodeJS.ErrnoException;
      if (errno.code !== 'ENOENT') {
        const detail = errno.code ?? (err instanceof Error ? err.message : 'unknown error');
        void logger.warn(
          `Failed to read reference cache metadata for '${key}' (${detail}); treating as miss.`,
        );
      }
      return { status: 'miss' };
    }

    let parsedMeta: unknown;
    try {
      parsedMeta = JSON.parse(metaRaw);
    } catch {
      void logger.warn(`Corrupt reference cache metadata for '${key}'; treating as miss.`);
      return { status: 'miss' };
    }

    const valid = cacheMetaSchema.safeParse(parsedMeta);
    if (!valid.success) {
      void logger.warn(`Invalid reference cache metadata schema for '${key}'; treating as miss.`);
      return { status: 'miss' };
    }

    const meta = valid.data as ReferenceCacheMeta;
    let content: string | null = null;
    if (isValidSha256Hex(meta.content_sha256) && isSafeExistingCacheDir(this.blobsDir)) {
      try {
        content = readFileNoFollow(this.blobPathForSha(meta.content_sha256));
      } catch (err) {
        const errno = err as NodeJS.ErrnoException;
        if (errno.code !== 'ENOENT') {
          const detail = errno.code ?? (err instanceof Error ? err.message : 'unknown error');
          void logger.warn(
            `Failed to read reference cache blob for '${key}' (${detail}); treating as miss.`,
          );
          return { status: 'miss' };
        }
      }
    }

    // Backward-compatible read fallback for legacy `<hash>.content` entries.
    if (content === null) {
      try {
        content = readFileNoFollow(contentPath);
      } catch (err) {
        const errno = err as NodeJS.ErrnoException;
        if (errno.code !== 'ENOENT') {
          const detail = errno.code ?? (err instanceof Error ? err.message : 'unknown error');
          void logger.warn(
            `Failed to read reference cache entry for '${key}' (${detail}); treating as miss.`,
          );
        }
        return { status: 'miss' };
      }
    }

    if (sha256Hex(content) !== meta.content_sha256) {
      void logger.warn(`Reference cache checksum mismatch for '${key}'; treating as miss.`);
      return { status: 'miss' };
    }

    // Promote LRU access timestamp in a separate `.atime` file so reads never
    // overwrite a concurrent `set()` refresh's `.meta.json` sidecar.
    let effectiveMeta = meta;
    const metaAccMs = meta.last_accessed_at ? Date.parse(meta.last_accessed_at) : Number.NaN;
    const fileAtimeMs = readAtimeMs(atimePath);
    const lastAccMs = Math.max(
      Number.isFinite(metaAccMs) ? metaAccMs : Number.NEGATIVE_INFINITY,
      Number.isFinite(fileAtimeMs) ? fileAtimeMs : Number.NEGATIVE_INFINITY,
    );
    if (!Number.isFinite(lastAccMs) || nowMs > lastAccMs) {
      try {
        writeFileAtomicNoFollow(atimePath, String(nowMs));
        effectiveMeta = { ...meta, last_accessed_at: new Date(nowMs).toISOString() };
      } catch {
        // Non-fatal on read-only mounted caches.
      }
    } else if (
      Number.isFinite(fileAtimeMs) &&
      (!Number.isFinite(metaAccMs) || fileAtimeMs > metaAccMs)
    ) {
      effectiveMeta = { ...meta, last_accessed_at: new Date(fileAtimeMs).toISOString() };
    }

    const fetchedMs = Date.parse(effectiveMeta.fetched_at);
    const ageMs = nowMs - fetchedMs;
    const effectiveTtlSeconds = ttlSecondsOverride ?? effectiveMeta.ttl_seconds;
    const fresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs < effectiveTtlSeconds * 1000;
    return fresh
      ? { status: 'hit', meta: effectiveMeta, content }
      : { status: 'stale', meta: effectiveMeta, content };
  }

  set(key: string, meta: ReferenceCacheMeta, content: string): boolean {
    try {
      ensureSafeWritableCacheDir(this.cacheDir);
      ensureSafeWritableCacheDir(this.blobsDir);
      const { metaPath, contentPath, atimePath } = this.entryPaths(key);
      assertRegularOrMissingFile(metaPath);
      assertRegularOrMissingFile(contentPath);
      assertRegularOrMissingFile(atimePath);

      const contentSha = isValidSha256Hex(meta.content_sha256)
        ? meta.content_sha256
        : sha256Hex(content);
      const fullMeta: ReferenceCacheMeta = {
        ...meta,
        content_sha256: contentSha,
        last_accessed_at: meta.last_accessed_at ?? meta.fetched_at,
      };
      const metaPayload = JSON.stringify(fullMeta, null, 2) + '\n';
      // Guard before writing even for deduplicated blobs: if meta + blob exceed
      // maxBytes on their own, keeping the entry protected would exceed maxBytes.
      const entryTotalBytes =
        Buffer.byteLength(metaPayload, 'utf-8') + Buffer.byteLength(content, 'utf-8');
      if (this.maxBytes !== undefined && this.maxBytes > 0 && entryTotalBytes > this.maxBytes) {
        return false;
      }

      const bPath = this.blobPathForSha(contentSha);
      assertRegularOrMissingFile(bPath);

      let needBlobWrite = true;
      try {
        const existing = readFileNoFollow(bPath);
        if (sha256Hex(existing) === contentSha) {
          needBlobWrite = false;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }

      if (needBlobWrite) {
        writeFileAtomicNoFollow(bPath, content);
      }

      let supersededSha: string | undefined;
      try {
        const prev = cacheMetaSchema.safeParse(JSON.parse(readFileNoFollow(metaPath)));
        if (prev.success && prev.data.content_sha256 !== contentSha) {
          supersededSha = prev.data.content_sha256;
        }
      } catch {
        // Missing or unreadable previous sidecar means no superseded blob to reclaim.
      }

      writeFileAtomicNoFollow(metaPath, metaPayload);

      // Clean up any legacy `<hash>.content` copy and stale `.atime` file now that
      // the refreshed `.meta.json` is committed so budget enforcement stays exact.
      try {
        unlinkSync(contentPath);
      } catch {
        // Legacy .content file is typically absent for blob-backed entries.
      }
      try {
        unlinkSync(atimePath);
      } catch {
        // Sidecar .atime is absent on first write.
      }

      if (this.maxBytes !== undefined && this.maxBytes > 0) {
        this.evictToBudget(this.maxBytes, key, undefined, supersededSha);
      }
      return true;
    } catch (err) {
      void logger.warn(
        `Failed to persist reference cache entry '${key}' in '${this.cacheDir}': ${(err as Error).message}`,
      );
      return false;
    }
  }

  touch(
    key: string,
    updates: Partial<
      Pick<
        ReferenceCacheMeta,
        | 'fetched_at'
        | 'last_accessed_at'
        | 'etag'
        | 'last_modified'
        | 'resolved_url'
        | 'ttl_seconds'
      >
    >,
  ): ReferenceCacheMeta | null {
    if (!isSafeExistingCacheDir(this.cacheDir)) return null;
    const { metaPath } = this.entryPaths(key);
    try {
      const parsed = cacheMetaSchema.safeParse(JSON.parse(readFileNoFollow(metaPath)));
      if (!parsed.success) return null;
      const merged: ReferenceCacheMeta = {
        ...parsed.data,
        ...updates,
      };
      writeFileAtomicNoFollow(metaPath, JSON.stringify(merged, null, 2) + '\n');
      return merged;
    } catch {
      return null; // touch failure (including symlink rejection) is non-fatal; next run will refresh
    }
  }

  getAuxJsonWithMeta<T>(
    key: string,
    nowMs: number,
    ttlSeconds: number,
  ): { storedAtMs: number; value: T } | null {
    if (!isSafeExistingCacheDir(this.cacheDir) || !isSafeExistingCacheDir(this.auxDir)) {
      return null;
    }
    const filePath = join(this.auxDir, `${sha256Hex(key)}.json`);
    try {
      const parsed = JSON.parse(readFileNoFollow(filePath)) as {
        stored_at_ms?: unknown;
        value?: T;
      };
      if (typeof parsed.stored_at_ms !== 'number' || parsed.value === undefined) return null;
      const ageMs = nowMs - parsed.stored_at_ms;
      if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= ttlSeconds * 1000) {
        return null;
      }
      return { storedAtMs: parsed.stored_at_ms, value: parsed.value };
    } catch {
      return null; // missing or malformed aux entry behaves as cache miss
    }
  }

  getAuxJson<T>(key: string, nowMs: number, ttlSeconds: number): T | null {
    return this.getAuxJsonWithMeta<T>(key, nowMs, ttlSeconds)?.value ?? null;
  }

  setAuxJson<T>(key: string, value: T, nowMs: number, ttlSeconds?: number): void {
    try {
      const payload = JSON.stringify({
        stored_at_ms: nowMs,
        ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}),
        value,
      });
      if (
        this.maxBytes !== undefined &&
        this.maxBytes > 0 &&
        Buffer.byteLength(payload, 'utf-8') > this.maxBytes
      ) {
        return; // Single aux entry exceeds cache budget; skip writing rather than exceeding cap.
      }
      ensureSafeWritableCacheDir(this.cacheDir);
      ensureSafeWritableCacheDir(this.auxDir);
      const filePath = join(this.auxDir, `${sha256Hex(key)}.json`);
      writeFileAtomicNoFollow(filePath, payload);
      if (this.maxBytes !== undefined && this.maxBytes > 0) {
        this.evictToBudget(this.maxBytes, undefined, filePath);
      }
    } catch {
      // Auxiliary tree cache writes are best-effort.
    }
  }

  private evictToBudget(
    maxBytes: number,
    protectedKey?: string,
    protectedAuxPath?: string,
    supersededSha?: string,
  ): void {
    let files: string[];
    try {
      files = readdirSync(this.cacheDir);
    } catch {
      return; // unreadable cache directory
    }

    interface LoadedDocEntry {
      kind: 'doc';
      hash: string;
      metaPath: string;
      contentPath: string;
      atimePath: string;
      meta: ReferenceCacheMeta;
      metaSize: number;
      legacySize: number;
      atimeSize: number;
      accessMs: number;
    }

    interface LoadedAuxEntry {
      kind: 'aux';
      auxPath: string;
      size: number;
      accessMs: number;
    }

    const entries: LoadedDocEntry[] = [];
    const auxEntries: LoadedAuxEntry[] = [];
    const blobRefCounts = new Map<string, number>();
    const blobSizes = new Map<string, number>();
    let totalBytes = 0;

    for (const file of files) {
      if (!file.endsWith('.meta.json')) continue;
      const hash = file.slice(0, -'.meta.json'.length);
      const metaPath = join(this.cacheDir, file);
      const contentPath = join(this.cacheDir, `${hash}.content`);
      const atimePath = join(this.cacheDir, `${hash}.atime`);
      try {
        const parsed = cacheMetaSchema.safeParse(JSON.parse(readFileNoFollow(metaPath)));
        if (!parsed.success) continue;
        const meta = parsed.data as ReferenceCacheMeta;
        const metaSize = safeRegularFileSize(metaPath);
        const legacySize = safeRegularFileSize(contentPath);
        const atimeSize = safeRegularFileSize(atimePath);
        totalBytes += metaSize + legacySize + atimeSize;

        const sha = meta.content_sha256;
        blobRefCounts.set(sha, (blobRefCounts.get(sha) ?? 0) + 1);
        if (!blobSizes.has(sha) && isValidSha256Hex(sha) && isSafeExistingCacheDir(this.blobsDir)) {
          const bSize = safeRegularFileSize(this.blobPathForSha(sha));
          blobSizes.set(sha, bSize);
          totalBytes += bSize;
        }

        const metaAccMs = Date.parse(meta.last_accessed_at ?? meta.fetched_at);
        const fileAtimeMs = readAtimeMs(atimePath);
        const accessMs = Math.max(
          Number.isFinite(metaAccMs) ? metaAccMs : 0,
          Number.isFinite(fileAtimeMs) ? fileAtimeMs : 0,
        );
        entries.push({
          kind: 'doc',
          hash,
          metaPath,
          contentPath,
          atimePath,
          meta,
          metaSize,
          legacySize,
          atimeSize,
          accessMs,
        });
      } catch {
        // Ignore corrupt/symlinked entries during LRU scan.
      }
    }

    if (isSafeExistingCacheDir(this.blobsDir)) {
      const referencedShas = new Set(blobSizes.keys());
      // Reclaim a blob just superseded by the caller's refresh immediately before counting remaining blobs.
      if (supersededSha && !referencedShas.has(supersededSha) && isValidSha256Hex(supersededSha)) {
        try {
          unlinkSync(this.blobPathForSha(supersededSha));
        } catch {
          // Superseded blob may already be absent.
        }
      }
      // Sweep stale (>60s) unreferenced blobs and include any still-protected recent
      // unreferenced blobs in `totalBytes` so concurrent writes count toward the cap.
      const wallNowMs = Date.now();
      try {
        for (const file of readdirSync(this.blobsDir)) {
          if (!file.endsWith('.txt')) continue;
          const sha = file.slice(0, -'.txt'.length);
          if (referencedShas.has(sha)) continue;
          const fullPath = join(this.blobsDir, file);
          try {
            const st = lstatSync(fullPath);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            if (wallNowMs - st.mtimeMs >= 60_000) {
              try {
                unlinkSync(fullPath);
              } catch {
                // Best-effort stale orphan blob sweep.
              }
            } else {
              totalBytes += st.size;
            }
          } catch {
            // Blob unreadable or already removed.
          }
        }
      } catch {
        // Ignore unreadable blobs directory during LRU scan.
      }
    }

    if (isSafeExistingCacheDir(this.auxDir)) {
      try {
        for (const file of readdirSync(this.auxDir)) {
          if (!file.endsWith('.json')) continue;
          const auxPath = join(this.auxDir, file);
          const sz = safeRegularFileSize(auxPath);
          if (sz <= 0) continue;
          totalBytes += sz;
          let accessMs = 0;
          try {
            const parsed = JSON.parse(readFileNoFollow(auxPath)) as { stored_at_ms?: unknown };
            if (typeof parsed.stored_at_ms === 'number' && Number.isFinite(parsed.stored_at_ms)) {
              accessMs = parsed.stored_at_ms;
            }
          } catch {
            // Malformed aux file sorts first (accessMs = 0) so it is evicted first.
          }
          auxEntries.push({ kind: 'aux', auxPath, size: sz, accessMs });
        }
      } catch {
        // Ignore unreadable aux directory during LRU scan.
      }
    }

    if (totalBytes > maxBytes) {
      const evictable: Array<LoadedDocEntry | LoadedAuxEntry> = [
        ...entries.filter((e) => e.meta.key !== protectedKey),
        ...auxEntries.filter((a) => a.auxPath !== protectedAuxPath),
      ].sort((a, b) => a.accessMs - b.accessMs);

      for (const item of evictable) {
        if (totalBytes <= maxBytes) break;
        if (item.kind === 'aux') {
          try {
            unlinkSync(item.auxPath);
            totalBytes -= item.size;
          } catch {
            // Best-effort unlink of aux entry during LRU eviction.
          }
          continue;
        }
        let metaUnlinked = false;
        try {
          unlinkSync(item.metaPath);
          totalBytes -= item.metaSize;
          metaUnlinked = true;
        } catch {
          // Skip blob ref-count decrement and blob deletion when sidecar unlink fails.
        }
        if (!metaUnlinked) continue;
        if (item.legacySize > 0) {
          try {
            unlinkSync(item.contentPath);
            totalBytes -= item.legacySize;
          } catch {
            // Best-effort unlink of legacy .content file.
          }
        }
        if (item.atimeSize > 0) {
          try {
            unlinkSync(item.atimePath);
            totalBytes -= item.atimeSize;
          } catch {
            // Best-effort unlink of sidecar .atime file.
          }
        }
        const sha = item.meta.content_sha256;
        const nextRefs = (blobRefCounts.get(sha) ?? 1) - 1;
        blobRefCounts.set(sha, nextRefs);
        if (nextRefs <= 0 && isValidSha256Hex(sha) && isSafeExistingCacheDir(this.blobsDir)) {
          const bSize = blobSizes.get(sha) ?? 0;
          try {
            unlinkSync(this.blobPathForSha(sha));
            totalBytes -= bSize;
          } catch {
            // Blob may already be absent.
          }
        }
      }
    }
  }

  private sweepUnreferencedBlobs(
    referencedShas: ReadonlySet<string>,
    minAgeMs: number = 0,
  ): {
    removed: number;
    freedBytes: number;
  } {
    let removed = 0;
    let freedBytes = 0;
    if (!isSafeExistingCacheDir(this.blobsDir)) {
      return { removed, freedBytes };
    }
    let blobFiles: string[];
    try {
      blobFiles = readdirSync(this.blobsDir);
    } catch {
      return { removed, freedBytes };
    }
    const wallNowMs = Date.now();
    for (const file of blobFiles) {
      if (!file.endsWith('.txt')) continue;
      const sha = file.slice(0, -'.txt'.length);
      if (referencedShas.has(sha)) continue;
      const fullPath = join(this.blobsDir, file);
      if (minAgeMs > 0) {
        // Guard concurrent in-flight writers that have written a blob shortly before
        // publishing its `.meta.json` sidecar.
        try {
          const st = lstatSync(fullPath);
          if (wallNowMs - st.mtimeMs < minAgeMs) continue;
        } catch {
          continue; // unreadable or already removed
        }
      }
      const sz = safeRegularFileSize(fullPath);
      try {
        unlinkSync(fullPath);
        removed += 1;
        freedBytes += sz;
      } catch {
        // Best-effort orphan blob cleanup.
      }
    }
    return { removed, freedBytes };
  }

  list(): ReferenceCacheMeta[] {
    if (!isSafeExistingCacheDir(this.cacheDir)) return [];
    let files: string[];
    try {
      files = readdirSync(this.cacheDir);
    } catch {
      return []; // unreadable cache directory
    }
    const entries: ReferenceCacheMeta[] = [];
    for (const file of files) {
      if (!file.endsWith('.meta.json')) continue;
      try {
        const parsed = cacheMetaSchema.safeParse(
          JSON.parse(readFileNoFollow(join(this.cacheDir, file))),
        );
        if (parsed.success) entries.push(parsed.data as ReferenceCacheMeta);
      } catch {
        // Skip malformed or symlinked sidecars during listing.
      }
    }
    return entries.sort((a, b) => a.source_id.localeCompare(b.source_id));
  }

  totalSizeBytes(): number {
    if (!isSafeExistingCacheDir(this.cacheDir)) return 0;
    let total = 0;
    try {
      for (const file of readdirSync(this.cacheDir)) {
        total += safeRegularFileSize(join(this.cacheDir, file));
      }
    } catch {
      return 0;
    }
    for (const subDir of [this.blobsDir, this.auxDir]) {
      if (!isSafeExistingCacheDir(subDir)) continue;
      try {
        for (const file of readdirSync(subDir)) {
          total += safeRegularFileSize(join(subDir, file));
        }
      } catch {
        // Ignore unreadable subdirectory.
      }
    }
    return total;
  }

  prune(opts: PruneCacheOptions = {}): PruneCacheResult {
    if (!isSafeExistingCacheDir(this.cacheDir)) {
      return { removed_entries: 0, removed_blobs: 0, freed_bytes: 0, removed_ids: [] };
    }
    let files: string[];
    try {
      files = readdirSync(this.cacheDir);
    } catch {
      return { removed_entries: 0, removed_blobs: 0, freed_bytes: 0, removed_ids: [] };
    }

    const nowMs = opts.nowMs ?? Date.now();
    const pruneStale =
      opts.stale ??
      (opts.activeKeys === undefined &&
        opts.isActive === undefined &&
        opts.maxAgeSeconds === undefined);
    const survivingShas = new Set<string>();
    const prunedShas = new Set<string>();
    const metaHashes = new Set<string>();
    let removedEntries = 0;
    let removedBlobs = 0;
    let freedBytes = 0;
    const removedIds: string[] = [];

    for (const file of files) {
      if (file.endsWith('.tmp')) {
        const fullTmp = join(this.cacheDir, file);
        try {
          const st = lstatSync(fullTmp);
          if (!st.isSymbolicLink() && st.isFile() && nowMs - st.mtimeMs >= 60_000) {
            if (!opts.dryRun) unlinkSync(fullTmp);
            freedBytes += st.size;
          }
        } catch {
          // Best-effort stale temp sweep.
        }
        continue;
      }
      if (!file.endsWith('.meta.json')) continue;
      const hash = file.slice(0, -'.meta.json'.length);
      metaHashes.add(hash);
      const metaPath = join(this.cacheDir, file);
      const contentPath = join(this.cacheDir, `${hash}.content`);

      try {
        const parsed = cacheMetaSchema.safeParse(JSON.parse(readFileNoFollow(metaPath)));
        if (!parsed.success) continue;
        const meta = parsed.data as ReferenceCacheMeta;
        const fetchedMs = Date.parse(meta.fetched_at);
        const ageMs = nowMs - fetchedMs;
        const isFresh = Number.isFinite(ageMs) && ageMs >= 0 && ageMs < meta.ttl_seconds * 1000;
        const overMaxAge =
          opts.maxAgeSeconds !== undefined &&
          (!Number.isFinite(ageMs) || ageMs >= opts.maxAgeSeconds * 1000);
        const isOrphan =
          (opts.activeKeys !== undefined && !opts.activeKeys.has(meta.key)) ||
          (opts.isActive !== undefined && !opts.isActive(meta));
        const shouldRemove = (pruneStale && !isFresh) || overMaxAge || isOrphan;

        if (!shouldRemove) {
          survivingShas.add(meta.content_sha256);
          continue;
        }

        const metaSize = safeRegularFileSize(metaPath);
        const contentSize = safeRegularFileSize(contentPath);
        const atimePath = join(this.cacheDir, `${hash}.atime`);
        const atimeSize = safeRegularFileSize(atimePath);
        if (!opts.dryRun) {
          try {
            unlinkSync(metaPath);
          } catch {
            // Preserve blob reference & skip reporting removal if sidecar could not be unlinked.
            survivingShas.add(meta.content_sha256);
            continue;
          }
          freedBytes += metaSize;
          if (contentSize > 0) {
            try {
              unlinkSync(contentPath);
              freedBytes += contentSize;
            } catch {
              // Legacy .content may be absent or unremovable; only count actually unlinked bytes.
            }
          }
          if (atimeSize > 0) {
            try {
              unlinkSync(atimePath);
              freedBytes += atimeSize;
            } catch {
              // Optional .atime may be absent or unremovable.
            }
          }
        } else {
          freedBytes += metaSize + contentSize + atimeSize;
        }
        removedEntries += 1;
        removedIds.push(meta.source_id);
        prunedShas.add(meta.content_sha256);
      } catch {
        // Ignore symlinked or corrupt sidecars during prune.
      }
    }

    // Count/remove orphan legacy .content and .atime files without a matching .meta.json
    for (const file of files) {
      if (!file.endsWith('.content') && !file.endsWith('.atime')) continue;
      const isLegacyContent = file.endsWith('.content');
      const hash = isLegacyContent
        ? file.slice(0, -'.content'.length)
        : file.slice(0, -'.atime'.length);
      if (metaHashes.has(hash)) continue;
      const orphanPath = join(this.cacheDir, file);
      const sz = safeRegularFileSize(orphanPath);
      if (!opts.dryRun) {
        try {
          unlinkSync(orphanPath);
        } catch {
          continue; // Only count removed orphan bytes after unlink succeeds.
        }
      }
      freedBytes += sz;
      if (isLegacyContent) removedBlobs += 1;
    }

    if (isSafeExistingCacheDir(this.blobsDir)) {
      try {
        for (const file of readdirSync(this.blobsDir)) {
          if (file.endsWith('.tmp')) {
            const fullTmp = join(this.blobsDir, file);
            try {
              const st = lstatSync(fullTmp);
              if (!st.isSymbolicLink() && st.isFile() && nowMs - st.mtimeMs >= 60_000) {
                if (!opts.dryRun) unlinkSync(fullTmp);
                freedBytes += st.size;
              }
            } catch {
              // Best-effort stale blob temp sweep.
            }
            continue;
          }
          if (!file.endsWith('.txt')) continue;
          const sha = file.slice(0, -'.txt'.length);
          if (survivingShas.has(sha)) continue;
          const fullBlob = join(this.blobsDir, file);
          if (!prunedShas.has(sha)) {
            // Preserve recently created unreferenced blobs to avoid deleting concurrent
            // writers' blobs before their metadata sidecar is committed.
            try {
              const st = lstatSync(fullBlob);
              if (Date.now() - st.mtimeMs < 60_000) continue;
            } catch {
              continue; // unreadable or already removed
            }
          }
          const sz = safeRegularFileSize(fullBlob);
          if (!opts.dryRun) {
            try {
              unlinkSync(fullBlob);
            } catch {
              continue; // Only count removed blobs after unlink succeeds.
            }
          }
          freedBytes += sz;
          removedBlobs += 1;
        }
      } catch {
        // Ignore unreadable blobs dir.
      }
    }

    if (isSafeExistingCacheDir(this.auxDir)) {
      try {
        for (const file of readdirSync(this.auxDir)) {
          if (file.endsWith('.tmp')) {
            const fullTmp = join(this.auxDir, file);
            try {
              const st = lstatSync(fullTmp);
              if (!st.isSymbolicLink() && st.isFile() && nowMs - st.mtimeMs >= 60_000) {
                if (!opts.dryRun) unlinkSync(fullTmp);
                freedBytes += st.size;
              }
            } catch {
              // Best-effort stale aux temp sweep.
            }
            continue;
          }
          if (!file.endsWith('.json')) continue;
          const auxPath = join(this.auxDir, file);
          let shouldRemoveAux = false;
          try {
            const parsed = JSON.parse(readFileNoFollow(auxPath)) as {
              stored_at_ms?: unknown;
              ttl_seconds?: unknown;
            };
            if (typeof parsed.stored_at_ms !== 'number' || !Number.isFinite(parsed.stored_at_ms)) {
              shouldRemoveAux = true;
            } else {
              const ageMs = nowMs - parsed.stored_at_ms;
              const effectiveTtlSec =
                typeof parsed.ttl_seconds === 'number' && Number.isFinite(parsed.ttl_seconds)
                  ? parsed.ttl_seconds
                  : 86_400;
              const expired =
                pruneStale &&
                (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= effectiveTtlSec * 1000);
              const overMaxAge =
                opts.maxAgeSeconds !== undefined &&
                (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= opts.maxAgeSeconds * 1000);
              shouldRemoveAux = expired || overMaxAge;
            }
          } catch {
            shouldRemoveAux = pruneStale || opts.maxAgeSeconds !== undefined;
          }
          if (shouldRemoveAux) {
            const sz = safeRegularFileSize(auxPath);
            if (!opts.dryRun) {
              try {
                unlinkSync(auxPath);
              } catch {
                continue; // Only count freed bytes after unlink succeeds.
              }
            }
            freedBytes += sz;
          }
        }
      } catch {
        // Ignore unreadable aux directory.
      }
    }

    return {
      removed_entries: removedEntries,
      removed_blobs: removedBlobs,
      freed_bytes: freedBytes,
      removed_ids: removedIds,
    };
  }

  clear(idOrKey?: string): number {
    if (!isSafeExistingCacheDir(this.cacheDir)) return 0;
    let files: string[];
    try {
      files = readdirSync(this.cacheDir);
    } catch {
      return 0; // unreadable cache directory
    }
    let removed = 0;
    const survivingShas = new Set<string>();
    for (const file of files) {
      if (!file.endsWith('.meta.json')) continue;
      const hash = file.slice(0, -'.meta.json'.length);
      const metaPath = join(this.cacheDir, file);
      const contentPath = join(this.cacheDir, `${hash}.content`);

      let shouldDelete = false;
      let parsedSha: string | undefined;
      try {
        const parsed = cacheMetaSchema.safeParse(JSON.parse(readFileNoFollow(metaPath)));
        if (parsed.success) {
          parsedSha = parsed.data.content_sha256;
          if (
            idOrKey === undefined ||
            hash === idOrKey ||
            parsed.data.source_id === idOrKey ||
            parsed.data.key === idOrKey
          ) {
            shouldDelete = true;
          }
        } else if (idOrKey === undefined || hash === idOrKey) {
          shouldDelete = true;
        }
      } catch {
        if (idOrKey === undefined || hash === idOrKey) {
          shouldDelete = true;
        }
      }

      if (!shouldDelete) {
        if (parsedSha) survivingShas.add(parsedSha);
        continue;
      }
      try {
        unlinkSync(metaPath);
        try {
          unlinkSync(contentPath);
        } catch {
          // Sibling .content may be absent for blob-backed or orphaned sidecars.
        }
        try {
          unlinkSync(join(this.cacheDir, `${hash}.atime`));
        } catch {
          // Sibling .atime is optional.
        }
        removed += 1;
      } catch {
        // Best-effort cleanup.
      }
    }
    if (idOrKey === undefined) {
      const fileSet = new Set(files);
      for (const file of files) {
        if (!file.endsWith('.content') && !file.endsWith('.atime')) continue;
        const hash = file.endsWith('.content')
          ? file.slice(0, -'.content'.length)
          : file.slice(0, -'.atime'.length);
        if (fileSet.has(`${hash}.meta.json`)) continue;
        try {
          unlinkSync(join(this.cacheDir, file));
        } catch {
          // Best-effort orphan cleanup.
        }
      }
    }
    if (idOrKey === undefined && isSafeExistingCacheDir(this.auxDir)) {
      try {
        for (const file of readdirSync(this.auxDir)) {
          if (!file.endsWith('.json')) continue;
          try {
            unlinkSync(join(this.auxDir, file));
          } catch {
            // Best-effort aux cleanup.
          }
        }
      } catch {
        // Ignore unreadable aux directory.
      }
    }
    this.sweepUnreferencedBlobs(idOrKey === undefined ? new Set() : survivingShas);
    return removed;
  }
}
