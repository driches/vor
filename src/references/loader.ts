/**
 * Unified loader for reference documentation & engineering standards.
 *
 * Supports:
 *   - Repo files and globs (`docs/adr/**`)
 *   - Remote HTTP/HTTPS URLs (HTML converted to markdown-text, with ETag/304 + TTL)
 *   - Cross-repo GitHub files/globs (`github:owner/repo/path[@ref]`)
 *
 * Allocates docs into `inline` (system-prompt prefix) vs `on_demand`
 * (`read_reference_doc` tool) within `max_inline_bytes`, and computes a
 * deterministic `corpus_digest` for LLM prompt-caching stability.
 */

import { execFileSync } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { Readable, Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Octokit } from '@octokit/rest';
import { matchesAnyGlob, matchesGlob, normalizePath } from '../architecture/glob.js';
import { isSafeRelativePath } from '../util/path-safety.js';
import type {
  LoadedReferenceCorpus,
  LoadedReferenceDoc,
  ReferenceCacheStatus,
  ReferenceLoaderPort,
} from '../ports/references.js';
import type {
  RemoteRepoContentPort,
  RepoFileReaderPort,
  RepoTreePort,
} from '../ports/source-control.js';
import type { ReferenceMode, ReferencesConfig } from '../config/types.js';
import {
  DiskReferenceCache,
  resolveReferenceCacheDir,
  sha256Hex,
  type ReferenceCacheMeta,
} from './cache.js';
import {
  extractDocumentHeadings,
  extractDocumentSections,
  isLikelyBinary,
  normalizeDocumentText,
  parseYamlFrontmatter,
  truncateUtf8Bytes,
  type DocumentSection,
} from './text.js';
import { renderInlineReferenceBlocks } from './prompt.js';

export type { LoadedReferenceCorpus, LoadedReferenceDoc, ReferenceCacheStatus };

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface HttpFetchResponse {
  status: number;
  statusText: string;
  ok: boolean;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  arrayBuffer?: () => Promise<ArrayBuffer>;
}

export interface LoadReferencesInput {
  config: ReferencesConfig;
  owner?: string;
  repo?: string;
  ref?: string;
  workspaceDir?: string;
  fileReader?: RepoFileReaderPort;
  octokit?: Octokit;
  /**
   * Optional client for fetching cross-repository `github:` reference sources.
   * When explicitly provided (including `null` to disable remote GitHub fetches
   * while keeping local `fileReader`/`octokit`), overrides `octokit` for `github:`
   * sources without affecting reviewed-repo glob enumeration.
   */
  githubOctokit?: Octokit | null;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  forceRefresh?: boolean;
  nowMs?: number;
  /** Changed PR file paths (relative to repo root) used to scope `applies_to` refs. */
  changedFiles?: readonly string[];
}

import { hasGlobMeta, normalizeSourceInput, type NormalizedSource } from './source.js';

export { normalizeSourceInput, type NormalizedSource };

export const DEFAULT_FETCH_CONCURRENCY = 6;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_RAW_REMOTE_BYTES = 5 * 1024 * 1024;
const WALK_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'vendor',
  'coverage',
  '__generated__',
]);
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  '100.100.100.200',
]);

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv6GroupSide(raw: string, allowTrailingIpv4: boolean): number[] | null {
  if (!raw) return [];
  const tokens = raw.split(':');
  const out: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok) return null;
    if (tok.includes('.')) {
      if (!allowTrailingIpv4 || i !== tokens.length - 1) return null;
      const octets = parseIpv4Octets(tok);
      if (!octets) return null;
      out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    } else {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
  }
  return out;
}

function parseIpv6Hextets(addr: string): number[] | null {
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const hextets = parseIpv6GroupSide(halves[0]!, true);
    return hextets && hextets.length === 8 ? hextets : null;
  }
  const left = parseIpv6GroupSide(halves[0]!, false);
  const right = parseIpv6GroupSide(halves[1]!, true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function stripIpv6Brackets(rawHostname: string): string {
  const lower = rawHostname.toLowerCase();
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
}

function isPrivateOrLoopbackHost(rawHostname: string): boolean {
  const trimmed = rawHostname.toLowerCase().replace(/\.$/, '');
  const unbracketed = stripIpv6Brackets(trimmed);
  // Strip IPv6 zone identifier (e.g. `fe80::1%eth0` / `fe80::1%25eth0`).
  const host = unbracketed.split('%')[0] ?? unbracketed;

  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (isBlockedIpv4(host)) return true;

  if (host.includes(':')) {
    const h = parseIpv6Hextets(host);
    if (!h) return true; // Fail closed on unparseable IPv6 literals.

    const allZeroFirst6 =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    const allZeroFirst7 = allZeroFirst6 && h[6] === 0;
    if (allZeroFirst7 && (h[7] === 0 || h[7] === 1)) {
      return true; // Unspecified (::) and loopback (::1)
    }

    const embeddedV4 = `${(h[6]! >> 8) & 0xff}.${h[6]! & 0xff}.${(h[7]! >> 8) & 0xff}.${h[7]! & 0xff}`;
    const isIpv4Mapped =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
    const isIpv4Translated =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
    const isIpv4Compatible = allZeroFirst6;
    const isNat64WellKnown =
      h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;

    if (
      (isIpv4Mapped || isIpv4Translated || isIpv4Compatible || isNat64WellKnown) &&
      isBlockedIpv4(embeddedV4)
    ) {
      return true;
    }

    // NAT64 local-use (64:ff9b:1::/48) and discard-only (100::/64)
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;

    const h0 = h[0]!;
    // fe80::/10 (link-local), fec0::/10 (deprecated site-local), fc00::/7 (unique local), ff00::/8 (multicast)
    if ((h0 & 0xffc0) === 0xfe80) return true;
    if ((h0 & 0xffc0) === 0xfec0) return true;
    if ((h0 & 0xfe00) === 0xfc00) return true;
    if ((h0 & 0xff00) === 0xff00) return true;
  }

  return false;
}

function validateRemoteUrl(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme '${url.protocol}'`);
  }
  if (url.username || url.password) {
    throw new Error('Embedded URL credentials are not allowed');
  }
  const host = url.hostname.toLowerCase();
  if (isPrivateOrLoopbackHost(host)) {
    throw new Error(`Blocked host '${host}'`);
  }
  return url;
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedAddress[]> {
  const entries = await dnsLookup(hostname, { all: true });
  return entries.map((e) => ({
    address: e.address,
    family: e.family === 6 ? 6 : 4,
  }));
}

async function resolveAndValidateHost(url: URL, lookupFn: DnsLookupFn): Promise<ResolvedAddress[]> {
  const rawHost = stripIpv6Brackets(url.hostname);
  const ipVer = isIP(rawHost);
  if (ipVer === 4 || ipVer === 6) {
    if (isPrivateOrLoopbackHost(rawHost)) {
      throw new Error(`Blocked host '${rawHost}'`);
    }
    return [{ address: rawHost, family: ipVer }];
  }

  const records = await lookupFn(rawHost);
  if (!records || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for '${rawHost}'`);
  }
  for (const rec of records) {
    if (isPrivateOrLoopbackHost(rec.address)) {
      throw new Error(
        `Blocked host '${rawHost}' (resolved to restricted address '${rec.address}')`,
      );
    }
  }
  return records;
}

function inferTitle(
  explicitTitle: string | undefined,
  content: string,
  fallbackSource: string,
): string {
  if (explicitTitle && explicitTitle.trim().length > 0) return explicitTitle.trim();
  const { title: fmTitle, body } = parseYamlFrontmatter(content);
  if (fmTitle) return fmTitle;
  const h1 = body.match(/^#\s+(.+?)\s*#*$/m);
  if (h1?.[1]) return h1[1].trim();
  try {
    if (/^https?:\/\//i.test(fallbackSource)) {
      const u = new URL(fallbackSource);
      const last = basename(u.pathname);
      return last && last !== '/' ? last : u.hostname;
    }
  } catch {
    // Fall back to path basename below when string isn't a URL.
  }
  return basename(fallbackSource) || fallbackSource;
}

function enumerateWorkspaceFiles(workspaceDir: string): string[] {
  try {
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        cwd: workspaceDir,
        encoding: 'utf-8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return out
      .split('\0')
      .map((p) => normalizePath(p))
      .filter(Boolean);
  } catch {
    // Fallback for non-git directories.
    const files: string[] = [];
    const walk = (dir: string, relBase: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (WALK_SKIP_DIRS.has(entry.name)) continue;
        const abs = join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(abs, rel);
        else if (entry.isFile()) files.push(normalizePath(rel));
      }
    };
    walk(workspaceDir, '');
    return files;
  }
}

interface CachedRepoTree {
  map: Map<string, string>;
  fetchedAtMs: number;
  fromDiskCache: boolean;
}

type RepoTreeCache = Map<string, Promise<CachedRepoTree | null>>;

interface MatchedRepoFile {
  path: string;
  blobSha?: string;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx]!, idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

async function collectWithConcurrency<T>(
  items: readonly T[],
  remainingBudget: number,
  concurrency: number,
  loadOne: (item: T) => Promise<RawLoadedDoc | null>,
): Promise<{ docs: RawLoadedDoc[]; capHit: boolean }> {
  const docs: RawLoadedDoc[] = [];
  let idx = 0;
  while (idx < items.length) {
    const left = remainingBudget - docs.length;
    if (left <= 0) {
      return { docs, capHit: true };
    }
    const slice = items.slice(idx, idx + left);
    idx += slice.length;
    const loaded = await mapWithConcurrency(slice, concurrency, loadOne);
    for (const doc of loaded) {
      if (doc) docs.push(doc);
    }
  }
  return { docs, capHit: false };
}

async function getRepoTreeWithMeta(
  octokit: Octokit | null | undefined,
  owner: string,
  repo: string,
  ref: string,
  warnings: string[],
  treeCache: RepoTreeCache,
  warnContext: string,
  opts?: {
    diskCache?: DiskReferenceCache | null;
    nowMs?: number;
    ttlSeconds?: number;
    forceRefresh?: boolean;
  },
): Promise<CachedRepoTree | null> {
  if (!octokit?.rest?.git?.getTree || !owner || !repo || !ref) return null;
  const memoKey = `${owner}/${repo}@${ref}`;
  const existingPromise = treeCache.get(memoKey);
  if (existingPromise) {
    const existing = await existingPromise;
    if (existing) {
      const liveInThisRun = !existing.fromDiskCache;
      const diskStillFresh =
        !opts?.forceRefresh &&
        opts?.ttlSeconds !== undefined &&
        opts?.nowMs !== undefined &&
        opts.nowMs - existing.fetchedAtMs >= 0 &&
        opts.nowMs - existing.fetchedAtMs < opts.ttlSeconds * 1000;
      if (liveInThisRun || diskStillFresh) {
        return existing;
      }
    } else {
      return null;
    }
  }

  const promise = (async (): Promise<CachedRepoTree | null> => {
    const useDiskAux =
      opts?.diskCache != null &&
      !opts.forceRefresh &&
      opts.nowMs !== undefined &&
      opts.ttlSeconds !== undefined &&
      ref !== 'HEAD' &&
      ref !== 'WORKTREE';
    const auxKey = `tree:${owner}/${repo}@${ref}`;
    if (useDiskAux) {
      const cached = opts.diskCache!.getAuxJsonWithMeta<Array<[string, string]>>(
        auxKey,
        opts.nowMs!,
        opts.ttlSeconds!,
      );
      if (cached) {
        return {
          map: new Map<string, string>(cached.value),
          fetchedAtMs: cached.storedAtMs,
          fromDiskCache: true,
        };
      }
    }

    try {
      const r = await octokit.rest.git.getTree({
        owner,
        repo,
        tree_sha: ref,
        recursive: '1',
      });
      if (r.data.truncated) {
        warnings.push(
          `GitHub tree for '${warnContext}' at ${ref} was truncated (repo too large); glob may miss files.`,
        );
      }
      const map = new Map<string, string>();
      for (const item of r.data.tree ?? []) {
        if (item.type === 'blob' && typeof item.path === 'string') {
          // Git symlink blobs (`mode: '120000'`) hash the link target path, not
          // the target file bytes; keep empty blob SHA so they fall back to `@ref` keying.
          const isSymlink = (item as { mode?: string }).mode === '120000';
          map.set(
            normalizePath(item.path),
            !isSymlink && typeof item.sha === 'string' ? item.sha : '',
          );
        }
      }
      const fetchedAtMs = opts?.nowMs ?? Date.now();
      if (opts?.diskCache && ref !== 'HEAD' && ref !== 'WORKTREE' && !r.data.truncated) {
        opts.diskCache.setAuxJson(auxKey, [...map.entries()], fetchedAtMs, opts.ttlSeconds);
      }
      return { map, fetchedAtMs, fromDiskCache: false };
    } catch (err) {
      warnings.push(
        `Failed to list repo glob '${warnContext}' via Git Tree API: ${(err as Error).message}`,
      );
      return null;
    }
  })();

  treeCache.set(memoKey, promise);
  return promise;
}

async function getRepoTreeMap(
  octokit: Octokit | null | undefined,
  owner: string,
  repo: string,
  ref: string,
  warnings: string[],
  treeCache: RepoTreeCache,
  warnContext: string,
  opts?: {
    diskCache?: DiskReferenceCache | null;
    nowMs?: number;
    ttlSeconds?: number;
    forceRefresh?: boolean;
  },
): Promise<Map<string, string> | null> {
  const res = await getRepoTreeWithMeta(
    octokit,
    owner,
    repo,
    ref,
    warnings,
    treeCache,
    warnContext,
    opts,
  );
  return res?.map ?? null;
}

async function listRepoGlobFiles(
  pattern: string,
  input: LoadReferencesInput,
  warnings: string[],
  treeCache: RepoTreeCache,
): Promise<MatchedRepoFile[]> {
  if (input.octokit?.rest?.git?.getTree && input.owner && input.repo && input.ref) {
    const treeMap = await getRepoTreeMap(
      input.octokit,
      input.owner,
      input.repo,
      input.ref,
      warnings,
      treeCache,
      pattern,
    );
    if (treeMap) {
      return [...treeMap.entries()]
        .filter(([p]) => matchesGlob(p, pattern))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, sha]) => (sha ? { path, blobSha: sha } : { path }));
    }
  }

  if (input.workspaceDir && existsSync(input.workspaceDir)) {
    const files = enumerateWorkspaceFiles(input.workspaceDir);
    const matched = files.filter((f) => matchesGlob(f, pattern)).sort();
    if (matched.length > 0) return matched.map((path) => ({ path }));
  }

  return [];
}

interface RawLoadedDoc {
  id: string;
  title: string;
  source: string;
  kind: 'repo' | 'url' | 'github';
  mode: ReferenceMode;
  content: string;
  byte_length: number;
  content_sha256: string;
  headings: string[];
  sections: DocumentSection[];
  applies_to?: string[];
  truncated: boolean;
  cache_status: ReferenceCacheStatus;
}

function materializeNormalizedDoc(
  normalized: string,
  opts: {
    id: string;
    explicitTitle?: string;
    explicitAppliesTo?: string[];
    source: string;
    kind: 'repo' | 'url' | 'github';
    mode: ReferenceMode;
    maxDocBytes: number;
    cacheStatus: ReferenceCacheStatus;
  },
): RawLoadedDoc {
  const { content, truncated } = truncateUtf8Bytes(normalized, opts.maxDocBytes);
  const fm = parseYamlFrontmatter(content);
  const appliesTo =
    opts.explicitAppliesTo && opts.explicitAppliesTo.length > 0
      ? opts.explicitAppliesTo
      : fm.applies_to;
  return {
    id: opts.id,
    title: inferTitle(opts.explicitTitle, content, opts.source),
    source: opts.source,
    kind: opts.kind,
    mode: opts.mode,
    content,
    byte_length: Buffer.byteLength(content, 'utf-8'),
    content_sha256: sha256Hex(content),
    headings: extractDocumentHeadings(content),
    sections: extractDocumentSections(content, opts.source),
    ...(appliesTo && appliesTo.length > 0 ? { applies_to: appliesTo } : {}),
    truncated,
    cache_status: opts.cacheStatus,
  };
}

function writeNormalizedCacheEntry(
  cache: DiskReferenceCache,
  cacheKey: string,
  normalized: string,
  meta: {
    id: string;
    explicitTitle?: string;
    source: string;
    kind: 'repo' | 'url' | 'github';
    nowMs: number;
    ttlSeconds: number;
    etag?: string;
    lastModified?: string;
    sourceFingerprint?: string;
    resolvedUrl?: string;
  },
  warnings: string[],
): boolean {
  // Persist the full untruncated normalized document so later loads can
  // change `max_doc_bytes` and re-apply truncation cleanly on cache hits.
  const persisted = cache.set(
    cacheKey,
    {
      version: 1,
      key: cacheKey,
      source_id: meta.id,
      title: inferTitle(meta.explicitTitle, normalized, meta.source),
      kind: meta.kind,
      content_sha256: sha256Hex(normalized),
      ...(meta.etag ? { etag: meta.etag } : {}),
      ...(meta.lastModified ? { last_modified: meta.lastModified } : {}),
      ...(meta.sourceFingerprint ? { source_fingerprint: meta.sourceFingerprint } : {}),
      ...(meta.resolvedUrl ? { resolved_url: meta.resolvedUrl } : {}),
      fetched_at: new Date(meta.nowMs).toISOString(),
      ttl_seconds: meta.ttlSeconds,
      byte_length: Buffer.byteLength(normalized, 'utf-8'),
      headings: extractDocumentHeadings(normalized),
    },
    normalized,
  );
  if (!persisted) {
    warnings.push(
      `Could not persist reference '${meta.id}' to cache directory '${cache.cacheDir}'; using uncached copy.`,
    );
  }
  return persisted;
}

type SafeWorkspaceFileResult =
  | { status: 'ok'; realPath: string }
  | { status: 'missing' }
  | { status: 'escape' | 'broken_symlink' };

/**
 * Resolves `relPath` inside `workspaceDir` and rejects symlinks (including
 * symlinked parent directories) whose real target leaves `workspaceDir`.
 */
function resolveSafeWorkspaceFile(workspaceDir: string, relPath: string): SafeWorkspaceFileResult {
  if (!isSafeRelativePath(workspaceDir, relPath)) {
    return { status: 'escape' };
  }
  const abs = resolve(workspaceDir, relPath);
  try {
    lstatSync(abs);
  } catch {
    return { status: 'missing' }; // file does not exist on disk
  }

  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = realpathSync(workspaceDir);
    realTarget = realpathSync(abs);
  } catch {
    return { status: 'broken_symlink' };
  }

  const rel = relative(realRoot, realTarget);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return { status: 'escape' };
  }
  return { status: 'ok', realPath: realTarget };
}

function buildRepoCacheHit(
  cached: { content: string; meta: ReferenceCacheMeta },
  docId: string,
  normPath: string,
  metaOpts: { title?: string; mode: ReferenceMode; applies_to?: string[] },
  maxDocBytes: number,
): RawLoadedDoc {
  return materializeNormalizedDoc(cached.content, {
    id: docId,
    explicitTitle: metaOpts.title ?? cached.meta.title,
    ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
    source: normPath,
    kind: 'repo',
    mode: metaOpts.mode,
    maxDocBytes,
    cacheStatus: 'hit',
  });
}

export function canonicalWorkspaceId(workspaceDir: string): string {
  const resolved = resolve(workspaceDir);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    // Workspace directory may not exist yet or realpath may fail; fall back to resolved path.
  }
  return sha256Hex(canonical).slice(0, 32);
}

async function loadRepoFile(
  repoPath: string,
  metaOpts: {
    id?: string;
    title?: string;
    mode: ReferenceMode;
    ttl_seconds?: number;
    applies_to?: string[];
  },
  input: LoadReferencesInput,
  cache: DiskReferenceCache | null,
  warnings: string[],
  treeCache: RepoTreeCache,
  prefetchedBlobSha?: string,
): Promise<RawLoadedDoc | null> {
  const baseDir = input.workspaceDir ?? process.cwd();
  if (!isSafeRelativePath(baseDir, repoPath)) {
    warnings.push(`Reference path '${repoPath}' escapes workspace root; skipping.`);
    return null;
  }

  const normPath = normalizePath(repoPath);
  const hasRemoteRef = Boolean(input.fileReader && input.owner && input.repo && input.ref);
  const isLocalRepo = input.owner === 'local' && input.repo === 'local';
  // Local working-tree sentinel (`WORKTREE`) and local symbolic `HEAD` are mutable
  // and must never serve cached content across edits or across distinct workspaces.
  const isMutableRef = input.ref === 'WORKTREE' || (isLocalRepo && input.ref === 'HEAD');
  let knownBlobSha = prefetchedBlobSha;
  if (
    knownBlobSha === undefined &&
    hasRemoteRef &&
    !isLocalRepo &&
    !isMutableRef &&
    input.octokit?.rest?.git?.getTree
  ) {
    const treeMap = await getRepoTreeMap(
      input.octokit,
      input.owner!,
      input.repo!,
      input.ref!,
      warnings,
      treeCache,
      normPath,
    );
    const shaFromTree = treeMap?.get(normPath);
    if (shaFromTree) knownBlobSha = shaFromTree;
  }

  const repoSlug = `${input.owner ?? 'local'}/${input.repo ?? 'local'}`;
  const refBlobAuxKey =
    hasRemoteRef && !isMutableRef && !isLocalRepo
      ? `refblob:${repoSlug}@${input.ref}:${normPath}`
      : null;
  const cacheKey =
    hasRemoteRef && !isMutableRef && !isLocalRepo
      ? knownBlobSha
        ? `repo:${repoSlug}:${normPath}:blob:${knownBlobSha}`
        : `repo:${repoSlug}:${normPath}@${input.ref}`
      : hasRemoteRef && !isMutableRef && isLocalRepo
        ? `repo:${repoSlug}:ws:${canonicalWorkspaceId(baseDir)}:${normPath}@${input.ref}`
        : `repo:${repoSlug}:ws:${canonicalWorkspaceId(baseDir)}:${normPath}`;
  const nowMs = input.nowMs ?? Date.now();
  const ttl = metaOpts.ttl_seconds ?? input.config.cache.ttl_seconds;
  const docId = metaOpts.id ?? normPath;

  let diskPath: string | null = null;
  let diskFingerprint: string | undefined;
  let diskBuffer: Buffer | null = null;
  let diskTextSha: string | undefined;
  if (input.workspaceDir) {
    const resolvedFile = resolveSafeWorkspaceFile(input.workspaceDir, normPath);
    if (resolvedFile.status === 'escape') {
      warnings.push(
        `Reference path '${normPath}' resolves outside workspace root via symlink; skipping.`,
      );
      return null;
    }
    if (resolvedFile.status === 'broken_symlink') {
      warnings.push(`Reference path '${normPath}' is a broken symlink; skipping.`);
      return null;
    }
    if (resolvedFile.status === 'ok') {
      try {
        const st = statSync(resolvedFile.realPath);
        if (st.isFile()) {
          diskPath = resolvedFile.realPath;
          if (st.size <= 5 * 1024 * 1024) {
            diskBuffer = readFileSync(resolvedFile.realPath);
            if (!isLikelyBinary(diskBuffer)) {
              diskTextSha = sha256Hex(diskBuffer.toString('utf-8'));
              diskFingerprint = `disk:${st.ino}:${st.mtimeMs}:${st.size}:${diskTextSha}`;
            } else {
              diskFingerprint = `disk:${st.ino}:${st.mtimeMs}:${st.size}`;
            }
          } else {
            diskFingerprint = `disk:${st.ino}:${st.mtimeMs}:${st.size}`;
          }
        }
      } catch {
        // Fall through when local file cannot be stat'd directly.
      }
    }
  }

  let staleFallbackEntry: { content: string; meta: ReferenceCacheMeta } | undefined;
  if (hasRemoteRef) {
    // Serve a cache hit when the cached entry matches either a verified Git
    // blob SHA (`blob:<sha>`, content-addressed across PR commits), an immutable
    // API `ref`, or the verified workspace disk fingerprint.
    if (cache && !input.forceRefresh) {
      const cached = cache.get(cacheKey, nowMs, ttl);
      if (cached.status === 'hit' || (Boolean(knownBlobSha) && cached.status === 'stale')) {
        const fp = cached.meta.source_fingerprint ?? '';
        const blobMatch = Boolean(knownBlobSha) && fp === `blob:${knownBlobSha}`;
        const refMatch =
          cached.status === 'hit' && !isMutableRef && fp.startsWith(`ref:${input.ref}:`);
        const diskMatch =
          cached.status === 'hit' &&
          Boolean(diskFingerprint) &&
          fp.startsWith('disk:') &&
          fp === diskFingerprint;
        if (blobMatch || refMatch || diskMatch) {
          if (blobMatch && cached.status === 'stale') {
            cache.touch(cacheKey, { fetched_at: new Date(nowMs).toISOString(), ttl_seconds: ttl });
          }
          if (
            blobMatch &&
            knownBlobSha &&
            refBlobAuxKey &&
            !cache.getAuxJson(refBlobAuxKey, nowMs, ttl)
          ) {
            cache.setAuxJson(refBlobAuxKey, knownBlobSha, nowMs, ttl);
          }
          return buildRepoCacheHit(cached, docId, normPath, metaOpts, input.config.max_doc_bytes);
        }
      }
      if (cached.status === 'hit' || cached.status === 'stale') {
        staleFallbackEntry = { content: cached.content, meta: cached.meta };
      }

      // If Git Tree API failed/omitted `knownBlobSha`, resolve via persisted ref->blob pointer
      // so immutable ref cache entries survive tree outages without falling back to empty.
      if (!knownBlobSha && refBlobAuxKey) {
        const mappedBlobSha =
          cache.getAuxJson<string>(refBlobAuxKey, nowMs, ttl) ??
          (input.config.cache.stale_on_error
            ? cache.getAuxJson<string>(refBlobAuxKey, nowMs, Number.MAX_SAFE_INTEGER)
            : null);
        if (mappedBlobSha) {
          const blobKey = `repo:${repoSlug}:${normPath}:blob:${mappedBlobSha}`;
          const mapped = cache.get(blobKey, nowMs, ttl);
          if (
            mapped.status === 'hit' &&
            mapped.meta.source_fingerprint === `blob:${mappedBlobSha}`
          ) {
            return buildRepoCacheHit(mapped, docId, normPath, metaOpts, input.config.max_doc_bytes);
          }
          if (mapped.status === 'stale') {
            staleFallbackEntry = { content: mapped.content, meta: mapped.meta };
          }
        }
      }
    }

    let remoteText: string | null = null;
    let remoteReadSucceeded = false;
    try {
      remoteText = await input.fileReader!.read({
        owner: input.owner!,
        repo: input.repo!,
        path: normPath,
        ref: input.ref!,
      });
      remoteReadSucceeded = true;
    } catch (err) {
      remoteText = null;
      warnings.push(
        `Failed to read reference '${normPath}' from ref '${input.ref}' (${(err as Error).message}); falling back to workspace disk.`,
      );
    }

    if (remoteReadSucceeded && remoteText === null) {
      // Confirmed absent (404 / directory) at the reviewed ref: skip rather than
      // falling back to a stale workspace file copied from the base checkout.
      warnings.push(`Reference file '${normPath}' was not found at ref '${input.ref}'; skipping.`);
      return null;
    }

    if (remoteText !== null) {
      if (isLikelyBinary(remoteText)) {
        warnings.push(`Reference file '${normPath}' appears to be binary; skipping.`);
        return null;
      }
      const remoteSha = sha256Hex(remoteText);
      const fingerprint =
        isMutableRef && diskFingerprint && diskTextSha === remoteSha
          ? diskFingerprint
          : knownBlobSha
            ? `blob:${knownBlobSha}`
            : `ref:${input.ref}:${remoteSha}`;
      const normalized = normalizeDocumentText(remoteText);
      const persisted = cache
        ? writeNormalizedCacheEntry(
            cache,
            cacheKey,
            normalized,
            {
              id: docId,
              ...(metaOpts.title !== undefined ? { explicitTitle: metaOpts.title } : {}),
              source: normPath,
              kind: 'repo',
              nowMs,
              ttlSeconds: ttl,
              sourceFingerprint: fingerprint,
            },
            warnings,
          )
        : false;
      if (persisted && cache && knownBlobSha && refBlobAuxKey) {
        cache.setAuxJson(refBlobAuxKey, knownBlobSha, nowMs, ttl);
      }
      return materializeNormalizedDoc(normalized, {
        id: docId,
        ...(metaOpts.title !== undefined ? { explicitTitle: metaOpts.title } : {}),
        ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
        source: normPath,
        kind: 'repo',
        mode: metaOpts.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: persisted ? 'miss' : 'uncached',
      });
    }
  } else if (cache && !input.forceRefresh && diskFingerprint) {
    const cached = cache.get(cacheKey, nowMs, ttl);
    if (cached.status === 'hit' && cached.meta.source_fingerprint === diskFingerprint) {
      return buildRepoCacheHit(cached, docId, normPath, metaOpts, input.config.max_doc_bytes);
    }
  }

  let diskContent: string | null = null;
  if (diskPath) {
    try {
      const buf = diskBuffer ?? readFileSync(diskPath);
      if (isLikelyBinary(buf)) {
        warnings.push(`Reference file '${normPath}' appears to be binary; skipping.`);
        return null;
      }
      diskContent = buf.toString('utf-8');
    } catch {
      diskContent = null; // unable to read local file
    }
  }

  if (diskContent === null) {
    if (staleFallbackEntry && input.config.cache.stale_on_error) {
      warnings.push(`Using stale cached copy of '${normPath}' after read failure.`);
      return materializeNormalizedDoc(staleFallbackEntry.content, {
        id: docId,
        explicitTitle: metaOpts.title ?? staleFallbackEntry.meta.title,
        ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
        source: normPath,
        kind: 'repo',
        mode: metaOpts.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'stale-fallback',
      });
    }
    warnings.push(`Reference file '${normPath}' was not found; skipping.`);
    return null;
  }

  const fingerprint = diskFingerprint ?? `sha:${sha256Hex(diskContent)}`;
  const normalized = normalizeDocumentText(diskContent);
  const persisted = cache
    ? writeNormalizedCacheEntry(
        cache,
        cacheKey,
        normalized,
        {
          id: docId,
          ...(metaOpts.title !== undefined ? { explicitTitle: metaOpts.title } : {}),
          source: normPath,
          kind: 'repo',
          nowMs,
          ttlSeconds: ttl,
          sourceFingerprint: fingerprint,
        },
        warnings,
      )
    : false;
  return materializeNormalizedDoc(normalized, {
    id: docId,
    ...(metaOpts.title !== undefined ? { explicitTitle: metaOpts.title } : {}),
    ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
    source: normPath,
    kind: 'repo',
    mode: metaOpts.mode,
    maxDocBytes: input.config.max_doc_bytes,
    cacheStatus: persisted ? 'miss' : 'uncached',
  });
}

async function readResponseWithByteLimit(
  res: HttpFetchResponse,
  maxBytes: number,
): Promise<Buffer> {
  if (!res.body) {
    if (!res.arrayBuffer) return Buffer.alloc(0);
    // Some minimal fetch polyfills and streamless responses omit `res.body`, so
    // no ReadableStream exists to cancel; buffer the response once and slice
    // strictly to `maxBytes`.
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        // Stop streaming immediately once the cap is reached so oversized
        // responses are never buffered in memory in full.
        await reader.cancel();
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
}

/**
 * Perform a GET request pinned to pre-validated IP addresses via a custom socket
 * `lookup`, preventing DNS rebinding between validation and TCP/TLS connect.
 */
export function pinnedNodeFetch(
  url: URL,
  addresses: readonly ResolvedAddress[],
  headers: Record<string, string>,
  signal: AbortSignal,
  maxDecompressedBytes = MAX_RAW_REMOTE_BYTES,
): Promise<HttpFetchResponse> {
  if (signal.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  }

  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    process.nextTick(() => {
      if (options?.all) {
        callback(
          null,
          addresses.map((a) => ({ address: a.address, family: a.family })),
        );
        return;
      }
      const picked =
        (options?.family ? addresses.find((a) => a.family === options.family) : undefined) ??
        addresses[0]!;
      callback(null, picked.address, picked.family);
    });
  };

  const isHttps = url.protocol === 'https:';
  const rawHost = stripIpv6Brackets(url.hostname);
  const reqHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== 'host') reqHeaders[k] = v;
  }
  reqHeaders.Host = url.host;
  reqHeaders['Accept-Encoding'] = 'identity';

  const baseOpts: http.RequestOptions = {
    protocol: url.protocol,
    hostname: rawHost,
    port: url.port ? Number(url.port) : isHttps ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    method: 'GET',
    headers: reqHeaders,
    agent: false,
    signal,
    lookup: pinnedLookup,
  };

  return new Promise<HttpFetchResponse>((resolvePromise, rejectPromise) => {
    let settled = false;
    let onStreamError: ((err: Error) => void) | null = null;

    const req = isHttps
      ? https.request({
          ...baseOpts,
          ...(isIP(rawHost) === 0 ? { servername: rawHost } : {}),
        })
      : http.request(baseOpts);

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        rejectPromise(err);
      } else {
        onStreamError?.(err);
      }
    });

    req.on('response', (incoming) => {
      settled = true;
      const status = incoming.statusCode ?? 0;
      const statusText = incoming.statusMessage ?? '';
      const ok = status >= 200 && status < 300;

      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(incoming.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) resHeaders.append(k, item);
        } else {
          resHeaders.set(k, v);
        }
      }

      if (REDIRECT_STATUSES.has(status) || status === 204 || status === 304) {
        incoming.destroy();
        resolvePromise({ status, statusText, ok, headers: resHeaders, body: null });
        return;
      }

      const encoding = (incoming.headers['content-encoding'] ?? '').trim().toLowerCase();
      let stream: Readable = incoming;
      let decompressor: Transform | null = null;
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        decompressor = createGunzip({ maxOutputLength: maxDecompressedBytes });
        stream = incoming.pipe(decompressor);
      } else if (encoding === 'deflate') {
        decompressor = createInflate({ maxOutputLength: maxDecompressedBytes });
        stream = incoming.pipe(decompressor);
      } else if (encoding === 'br') {
        decompressor = createBrotliDecompress({ maxOutputLength: maxDecompressedBytes });
        stream = incoming.pipe(decompressor);
      }

      let closedOrErrored = false;
      let removeAbortListener: () => void = () => {};

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const teardown = () => {
            removeAbortListener();
            decompressor?.destroy();
            incoming.destroy();
            req.destroy();
          };
          const fail = (err: Error) => {
            if (closedOrErrored) return;
            closedOrErrored = true;
            teardown();
            try {
              controller.error(err);
            } catch {
              // controller already settled
            }
          };
          onStreamError = fail;
          const onAbort = () => {
            fail(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
          removeAbortListener = () => signal.removeEventListener('abort', onAbort);

          if (decompressor) incoming.on('error', fail);
          // Node's streaming zlib ignores `maxOutputLength` on `createGunzip` /
          // `createInflate` / `createBrotliDecompress`, so track decompressed bytes explicitly.
          let decompressedBytes = 0;
          stream.on('error', fail);
          stream.on('data', (chunk: Buffer) => {
            if (closedOrErrored) return;
            if (decompressor) {
              decompressedBytes += chunk.length;
              if (decompressedBytes > maxDecompressedBytes) {
                fail(
                  new Error(
                    `Decompressed response exceeded maximum size (${maxDecompressedBytes} bytes)`,
                  ),
                );
                return;
              }
            }
            controller.enqueue(new Uint8Array(chunk));
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              stream.pause();
            }
          });
          stream.on('end', () => {
            if (closedOrErrored) return;
            closedOrErrored = true;
            removeAbortListener();
            try {
              controller.close();
            } catch {
              // controller already settled
            }
          });
          incoming.on('aborted', () => {
            if (!closedOrErrored) {
              fail(new Error('Response aborted before completion'));
            }
          });
        },
        pull() {
          stream.resume();
        },
        cancel() {
          if (closedOrErrored) return;
          closedOrErrored = true;
          removeAbortListener();
          decompressor?.destroy();
          incoming.destroy();
          req.destroy();
        },
      });

      resolvePromise({ status, statusText, ok, headers: resHeaders, body });
    });

    req.end();
  });
}

async function fetchWithValidatedRedirects(
  transport: { fetchImpl?: typeof fetch; lookupImpl?: DnsLookupFn },
  initialUrl: URL,
  baseHeaders: Record<string, string>,
  conditionalHeaders: Record<string, string>,
  expectedConditionalUrl: string,
  signal: AbortSignal,
): Promise<{ res: HttpFetchResponse; finalUrl: URL }> {
  let currentUrl = initialUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const sendConditional = currentUrl.toString() === expectedConditionalUrl;
    const reqHeaders: Record<string, string> = {
      ...baseHeaders,
      ...(sendConditional ? conditionalHeaders : {}),
    };
    let res: HttpFetchResponse;
    if (transport.fetchImpl === undefined) {
      const addresses = await resolveAndValidateHost(
        currentUrl,
        transport.lookupImpl ?? defaultDnsLookup,
      );
      res = await pinnedNodeFetch(currentUrl, addresses, reqHeaders, signal);
    } else {
      if (transport.lookupImpl !== undefined) {
        await resolveAndValidateHost(currentUrl, transport.lookupImpl);
      }
      res = await transport.fetchImpl(currentUrl.toString(), {
        headers: reqHeaders,
        redirect: 'manual',
        signal,
      });
    }
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location');
      void res.body?.cancel?.();
      if (!location) {
        throw new Error(`Redirect (${res.status}) missing Location header`);
      }
      if (redirects === MAX_REDIRECTS) {
        throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
      }
      const nextRaw = new URL(location, currentUrl).toString();
      const nextUrl = validateRemoteUrl(nextRaw);
      if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
        throw new Error('Refusing HTTPS to HTTP downgrade redirect');
      }
      currentUrl = nextUrl;
      continue;
    }
    return { res, finalUrl: currentUrl };
  }
  throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
}

async function loadRemoteUrl(
  src: Extract<NormalizedSource, { kind: 'url' }>,
  input: LoadReferencesInput,
  cache: DiskReferenceCache | null,
  warnings: string[],
): Promise<RawLoadedDoc | null> {
  let url: URL;
  try {
    url = validateRemoteUrl(src.url);
  } catch (err) {
    warnings.push(`Rejected reference URL '${src.url}': ${(err as Error).message}`);
    return null;
  }

  const defaultId = `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  const docId = src.id ?? defaultId;
  const cacheKey = `url:${url.toString()}`;
  const nowMs = input.nowMs ?? Date.now();
  const ttl = src.ttl_seconds ?? input.config.cache.ttl_seconds;

  let staleMeta: ReferenceCacheMeta | undefined;
  let staleContent: string | undefined;
  if (cache) {
    const lookup = cache.get(cacheKey, nowMs, ttl);
    if (lookup.status === 'hit' && !input.forceRefresh) {
      return materializeNormalizedDoc(lookup.content, {
        id: docId,
        explicitTitle: src.title ?? lookup.meta.title,
        ...(src.applies_to !== undefined ? { explicitAppliesTo: src.applies_to } : {}),
        source: src.url,
        kind: 'url',
        mode: src.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'hit',
      });
    }
    if (lookup.status === 'hit' || lookup.status === 'stale') {
      staleMeta = lookup.meta;
      staleContent = lookup.content;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const baseHeaders: Record<string, string> = {
      Accept: 'text/markdown, text/plain, text/html, */*;q=0.5',
      'User-Agent': 'driches-vor/reference-loader',
    };
    const conditionalHeaders: Record<string, string> = {};
    if (!input.forceRefresh && staleMeta) {
      if (staleMeta.etag) conditionalHeaders['If-None-Match'] = staleMeta.etag;
      if (staleMeta.last_modified)
        conditionalHeaders['If-Modified-Since'] = staleMeta.last_modified;
    }

    let expectedConditionalUrl = url.toString();
    if (staleMeta?.resolved_url) {
      try {
        expectedConditionalUrl = new URL(staleMeta.resolved_url).toString();
      } catch {
        // Malformed stored URL falls back to initial URL.
      }
    }

    const { res, finalUrl } = await fetchWithValidatedRedirects(
      {
        ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
        ...(input.lookupImpl ? { lookupImpl: input.lookupImpl } : {}),
      },
      url,
      baseHeaders,
      conditionalHeaders,
      expectedConditionalUrl,
      controller.signal,
    );

    if (res.status === 304 && staleMeta && staleContent !== undefined) {
      void res.body?.cancel?.();
      const nextEtag = res.headers.get('etag') ?? staleMeta.etag;
      const nextLastMod = res.headers.get('last-modified') ?? staleMeta.last_modified;
      cache?.touch(cacheKey, {
        fetched_at: new Date(nowMs).toISOString(),
        ttl_seconds: ttl,
        resolved_url: finalUrl.toString(),
        ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
        ...(nextLastMod !== undefined ? { last_modified: nextLastMod } : {}),
      });
      return materializeNormalizedDoc(staleContent, {
        id: docId,
        explicitTitle: src.title ?? staleMeta.title,
        ...(src.applies_to !== undefined ? { explicitAppliesTo: src.applies_to } : {}),
        source: src.url,
        kind: 'url',
        mode: src.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'revalidated',
      });
    }

    if (!res.ok) {
      void res.body?.cancel?.();
      throw new Error(`HTTP ${res.status} ${res.statusText}`);
    }

    const buf = await readResponseWithByteLimit(res, MAX_RAW_REMOTE_BYTES);
    if (isLikelyBinary(buf)) {
      warnings.push(`Reference URL '${src.url}' returned binary content; skipping.`);
      return null;
    }
    const cappedRaw = buf.toString('utf-8');
    const contentType = res.headers.get('content-type') ?? undefined;
    const normalized = normalizeDocumentText(cappedRaw, contentType);

    let persisted = false;
    if (cache) {
      const etag = res.headers.get('etag') ?? undefined;
      const lastModified = res.headers.get('last-modified') ?? undefined;
      persisted = writeNormalizedCacheEntry(
        cache,
        cacheKey,
        normalized,
        {
          id: docId,
          ...(src.title !== undefined ? { explicitTitle: src.title } : {}),
          source: src.url,
          kind: 'url',
          nowMs,
          ttlSeconds: ttl,
          resolvedUrl: finalUrl.toString(),
          ...(etag ? { etag } : {}),
          ...(lastModified ? { lastModified } : {}),
        },
        warnings,
      );
    }
    return materializeNormalizedDoc(normalized, {
      id: docId,
      ...(src.title !== undefined ? { explicitTitle: src.title } : {}),
      ...(src.applies_to !== undefined ? { explicitAppliesTo: src.applies_to } : {}),
      source: src.url,
      kind: 'url',
      mode: src.mode,
      maxDocBytes: input.config.max_doc_bytes,
      cacheStatus: persisted ? 'miss' : 'uncached',
    });
  } catch (err) {
    if (staleMeta && staleContent !== undefined && input.config.cache.stale_on_error) {
      warnings.push(
        `Failed to fetch '${src.url}' (${(err as Error).message}); using stale cached copy.`,
      );
      return materializeNormalizedDoc(staleContent, {
        id: docId,
        explicitTitle: src.title ?? staleMeta.title,
        ...(src.applies_to !== undefined ? { explicitAppliesTo: src.applies_to } : {}),
        source: src.url,
        kind: 'url',
        mode: src.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'stale-fallback',
      });
    }
    warnings.push(`Failed to fetch reference URL '${src.url}': ${(err as Error).message}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function loadGithubFile(
  owner: string,
  repo: string,
  filePath: string,
  ref: string,
  metaOpts: {
    id?: string;
    title?: string;
    mode: ReferenceMode;
    ttl_seconds?: number;
    applies_to?: string[];
  },
  input: LoadReferencesInput,
  cache: DiskReferenceCache | null,
  warnings: string[],
  knownBlobSha?: string,
): Promise<RawLoadedDoc | null> {
  const normPath = normalizePath(filePath);
  const sourceLabel = `github:${owner}/${repo}/${normPath}@${ref}`;
  const docId = metaOpts.id ?? `github:${owner}/${repo}/${normPath}`;
  const cacheKey = `github:${owner}/${repo}@${ref}:${normPath}`;
  const nowMs = input.nowMs ?? Date.now();
  const ttl = metaOpts.ttl_seconds ?? input.config.cache.ttl_seconds;

  let staleMeta: ReferenceCacheMeta | undefined;
  let staleContent: string | undefined;
  if (cache) {
    const lookup = cache.get(cacheKey, nowMs, ttl);
    const blobUnchanged =
      Boolean(knownBlobSha) &&
      (lookup.status === 'hit' || lookup.status === 'stale') &&
      lookup.meta.source_fingerprint === knownBlobSha;
    if ((lookup.status === 'hit' || blobUnchanged) && !input.forceRefresh) {
      if (lookup.status === 'stale') {
        cache.touch(cacheKey, { fetched_at: new Date(nowMs).toISOString(), ttl_seconds: ttl });
      }
      return materializeNormalizedDoc(lookup.content, {
        id: docId,
        explicitTitle: metaOpts.title ?? lookup.meta.title,
        ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
        source: sourceLabel,
        kind: 'github',
        mode: metaOpts.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'hit',
      });
    }
    if (lookup.status === 'hit' || lookup.status === 'stale') {
      staleMeta = lookup.meta;
      staleContent = lookup.content;
    }
  }

  const ghClient = input.githubOctokit !== undefined ? input.githubOctokit : input.octokit;
  if (!ghClient?.rest?.repos?.getContent) {
    if (staleMeta && staleContent !== undefined && input.config.cache.stale_on_error) {
      warnings.push(`No GitHub client available for '${sourceLabel}'; using cached copy.`);
      return materializeNormalizedDoc(staleContent, {
        id: docId,
        explicitTitle: metaOpts.title ?? staleMeta.title,
        ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
        source: sourceLabel,
        kind: 'github',
        mode: metaOpts.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'stale-fallback',
      });
    }
    warnings.push(`Cannot fetch '${sourceLabel}' without an authenticated GitHub client.`);
    return null;
  }

  try {
    const res = await ghClient.rest.repos.getContent({
      owner,
      repo,
      path: normPath,
      ref,
      ...(!input.forceRefresh && staleMeta?.etag
        ? { headers: { 'If-None-Match': staleMeta.etag } }
        : {}),
    });
    if (Array.isArray(res.data) || res.data.type !== 'file') {
      warnings.push(`GitHub reference '${sourceLabel}' is not a regular file; skipping.`);
      return null;
    }
    let buf: Buffer;
    if (res.data.encoding === 'base64') {
      buf = Buffer.from(res.data.content, 'base64');
    } else if (res.data.encoding && res.data.encoding !== 'none') {
      buf = Buffer.from(res.data.content, res.data.encoding as BufferEncoding);
    } else {
      if (typeof res.data.size === 'number' && res.data.size > MAX_RAW_REMOTE_BYTES) {
        warnings.push(
          `GitHub reference '${sourceLabel}' exceeds max size (${res.data.size} > ${MAX_RAW_REMOTE_BYTES} bytes); skipping.`,
        );
        return null;
      }
      // Contents API only inlines base64 content up to 1 MB; larger files arrive
      // with `encoding: "none"` and require falling back to the Git Blobs API.
      const blob = await ghClient.rest.git.getBlob({
        owner,
        repo,
        file_sha: res.data.sha,
      });
      if (typeof blob.data.size === 'number' && blob.data.size > MAX_RAW_REMOTE_BYTES) {
        warnings.push(
          `GitHub reference '${sourceLabel}' exceeds max size (${blob.data.size} > ${MAX_RAW_REMOTE_BYTES} bytes); skipping.`,
        );
        return null;
      }
      buf = Buffer.from(blob.data.content, blob.data.encoding as BufferEncoding);
    }
    if (isLikelyBinary(buf)) {
      warnings.push(`GitHub reference '${sourceLabel}' appears binary; skipping.`);
      return null;
    }
    const rawText = buf.toString('utf-8');
    const normalized = normalizeDocumentText(rawText);

    let persisted = false;
    if (cache) {
      // Octokit's `repos.getContent` union return type omits `etag` on its
      // typed response headers map even though Octokit populates `headers.etag`;
      // safely fall back to `undefined` (no conditional request) if absent.
      const etag = (res as { headers?: Record<string, string | undefined> }).headers?.etag;
      persisted = writeNormalizedCacheEntry(
        cache,
        cacheKey,
        normalized,
        {
          id: docId,
          ...(metaOpts.title !== undefined ? { explicitTitle: metaOpts.title } : {}),
          source: sourceLabel,
          kind: 'github',
          nowMs,
          ttlSeconds: ttl,
          ...(etag ? { etag } : {}),
          sourceFingerprint: res.data.sha,
        },
        warnings,
      );
    }
    return materializeNormalizedDoc(normalized, {
      id: docId,
      ...(metaOpts.title !== undefined ? { explicitTitle: metaOpts.title } : {}),
      ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
      source: sourceLabel,
      kind: 'github',
      mode: metaOpts.mode,
      maxDocBytes: input.config.max_doc_bytes,
      cacheStatus: persisted ? 'miss' : 'uncached',
    });
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 304 && staleMeta && staleContent !== undefined) {
      cache?.touch(cacheKey, {
        fetched_at: new Date(nowMs).toISOString(),
        ttl_seconds: ttl,
      });
      return materializeNormalizedDoc(staleContent, {
        id: docId,
        explicitTitle: metaOpts.title ?? staleMeta.title,
        ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
        source: sourceLabel,
        kind: 'github',
        mode: metaOpts.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'revalidated',
      });
    }

    if (staleMeta && staleContent !== undefined && input.config.cache.stale_on_error) {
      warnings.push(
        `Failed to fetch '${sourceLabel}' (${(err as Error).message}); using stale cached copy.`,
      );
      return materializeNormalizedDoc(staleContent, {
        id: docId,
        explicitTitle: metaOpts.title ?? staleMeta.title,
        ...(metaOpts.applies_to !== undefined ? { explicitAppliesTo: metaOpts.applies_to } : {}),
        source: sourceLabel,
        kind: 'github',
        mode: metaOpts.mode,
        maxDocBytes: input.config.max_doc_bytes,
        cacheStatus: 'stale-fallback',
      });
    }

    warnings.push(`Failed to fetch '${sourceLabel}': ${(err as Error).message}`);
    return null;
  }
}

async function loadGithubSource(
  src: Extract<NormalizedSource, { kind: 'github' }>,
  input: LoadReferencesInput,
  cache: DiskReferenceCache | null,
  warnings: string[],
  treeCache: RepoTreeCache,
  remainingBudget: number = input.config.max_docs,
): Promise<{ docs: RawLoadedDoc[]; capHit: boolean }> {
  const ghClient = input.githubOctokit !== undefined ? input.githubOctokit : input.octokit;
  const memoTreePromise = treeCache.get(`${src.owner}/${src.repo}@${src.ref}`);

  if (!hasGlobMeta(src.path)) {
    if (remainingBudget <= 0) {
      return { docs: [], capHit: true };
    }
    const existingTree = memoTreePromise ? await memoTreePromise : null;
    const sourceTtl = src.ttl_seconds ?? input.config.cache.ttl_seconds;
    const nowMs = input.nowMs ?? Date.now();
    const treeFreshEnough =
      existingTree !== null &&
      (!existingTree.fromDiskCache ||
        (!input.forceRefresh &&
          nowMs - existingTree.fetchedAtMs >= 0 &&
          nowMs - existingTree.fetchedAtMs < sourceTtl * 1000));
    const blobSha = treeFreshEnough
      ? existingTree.map.get(normalizePath(src.path)) || undefined
      : undefined;
    const single = await loadGithubFile(
      src.owner,
      src.repo,
      src.path,
      src.ref,
      {
        ...(src.id !== undefined ? { id: src.id } : {}),
        ...(src.title !== undefined ? { title: src.title } : {}),
        mode: src.mode,
        ...(src.ttl_seconds !== undefined ? { ttl_seconds: src.ttl_seconds } : {}),
        ...(src.applies_to !== undefined ? { applies_to: src.applies_to } : {}),
      },
      input,
      cache,
      warnings,
      blobSha,
    );
    return { docs: single ? [single] : [], capHit: false };
  }

  if (!ghClient?.rest?.git?.getTree) {
    warnings.push(
      `Cannot expand GitHub glob '${src.rawSpec}' without an authenticated GitHub client.`,
    );
    return { docs: [], capHit: false };
  }

  const nowMs = input.nowMs ?? Date.now();
  const ttl = src.ttl_seconds ?? input.config.cache.ttl_seconds;
  const treeMap = await getRepoTreeMap(
    ghClient,
    src.owner,
    src.repo,
    src.ref,
    warnings,
    treeCache,
    src.rawSpec,
    {
      diskCache: cache,
      nowMs,
      ttlSeconds: ttl,
      ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
    },
  );
  if (!treeMap) {
    return { docs: [], capHit: false };
  }

  const matched: MatchedRepoFile[] = [...treeMap.entries()]
    .filter(([p]) => matchesGlob(p, src.path))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, sha]) => (sha ? { path, blobSha: sha } : { path }));

  return collectWithConcurrency(matched, remainingBudget, DEFAULT_FETCH_CONCURRENCY, (item) =>
    loadGithubFile(
      src.owner,
      src.repo,
      item.path,
      src.ref,
      {
        mode: src.mode,
        ...(src.ttl_seconds !== undefined ? { ttl_seconds: src.ttl_seconds } : {}),
        ...(src.applies_to !== undefined ? { applies_to: src.applies_to } : {}),
      },
      input,
      cache,
      warnings,
      item.blobSha,
    ),
  );
}

function deduplicateIds(docs: RawLoadedDoc[]): RawLoadedDoc[] {
  // Reserve every input ID upfront so generated "-2", "-3", ... suffixes never
  // collide with another source's explicit or derived ID (e.g. ['guide', 'guide', 'guide-2']).
  const reserved = new Set(docs.map((doc) => doc.id));
  const assigned = new Set<string>();
  const nextSuffix = new Map<string, number>();
  return docs.map((doc) => {
    if (!assigned.has(doc.id)) {
      assigned.add(doc.id);
      return doc;
    }
    let suffix = nextSuffix.get(doc.id) ?? 2;
    let candidate = `${doc.id}-${suffix}`;
    while (reserved.has(candidate) || assigned.has(candidate)) {
      suffix += 1;
      candidate = `${doc.id}-${suffix}`;
    }
    nextSuffix.set(doc.id, suffix + 1);
    assigned.add(candidate);
    return { ...doc, id: candidate };
  });
}

function allocatePlacements(
  rawDocs: RawLoadedDoc[],
  maxInlineBytes: number,
  warnings: string[],
  changedFiles?: readonly string[],
): LoadedReferenceDoc[] {
  let inlineBytes = 0;
  const placements = new Array<'inline' | 'on_demand'>(rawDocs.length).fill('on_demand');

  const tryPlaceMode = (predicate: (d: RawLoadedDoc) => boolean, warnOnOverflow: boolean) => {
    for (let i = 0; i < rawDocs.length; i++) {
      const d = rawDocs[i]!;
      if (!predicate(d)) continue;
      if (inlineBytes + d.byte_length <= maxInlineBytes) {
        placements[i] = 'inline';
        inlineBytes += d.byte_length;
      } else if (warnOnOverflow) {
        warnings.push(
          `Reference '${d.id}' (${d.byte_length} bytes) exceeds remaining inline budget (${maxInlineBytes - inlineBytes} bytes); serving on-demand via read_reference_doc.`,
        );
      }
    }
  };

  if (changedFiles === undefined) {
    // Pass 1: explicit `mode: 'inline'` sources get priority within budget.
    tryPlaceMode((d) => d.mode === 'inline', true);
    // Pass 2: `mode: 'auto'` sources fill remaining inline budget in order; overflow moves on-demand.
    tryPlaceMode((d) => d.mode === 'auto', false);
  } else {
    const scopeStatus = rawDocs.map((d): 'unscoped' | 'matched' | 'unmatched' => {
      if (!d.applies_to || d.applies_to.length === 0) return 'unscoped';
      return changedFiles.some((f) => matchesAnyGlob(f, d.applies_to!)) ? 'matched' : 'unmatched';
    });
    // Pack unscoped docs first to keep the system-prompt cache prefix stable,
    // then promote matching PR-scoped docs. Unmatched scoped docs stay on_demand.
    const tryByScope = (
      targetScope: 'unscoped' | 'matched',
      targetMode: ReferenceMode,
      warnOnOverflow: boolean,
    ) => {
      for (let i = 0; i < rawDocs.length; i++) {
        const d = rawDocs[i]!;
        if (scopeStatus[i] !== targetScope || d.mode !== targetMode) continue;
        if (inlineBytes + d.byte_length <= maxInlineBytes) {
          placements[i] = 'inline';
          inlineBytes += d.byte_length;
        } else if (warnOnOverflow) {
          warnings.push(
            `Reference '${d.id}' (${d.byte_length} bytes) exceeds remaining inline budget (${maxInlineBytes - inlineBytes} bytes); serving on-demand via read_reference_doc.`,
          );
        }
      }
    };
    tryByScope('unscoped', 'inline', true);
    tryByScope('unscoped', 'auto', false);
    tryByScope('matched', 'inline', true);
    tryByScope('matched', 'auto', false);
  }

  return rawDocs.map((d, i) => ({
    id: d.id,
    title: d.title,
    source: d.source,
    kind: d.kind,
    placement: placements[i]!,
    content: d.content,
    byte_length: d.byte_length,
    content_sha256: d.content_sha256,
    headings: d.headings,
    sections: d.sections,
    ...(d.applies_to && d.applies_to.length > 0 ? { applies_to: d.applies_to } : {}),
    truncated: d.truncated,
    cache_status: d.cache_status,
  }));
}

type SingleNormalizedSource =
  | Extract<NormalizedSource, { kind: 'repo-file' }>
  | Extract<NormalizedSource, { kind: 'url' }>
  | Extract<NormalizedSource, { kind: 'github' }>;

function isGlobSource(src: NormalizedSource): boolean {
  return src.kind === 'repo-glob' || (src.kind === 'github' && hasGlobMeta(src.path));
}

async function loadSingleNormalizedSource(
  src: SingleNormalizedSource,
  input: LoadReferencesInput,
  cache: DiskReferenceCache | null,
  warnings: string[],
  treeCache: RepoTreeCache,
): Promise<RawLoadedDoc | null> {
  if (src.kind === 'repo-file') {
    return loadRepoFile(
      src.path,
      {
        ...(src.id !== undefined ? { id: src.id } : {}),
        ...(src.title !== undefined ? { title: src.title } : {}),
        mode: src.mode,
        ...(src.ttl_seconds !== undefined ? { ttl_seconds: src.ttl_seconds } : {}),
        ...(src.applies_to !== undefined ? { applies_to: src.applies_to } : {}),
      },
      input,
      cache,
      warnings,
      treeCache,
    );
  }
  if (src.kind === 'url') {
    return loadRemoteUrl(src, input, cache, warnings);
  }
  const ghRes = await loadGithubSource(src, input, cache, warnings, treeCache, 1);
  return ghRes.docs[0] ?? null;
}

export async function loadReferences(input: LoadReferencesInput): Promise<LoadedReferenceCorpus> {
  const cacheDir = resolveReferenceCacheDir(input.config.cache.dir, input.workspaceDir);
  const cache = input.config.cache.enabled
    ? new DiskReferenceCache(cacheDir, input.config.cache.max_bytes)
    : null;
  const warnings: string[] = [];
  const rawDocs: RawLoadedDoc[] = [];

  if (!input.config.enabled || input.config.sources.length === 0) {
    return {
      docs: [],
      inline_docs: [],
      on_demand_docs: [],
      total_inline_bytes: 0,
      total_bytes: 0,
      corpus_digest: sha256Hex('empty'),
      prompt_digest: sha256Hex('empty'),
      cache_dir: cacheDir,
      cache_stats: { hits: 0, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 },
      warnings: [],
    };
  }

  const normalizedSources: NormalizedSource[] = [];
  for (const entry of input.config.sources) {
    const src = normalizeSourceInput(entry, warnings);
    if (src) normalizedSources.push(src);
  }

  const treeCache: RepoTreeCache = new Map();
  let capHit = false;
  let i = 0;
  while (i < normalizedSources.length) {
    if (rawDocs.length >= input.config.max_docs) {
      capHit = true;
      break;
    }

    const src = normalizedSources[i]!;
    if (!isGlobSource(src)) {
      const batch: SingleNormalizedSource[] = [];
      while (i < normalizedSources.length && !isGlobSource(normalizedSources[i]!)) {
        batch.push(normalizedSources[i] as SingleNormalizedSource);
        i++;
      }
      const remaining = Math.max(0, input.config.max_docs - rawDocs.length);
      const batchRes = await collectWithConcurrency(
        batch,
        remaining,
        DEFAULT_FETCH_CONCURRENCY,
        (item) => loadSingleNormalizedSource(item, input, cache, warnings, treeCache),
      );
      rawDocs.push(...batchRes.docs);
      if (batchRes.capHit) {
        capHit = true;
        break;
      }
      continue;
    }

    i++;
    if (src.kind === 'repo-glob') {
      const matched = await listRepoGlobFiles(src.glob, input, warnings, treeCache);
      if (matched.length === 0) {
        warnings.push(`Reference glob '${src.glob}' matched 0 files.`);
        continue;
      }
      const remaining = Math.max(0, input.config.max_docs - rawDocs.length);
      const globRes = await collectWithConcurrency(
        matched,
        remaining,
        DEFAULT_FETCH_CONCURRENCY,
        (item) =>
          loadRepoFile(
            item.path,
            {
              mode: src.mode,
              ...(src.ttl_seconds !== undefined ? { ttl_seconds: src.ttl_seconds } : {}),
              ...(src.applies_to !== undefined ? { applies_to: src.applies_to } : {}),
            },
            input,
            cache,
            warnings,
            treeCache,
            item.blobSha,
          ),
      );
      rawDocs.push(...globRes.docs);
      if (globRes.capHit) {
        capHit = true;
        break;
      }
    } else if (src.kind === 'github') {
      const remaining = Math.max(0, input.config.max_docs - rawDocs.length);
      const ghRes = await loadGithubSource(src, input, cache, warnings, treeCache, remaining);
      rawDocs.push(...ghRes.docs);
      if (ghRes.capHit) {
        capHit = true;
        break;
      }
    }
  }

  if (capHit) {
    warnings.push(
      `Reference docs reached max_docs=${input.config.max_docs}; remaining files skipped.`,
    );
  }

  const uniqueDocs = deduplicateIds(rawDocs);
  const docs = allocatePlacements(
    uniqueDocs,
    input.config.max_inline_bytes,
    warnings,
    input.changedFiles,
  );
  const inline_docs = docs.filter((d) => d.placement === 'inline');
  const on_demand_docs = docs.filter((d) => d.placement === 'on_demand');
  const total_inline_bytes = inline_docs.reduce((s, d) => s + d.byte_length, 0);
  const total_bytes = docs.reduce((s, d) => s + d.byte_length, 0);

  const cache_stats = { hits: 0, revalidated: 0, misses: 0, stale_fallbacks: 0, uncached: 0 };
  for (const d of docs) {
    if (d.cache_status === 'hit') cache_stats.hits += 1;
    else if (d.cache_status === 'revalidated') cache_stats.revalidated += 1;
    else if (d.cache_status === 'miss') cache_stats.misses += 1;
    else if (d.cache_status === 'stale-fallback') cache_stats.stale_fallbacks += 1;
    else cache_stats.uncached += 1;
  }

  const digestInput = [...docs]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((d) => `${d.id}:${d.placement}:${d.content_sha256}`)
    .join('\n');
  const corpus_digest = sha256Hex(digestInput || 'empty');
  const prompt_digest = sha256Hex(renderInlineReferenceBlocks(inline_docs) || 'empty');

  return {
    docs,
    inline_docs,
    on_demand_docs,
    total_inline_bytes,
    total_bytes,
    corpus_digest,
    prompt_digest,
    cache_dir: cacheDir,
    cache_stats,
    warnings,
  };
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function repoTreeToOctokitShim(repoTree: RepoTreePort): Octokit {
  return {
    rest: {
      git: {
        getTree: async (params: {
          owner: string;
          repo: string;
          tree_sha: string;
          recursive?: string;
        }) => {
          const res = await repoTree.listTree({
            owner: params.owner,
            repo: params.repo,
            ref: params.tree_sha,
            recursive: params.recursive !== '0',
          });
          if (!res) {
            const err = new Error('Tree not found') as Error & { status?: number };
            err.status = 404;
            throw err;
          }
          return { data: { tree: res.entries, truncated: Boolean(res.truncated) } };
        },
      },
    },
    // `loadReferences()` only accesses `rest.git.getTree` on `input.octokit`
    // (when listing repo globs via `getRepoTreeWithMeta`); no other Octokit
    // namespaces are invoked on this parameter, so this partial shim satisfies
    // the full runtime surface until `loadReferences` accepts `RepoTreePort`.
  } as unknown as Octokit;
}

function remoteRepoToOctokitShim(remoteRepo: RemoteRepoContentPort): Octokit {
  return {
    rest: {
      git: {
        getTree: async (params: {
          owner: string;
          repo: string;
          tree_sha: string;
          recursive?: string;
        }) => {
          const res = await remoteRepo.getTree({
            owner: params.owner,
            repo: params.repo,
            ref: params.tree_sha,
            recursive: params.recursive !== '0',
          });
          if (!res) {
            const err = new Error('Tree not found') as Error & { status?: number };
            err.status = 404;
            throw err;
          }
          return { data: { tree: res.entries, truncated: Boolean(res.truncated) } };
        },
      },
      repos: {
        getContent: async (params: {
          owner: string;
          repo: string;
          path: string;
          ref?: string;
          headers?: Record<string, string>;
        }) => {
          const ifNoneMatch = getHeaderCaseInsensitive(params.headers, 'if-none-match');
          const ifModifiedSince = getHeaderCaseInsensitive(params.headers, 'if-modified-since');
          const res = await remoteRepo.getFileContent({
            owner: params.owner,
            repo: params.repo,
            path: params.path,
            ref: params.ref ?? 'HEAD',
            maxBytes: MAX_RAW_REMOTE_BYTES,
            ...(ifNoneMatch ? { ifNoneMatch } : {}),
            ...(ifModifiedSince ? { ifModifiedSince } : {}),
          });
          if (!res) {
            const err = new Error('Not found') as Error & { status?: number };
            err.status = 404;
            throw err;
          }
          if (res.notModified) {
            const err = new Error('Not modified') as Error & { status?: number };
            err.status = 304;
            throw err;
          }
          if (res.tooLarge) {
            // Return `encoding: 'none'` with oversized `size` so `loadGithubFile`
            // takes its size-limit warning path without calling `git.getBlob`.
            return {
              data: {
                type: 'file',
                encoding: 'none',
                content: '',
                size: res.size ?? MAX_RAW_REMOTE_BYTES + 1,
                sha: res.sha ?? '',
              },
              headers: {},
            };
          }
          const bytes = res.rawBytes ?? Buffer.from(res.content, 'utf-8');
          return {
            data: {
              type: 'file',
              encoding: 'base64',
              content: bytes.toString('base64'),
              sha: res.sha ?? '',
              size: res.size ?? bytes.length,
            },
            headers: {
              ...(res.etag ? { etag: res.etag } : {}),
              ...(res.lastModified ? { 'last-modified': res.lastModified } : {}),
            },
          };
        },
      },
    },
    // `loadReferences()` only accesses `rest.git.getTree` and
    // `rest.repos.getContent` on `input.githubOctokit`; `encoding: 'none'`
    // large-file blob reads via `rest.git.getBlob` are already handled inside
    // `RemoteRepoContentPort.getFileContent`. No other Octokit namespaces are
    // invoked on this parameter.
  } as unknown as Octokit;
}

/**
 * Outbound `ReferenceLoaderPort` adapter wrapping `loadReferences()`.
 * Bridges `RepoFileReaderPort`, `RepoTreePort`, and `RemoteRepoContentPort`
 * into `loadReferences()` so application code never touches `@octokit/rest`.
 */
export function createReferenceLoader(): ReferenceLoaderPort {
  return (input) =>
    loadReferences({
      config: input.config,
      ...(input.owner !== undefined ? { owner: input.owner } : {}),
      ...(input.repo !== undefined ? { repo: input.repo } : {}),
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      ...(input.workspaceDir !== undefined ? { workspaceDir: input.workspaceDir } : {}),
      ...(input.fileReader !== undefined ? { fileReader: input.fileReader } : {}),
      ...(input.repoTree !== undefined ? { octokit: repoTreeToOctokitShim(input.repoTree) } : {}),
      ...(input.remoteRepo === null
        ? { githubOctokit: null }
        : input.remoteRepo !== undefined
          ? { githubOctokit: remoteRepoToOctokitShim(input.remoteRepo) }
          : {}),
      ...(input.forceRefresh !== undefined ? { forceRefresh: input.forceRefresh } : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      ...(input.changedFiles !== undefined ? { changedFiles: input.changedFiles } : {}),
    });
}
