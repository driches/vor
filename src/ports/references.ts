/**
 * Core-owned reference documentation & cache outbound ports.
 */

import type { ReferencesConfig } from '../config/types.js';
import type { DocumentSection } from '../references/text.js';
import type { RemoteRepoContentPort, RepoFileReaderPort, RepoTreePort } from './source-control.js';

export type ReferenceCacheStatus = 'hit' | 'revalidated' | 'miss' | 'stale-fallback' | 'uncached';

export interface LoadedReferenceDoc {
  id: string;
  title: string;
  source: string;
  kind: 'repo' | 'url' | 'github';
  placement: 'inline' | 'on_demand';
  content: string;
  byte_length: number;
  content_sha256: string;
  headings: string[];
  sections?: DocumentSection[];
  applies_to?: string[];
  truncated: boolean;
  cache_status: ReferenceCacheStatus;
}

export interface LoadedReferenceCorpus {
  docs: LoadedReferenceDoc[];
  inline_docs: LoadedReferenceDoc[];
  on_demand_docs: LoadedReferenceDoc[];
  total_inline_bytes: number;
  total_bytes: number;
  corpus_digest: string;
  prompt_digest?: string;
  cache_dir: string;
  cache_stats: {
    hits: number;
    revalidated: number;
    misses: number;
    stale_fallbacks: number;
    uncached: number;
  };
  warnings: string[];
}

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

export interface ReferenceCacheEntry {
  meta: ReferenceCacheMeta;
  content: string;
}

export type CacheLookupResult =
  | { status: 'hit'; meta: ReferenceCacheMeta; content: string }
  | { status: 'stale'; meta: ReferenceCacheMeta; content: string }
  | { status: 'miss' };

export interface ReferenceCachePruneOptions {
  nowMs?: number;
  stale?: boolean;
  maxAgeSeconds?: number;
  activeKeys?: ReadonlySet<string>;
  isActive?: (meta: ReferenceCacheMeta) => boolean;
  dryRun?: boolean;
}

export interface ReferenceCachePruneResult {
  removed_entries: number;
  removed_blobs: number;
  freed_bytes: number;
  removed_ids: string[];
}

export interface ReferenceCachePort {
  readonly cacheDir: string;
  get(key: string, nowMs?: number, ttlSecondsOverride?: number): CacheLookupResult;
  list(): ReferenceCacheMeta[];
  totalSizeBytes(): number;
  clear(id?: string): number;
  prune(options?: ReferenceCachePruneOptions): ReferenceCachePruneResult;
}

export interface LoadReferencesPortInput {
  config: ReferencesConfig;
  owner?: string;
  repo?: string;
  ref?: string;
  workspaceDir?: string;
  fileReader?: RepoFileReaderPort;
  repoTree?: RepoTreePort;
  remoteRepo?: RemoteRepoContentPort | null;
  forceRefresh?: boolean;
  nowMs?: number;
  changedFiles?: readonly string[];
}

export type ReferenceLoaderPort = (
  input: LoadReferencesPortInput,
) => Promise<LoadedReferenceCorpus>;
