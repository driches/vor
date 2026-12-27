/**
 * `vor refs` CLI command group — inspect, sync, view, and clear cached
 * reference documentation & engineering standards.
 */

import type { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { matchesGlob, normalizePath } from '../../architecture/glob.js';
import { isSafeRelativePath } from '../../util/path-safety.js';
import { DEFAULT_CONFIG } from '../../config/defaults.js';
import { loadConfigStrict } from '../../config/loader.js';
import type { ReferenceSourceInput, ReviewConfig } from '../../config/types.js';
import type {
  LoadedReferenceCorpus,
  ReferenceCacheMeta,
  ReferenceCachePort,
  ReferenceCachePruneResult,
  ReferenceLoaderPort,
} from '../../ports/references.js';
import type { LocalWorkspacePort } from '../../ports/runtime.js';
import type { RemoteRepoContentPort } from '../../ports/source-control.js';
import type { NormalizedSource } from '../../references/source.js';
import { normalizeSourceInput } from '../../references/source.js';
import { sha256Hex } from '../../util/hash.js';
import { color, out, status } from '../output.js';

function defaultCanonicalWorkspaceId(workspaceDir: string): string {
  return sha256Hex(resolve(workspaceDir)).slice(0, 32);
}

export interface RefsCommandDeps {
  workspace: LocalWorkspacePort;
  loadReferences: ReferenceLoaderPort;
  createReferenceCache: (
    cacheDir: string,
    maxBytes?: number,
  ) => ReferenceCachePort & {
    totalSizeBytes(): number;
    clear(id?: string): number;
  };
  resolveReferenceCacheDir: (configDir: string | undefined, workspaceDir: string) => string;
  canonicalWorkspaceId: (workspaceDir: string) => string;
  normalizeSourceInput: (
    entry: ReferenceSourceInput,
    defaults: string[],
  ) => NormalizedSource | null;
  createOptionalRemoteRepo: () => RemoteRepoContentPort | null;
}

type PruneCacheResult = ReferenceCachePruneResult;

function loadWorkspaceReviewConfigOrExit(ws: string, configPath: string): ReviewConfig {
  if (!isSafeRelativePath(ws, configPath)) {
    status(color('red', `Config path '${configPath}' escapes workspace root.`));
    process.exit(2);
  }
  let raw: string | null = null;
  try {
    raw = readFileSync(resolve(ws, configPath), 'utf-8');
  } catch {
    return DEFAULT_CONFIG; // missing .vor.yml uses defaults
  }
  try {
    return loadConfigStrict(raw);
  } catch (err) {
    status(color('red', `Invalid ${configPath}: ${(err as Error).message}`));
    process.exit(2);
  }
}

function formatAgeSeconds(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`;
  return `${(seconds / 86400).toFixed(1)}d`;
}

export function renderRefsSync(corpus: LoadedReferenceCorpus): string {
  const lines: string[] = [];
  lines.push(color('bold', 'VOR reference documentation sync'));
  lines.push(
    color('dim', `cache dir: ${corpus.cache_dir} · digest: ${corpus.corpus_digest.slice(0, 12)}`),
  );
  const estInlineTokens = Math.round(corpus.total_inline_bytes / 4);
  lines.push(
    `Loaded ${corpus.docs.length} doc(s) (${corpus.inline_docs.length} inline ~${estInlineTokens} est. tokens / ${corpus.total_inline_bytes} bytes, ${corpus.on_demand_docs.length} on-demand)`,
  );
  lines.push(
    color(
      'dim',
      `cache stats: ${corpus.cache_stats.hits} hit, ${corpus.cache_stats.revalidated} revalidated, ` +
        `${corpus.cache_stats.misses} fetched/written, ${corpus.cache_stats.stale_fallbacks} stale-fallback`,
    ),
  );

  if (corpus.docs.length === 0) {
    lines.push('');
    lines.push('No reference documents loaded.');
    return lines.join('\n');
  }

  for (const d of corpus.docs) {
    lines.push('');
    lines.push(
      `  ${color('bold', d.id)}  ${color('dim', `[${d.kind} · ${d.placement} · ${d.cache_status} · ${d.byte_length}B]`)}`,
    );
    lines.push(`    ${d.title} (${d.content_sha256.slice(0, 10)})`);
  }
  return lines.join('\n');
}

function hasGlobMeta(value: string): boolean {
  return value.includes('*') || value.includes('?') || value.includes('{');
}

function defaultUrlDocId(rawUrl: string): string | null {
  try {
    const u = new URL(rawUrl);
    return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return null;
  }
}

export function findContextIncludeOverlaps(cfg: ReviewConfig): string[] {
  const includes = cfg.context.include.map((p) => normalizePath(p));
  if (includes.length === 0) return [];
  const warnings: string[] = [];
  for (const entry of cfg.references.sources) {
    const src = normalizeSourceInput(entry, []);
    if (!src) continue;
    if (src.kind === 'repo-file') {
      const p = normalizePath(src.path);
      const hit = includes.find((inc) => inc === p || matchesGlob(p, inc));
      if (hit) {
        warnings.push(
          `Reference source '${p}' overlaps with context.include pattern '${hit}' (duplicate prompt tokens).`,
        );
      }
    } else if (src.kind === 'repo-glob') {
      const g = normalizePath(src.glob);
      const hit = includes.find((inc) => inc === g || matchesGlob(g, inc) || matchesGlob(inc, g));
      if (hit) {
        warnings.push(
          `Reference glob '${g}' overlaps with context.include pattern '${hit}' (duplicate prompt tokens).`,
        );
      }
    }
  }
  return warnings;
}

export function narrowSourcesForId(
  cfg: ReviewConfig,
  targetId: string,
): ReferenceSourceInput[] | null {
  const matching: ReferenceSourceInput[] = [];
  for (const entry of cfg.references.sources) {
    const src = normalizeSourceInput(entry, []);
    if (!src) continue;
    if (src.id === targetId) {
      matching.push(entry);
      continue;
    }
    if (src.kind === 'repo-file' && normalizePath(src.path) === targetId) {
      matching.push(entry);
    } else if (src.kind === 'repo-glob' && matchesGlob(targetId, normalizePath(src.glob))) {
      matching.push(entry);
    } else if (src.kind === 'url' && defaultUrlDocId(src.url) === targetId) {
      matching.push(entry);
    } else if (src.kind === 'github') {
      const prefix = `github:${src.owner}/${src.repo}/`;
      if (!hasGlobMeta(src.path) && `${prefix}${normalizePath(src.path)}` === targetId) {
        matching.push(entry);
      } else if (hasGlobMeta(src.path) && targetId.startsWith(prefix)) {
        const rel = targetId.slice(prefix.length);
        if (matchesGlob(rel, normalizePath(src.path))) {
          matching.push(entry);
        }
      }
    }
  }
  return matching.length > 0 ? matching : null;
}

function extractRepoKeyTail(key: string): string | null {
  if (!key.startsWith('repo:')) return null;
  const noBlob = key.includes(':blob:') ? key.slice(0, key.indexOf(':blob:')) : key;
  const wsIdx = noBlob.indexOf(':ws:');
  if (wsIdx >= 0) {
    const afterWs = noBlob.slice(wsIdx + ':ws:'.length);
    const colonIdx = afterWs.indexOf(':');
    return colonIdx >= 0 ? afterWs.slice(colonIdx + 1) : null;
  }
  const afterRepoPrefix = noBlob.slice('repo:'.length);
  const colonIdx = afterRepoPrefix.indexOf(':');
  return colonIdx >= 0 ? afterRepoPrefix.slice(colonIdx + 1) : null;
}

function repoKeyMatchesFile(key: string, configuredPath: string): boolean {
  const np = normalizePath(configuredPath);
  const tail = extractRepoKeyTail(key);
  if (tail === null) return false;
  return tail === np || tail.startsWith(`${np}@`);
}

function repoKeyMatchesGlob(key: string, configuredGlob: string, fallbackId: string): boolean {
  const ng = normalizePath(configuredGlob);
  const tail = extractRepoKeyTail(key);
  if (tail === null) return matchesGlob(fallbackId, ng);
  if (matchesGlob(tail, ng)) return true;
  const lastAt = tail.lastIndexOf('@');
  if (lastAt > 0 && tail[lastAt - 1] !== '/') {
    return matchesGlob(tail.slice(0, lastAt), ng);
  }
  return false;
}

export function buildActiveCacheMatcher(
  cfg: ReviewConfig,
  opts?: {
    workspaceDir?: string;
    sharedCache?: boolean;
    canonicalWorkspaceId?: (ws: string) => string;
  },
): (meta: ReferenceCacheMeta) => boolean {
  const wsSegment = opts?.workspaceDir
    ? `:ws:${(opts.canonicalWorkspaceId ?? defaultCanonicalWorkspaceId)(opts.workspaceDir)}:`
    : null;
  const normalized: NormalizedSource[] = [];
  for (const entry of cfg.references.sources) {
    const src = normalizeSourceInput(entry, []);
    if (src) normalized.push(src);
  }

  return (meta: ReferenceCacheMeta) => {
    if (wsSegment) {
      if (meta.key.includes(':ws:') && !meta.key.includes(wsSegment)) {
        // Owned by another workspace checkout; never prune as an orphan of this project.
        return true;
      }
      if (opts?.sharedCache && !meta.key.includes(wsSegment)) {
        // Unattributed remote/PR entry in a shared global cache; ownership cannot be established.
        return true;
      }
    }
    if (meta.kind === 'url') {
      return normalized.some((src) => {
        if (src.kind !== 'url') return false;
        try {
          return `url:${new URL(src.url).toString()}` === meta.key;
        } catch {
          return false;
        }
      });
    }
    if (meta.kind === 'github') {
      // Key shape: github:<owner>/<repo>@<ref>:<normPath>
      const rest = meta.key.startsWith('github:') ? meta.key.slice('github:'.length) : '';
      const atIdx = rest.indexOf('@');
      const colonIdx = atIdx >= 0 ? rest.indexOf(':', atIdx + 1) : -1;
      if (atIdx < 0 || colonIdx < 0) return false;
      const slug = rest.slice(0, atIdx);
      const ref = rest.slice(atIdx + 1, colonIdx);
      const path = rest.slice(colonIdx + 1);
      return normalized.some(
        (src) =>
          src.kind === 'github' &&
          `${src.owner}/${src.repo}` === slug &&
          src.ref === ref &&
          (normalizePath(src.path) === path ||
            (hasGlobMeta(src.path) && matchesGlob(path, normalizePath(src.path)))),
      );
    }
    return normalized.some((src) => {
      if (src.kind === 'repo-file') {
        return repoKeyMatchesFile(meta.key, src.path) || src.id === meta.source_id;
      }
      if (src.kind === 'repo-glob') {
        return repoKeyMatchesGlob(meta.key, src.glob, meta.source_id);
      }
      return false;
    });
  };
}

export function readCachedReferenceById(
  cache: ReferenceCachePort,
  id: string,
  nowMs: number = Date.now(),
  opts?: {
    workspaceDir?: string;
    config?: ReviewConfig;
    canonicalWorkspaceId?: (ws: string) => string;
  },
): { meta: ReferenceCacheMeta; content: string; status: 'hit' | 'stale' } | null {
  const wsSegment = opts?.workspaceDir
    ? `:ws:${(opts.canonicalWorkspaceId ?? defaultCanonicalWorkspaceId)(opts.workspaceDir)}:`
    : null;
  const isAllowedForWorkspace = (m: ReferenceCacheMeta): boolean => {
    if (m.key === id) return true;
    if (!wsSegment) return true;
    // Reject local workspace entries produced by a different checkout.
    if (m.key.includes(':ws:')) return m.key.includes(wsSegment);
    return true;
  };

  let candidates = cache
    .list()
    .filter((m) => (m.key === id || m.source_id === id) && isAllowedForWorkspace(m));

  if (opts?.config && candidates.length > 0) {
    const narrowed = narrowSourcesForId(opts.config, id);
    if (narrowed) {
      const normalized = narrowed
        .map((entry) => normalizeSourceInput(entry, []))
        .filter((s): s is NormalizedSource => s !== null);
      candidates = candidates.filter((m) => {
        if (m.key === id) return true;
        return normalized.some((src) => {
          if (src.kind === 'url') {
            try {
              return m.key === `url:${new URL(src.url).toString()}`;
            } catch {
              return false;
            }
          }
          if (src.kind === 'github') {
            const prefix = `github:${src.owner}/${src.repo}@${src.ref}:`;
            if (!m.key.startsWith(prefix)) return false;
            const path = m.key.slice(prefix.length);
            return hasGlobMeta(src.path)
              ? matchesGlob(path, normalizePath(src.path))
              : path === normalizePath(src.path);
          }
          if (src.kind === 'repo-file') {
            if (
              m.kind !== 'repo' ||
              (wsSegment && m.key.includes(':ws:') && !m.key.includes(wsSegment))
            ) {
              return false;
            }
            return repoKeyMatchesFile(m.key, src.path);
          }
          if (src.kind === 'repo-glob') {
            if (
              m.kind !== 'repo' ||
              (wsSegment && m.key.includes(':ws:') && !m.key.includes(wsSegment))
            ) {
              return false;
            }
            return repoKeyMatchesGlob(m.key, src.glob, m.source_id);
          }
          return false;
        });
      });
    } else if (opts.config.references.sources.length > 0) {
      // Unconfigured ID: only allow exact cache-key lookup to avoid cross-project ID collisions.
      candidates = candidates.filter((m) => m.key === id);
    }
  }

  // Prefer workspace-scoped entry over generic remote keys if multiple survive.
  const entry =
    (wsSegment ? candidates.find((m) => m.key.includes(wsSegment)) : undefined) ?? candidates[0];
  if (!entry) return null;
  const lookup = cache.get(entry.key, nowMs);
  if (lookup.status === 'miss') return null;
  return { meta: lookup.meta, content: lookup.content, status: lookup.status };
}

export function renderRefsPrune(
  result: PruneCacheResult & { cache_dir: string; dry_run: boolean },
): string {
  const prefix = result.dry_run ? '[dry-run] Would remove' : 'Removed';
  const lines = [
    color(
      'blue',
      `${prefix} ${result.removed_entries} cache entr${result.removed_entries === 1 ? 'y' : 'ies'} ` +
        `and ${result.removed_blobs} orphaned blob(s) (${result.freed_bytes}B freed) in ${result.cache_dir}.`,
    ),
  ];
  if (result.removed_ids.length > 0) {
    lines.push(color('dim', `  ids: ${result.removed_ids.join(', ')}`));
  }
  return lines.join('\n');
}

export function renderRefsStatus(info: {
  enabled: boolean;
  configured_sources: number;
  cache_dir: string;
  entries: ReferenceCacheMeta[];
  nowMs?: number;
  cache_bytes?: number;
  max_cache_bytes?: number;
  max_inline_bytes?: number;
  overlap_warnings?: string[];
}): string {
  const nowMs = info.nowMs ?? Date.now();
  const lines: string[] = [];
  lines.push(color('bold', 'VOR reference cache status'));
  lines.push(
    color(
      'dim',
      `enabled: ${info.enabled} · configured sources: ${info.configured_sources} · dir: ${info.cache_dir}`,
    ),
  );
  if (
    info.cache_bytes !== undefined &&
    info.max_cache_bytes !== undefined &&
    info.max_cache_bytes > 0
  ) {
    const pct = Math.round((info.cache_bytes / info.max_cache_bytes) * 100);
    lines.push(
      color('dim', `disk cache: ${info.cache_bytes}B / ${info.max_cache_bytes}B (${pct}%)`),
    );
  }
  if (info.max_inline_bytes !== undefined && info.max_inline_bytes > 0 && info.entries.length > 0) {
    const totalDocBytes = info.entries.reduce((acc, e) => acc + e.byte_length, 0);
    const pct = Math.round((totalDocBytes / info.max_inline_bytes) * 100);
    const overflowNote =
      totalDocBytes > info.max_inline_bytes
        ? ' — exceeds max_inline_bytes; excess auto docs spill to on-demand'
        : '';
    lines.push(
      color(
        'dim',
        `inline budget: ${totalDocBytes}B / ${info.max_inline_bytes}B (${pct}%)${overflowNote}`,
      ),
    );
  }
  for (const w of info.overlap_warnings ?? []) {
    lines.push(color('yellow', `Warning: ${w}`));
  }

  if (info.entries.length === 0) {
    lines.push('');
    lines.push('Reference cache is empty.');
    return lines.join('\n');
  }

  for (const e of info.entries) {
    const ageSec = Math.max(0, (nowMs - Date.parse(e.fetched_at)) / 1000);
    const fresh = ageSec < e.ttl_seconds;
    const stateLabel = fresh ? color('blue', 'fresh') : color('yellow', 'stale');
    const etagNote = e.etag ? ' · etag' : '';
    const estTokens = Math.round(e.byte_length / 4);
    lines.push('');
    lines.push(
      `  ${stateLabel}  ${color('bold', e.source_id)}  ${color('dim', `[${e.kind} · ${e.byte_length}B · ~${estTokens} tok · age ${formatAgeSeconds(ageSec)} / ttl ${formatAgeSeconds(e.ttl_seconds)}${etagNote}]`)}`,
    );
    lines.push(color('dim', `    ${e.key} (${e.content_sha256.slice(0, 10)})`));
  }
  return lines.join('\n');
}

export function registerRefs(program: Command, deps: RefsCommandDeps): void {
  const resolveWorkspace = () => deps.workspace.repoRoot(process.cwd());
  const refs = program
    .command('refs')
    .description(
      'Manage reference documentation and standards (sync, cache status, show, prune, clear)',
    );

  refs
    .command('sync')
    .description('Load configured reference documentation sources and populate the disk cache')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--refresh', 'Bypass fresh TTLs and re-fetch/revalidate all sources')
    .option('--json', 'Emit JSON result to stdout')
    .action(async (flags: { config: string; refresh?: boolean; json?: boolean }) => {
      const ws = resolveWorkspace();
      const cfg = loadWorkspaceReviewConfigOrExit(ws, flags.config);

      if (!cfg.references.enabled || cfg.references.sources.length === 0) {
        const empty = await deps.loadReferences({ config: cfg.references, workspaceDir: ws });
        if (flags.json) {
          out(JSON.stringify(empty, null, 2));
        } else {
          status(
            'Reference documentation is not enabled or has no sources configured in .vor.yml (`references.enabled: true`).',
          );
        }
        return;
      }

      const remoteRepo = deps.createOptionalRemoteRepo();
      const corpus = await deps.loadReferences({
        config: cfg.references,
        workspaceDir: ws,
        remoteRepo: remoteRepo ?? null,
        forceRefresh: Boolean(flags.refresh),
      });

      for (const w of corpus.warnings) {
        status(color('yellow', `Warning: ${w}`));
      }

      if (flags.json) {
        out(JSON.stringify(corpus, null, 2));
      } else {
        out(renderRefsSync(corpus));
      }
    });

  refs
    .command('status')
    .description('Show reference cache directory and cached entries')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--json', 'Emit JSON result to stdout')
    .action((flags: { config: string; json?: boolean }) => {
      const ws = resolveWorkspace();
      const cfg = loadWorkspaceReviewConfigOrExit(ws, flags.config);
      const cacheDir = deps.resolveReferenceCacheDir(cfg.references.cache.dir, ws);
      const cache = deps.createReferenceCache(cacheDir, cfg.references.cache.max_bytes);
      const entries = cache.list();
      const cacheBytes = cache.totalSizeBytes();
      const overlapWarnings = findContextIncludeOverlaps(cfg);
      const nowMs = Date.now();

      if (flags.json) {
        out(
          JSON.stringify(
            {
              enabled: cfg.references.enabled,
              configured_sources: cfg.references.sources.length,
              cache_dir: cacheDir,
              cache_bytes: cacheBytes,
              max_cache_bytes: cfg.references.cache.max_bytes,
              max_inline_bytes: cfg.references.max_inline_bytes,
              overlap_warnings: overlapWarnings,
              entries: entries.map((e) => {
                const ageSeconds = Math.max(
                  0,
                  Math.round((nowMs - Date.parse(e.fetched_at)) / 1000),
                );
                return {
                  ...e,
                  estimated_tokens: Math.round(e.byte_length / 4),
                  age_seconds: ageSeconds,
                  fresh: ageSeconds < e.ttl_seconds,
                };
              }),
            },
            null,
            2,
          ),
        );
      } else {
        out(
          renderRefsStatus({
            enabled: cfg.references.enabled,
            configured_sources: cfg.references.sources.length,
            cache_dir: cacheDir,
            entries,
            nowMs,
            cache_bytes: cacheBytes,
            max_cache_bytes: cfg.references.cache.max_bytes,
            max_inline_bytes: cfg.references.max_inline_bytes,
            overlap_warnings: overlapWarnings,
          }),
        );
      }
    });

  refs
    .command('show <id>')
    .description('Print the normalized content of a configured reference document')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--cached', 'Read directly from disk cache without fetching remote sources')
    .action(async (id: string, flags: { config: string; cached?: boolean }) => {
      const ws = resolveWorkspace();
      const cfg = loadWorkspaceReviewConfigOrExit(ws, flags.config);

      if (flags.cached) {
        const cacheDir = deps.resolveReferenceCacheDir(cfg.references.cache.dir, ws);
        const cached = readCachedReferenceById(
          deps.createReferenceCache(cacheDir, cfg.references.cache.max_bytes),
          id,
          Date.now(),
          { workspaceDir: ws, config: cfg, canonicalWorkspaceId: deps.canonicalWorkspaceId },
        );
        if (!cached) {
          status(color('red', `Reference doc '${id}' not found in disk cache (${cacheDir}).`));
          process.exit(1);
        }
        if (cached.status === 'stale') {
          status(
            color('yellow', `Warning: cached entry '${id}' is past TTL; showing stale content.`),
          );
        }
        out(cached.content);
        return;
      }

      const remoteRepo = deps.createOptionalRemoteRepo();
      const narrowed = narrowSourcesForId(cfg, id);
      const effectiveRefConfig = narrowed
        ? { ...cfg.references, enabled: true, sources: narrowed }
        : cfg.references;
      const corpus = await deps.loadReferences({
        config: effectiveRefConfig,
        workspaceDir: ws,
        remoteRepo: remoteRepo ?? null,
      });

      const doc = corpus.docs.find((d) => d.id === id);
      if (!doc) {
        const available = corpus.docs.map((d) => d.id).join(', ') || '(none)';
        status(color('red', `Reference doc '${id}' not found. Available: ${available}`));
        process.exit(1);
      }
      out(doc.content);
    });

  refs
    .command('prune')
    .description('Remove stale or orphaned entries and orphaned blobs from the disk cache')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--stale', 'Remove cached entries whose TTL has expired')
    .option('--orphans', 'Remove cached entries no longer present in .vor.yml references.sources')
    .option('--max-age <seconds>', 'Remove entries older than N seconds')
    .option('--dry-run', 'Report entries that would be pruned without deleting them')
    .option('--json', 'Emit JSON result to stdout')
    .action(
      (flags: {
        config: string;
        stale?: boolean;
        orphans?: boolean;
        maxAge?: string;
        dryRun?: boolean;
        json?: boolean;
      }) => {
        const ws = resolveWorkspace();
        const cfg = loadWorkspaceReviewConfigOrExit(ws, flags.config);
        const cacheDir = deps.resolveReferenceCacheDir(cfg.references.cache.dir, ws);
        const cache = deps.createReferenceCache(cacheDir, cfg.references.cache.max_bytes);
        let parsedMaxAge: number | undefined;
        if (flags.maxAge !== undefined) {
          const n = Number(flags.maxAge);
          if (!Number.isFinite(n) || n < 0) {
            status(
              color(
                'red',
                `Invalid --max-age value '${flags.maxAge}'; expected non-negative number.`,
              ),
            );
            process.exit(2);
          }
          parsedMaxAge = n;
        }
        const staleFlag =
          flags.stale ?? (flags.orphans || parsedMaxAge !== undefined ? false : true);
        const relCache = relative(resolve(ws), resolve(cacheDir));
        const cacheInsideWs =
          relCache !== '' && !relCache.startsWith('..') && !isAbsolute(relCache);
        const res = cache.prune({
          stale: staleFlag,
          ...(parsedMaxAge !== undefined ? { maxAgeSeconds: parsedMaxAge } : {}),
          ...(flags.orphans
            ? {
                isActive: buildActiveCacheMatcher(cfg, {
                  workspaceDir: ws,
                  sharedCache: !cacheInsideWs,
                }),
              }
            : {}),
          dryRun: Boolean(flags.dryRun),
        });
        const payload = { ...res, cache_dir: cacheDir, dry_run: Boolean(flags.dryRun) };
        if (flags.json) {
          out(JSON.stringify(payload, null, 2));
        } else {
          out(renderRefsPrune(payload));
        }
      },
    );

  refs
    .command('clear')
    .description('Clear cached reference documentation entries on disk')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--id <id>', 'Remove only the cached entry matching this document ID or key')
    .action((flags: { config: string; id?: string }) => {
      const ws = resolveWorkspace();
      const cfg = loadWorkspaceReviewConfigOrExit(ws, flags.config);
      const cacheDir = deps.resolveReferenceCacheDir(cfg.references.cache.dir, ws);
      const removed = deps.createReferenceCache(cacheDir).clear(flags.id);
      status(
        color(
          'blue',
          `Removed ${removed} cached reference entr${removed === 1 ? 'y' : 'ies'} from ${cacheDir}.`,
        ),
      );
    });
}
