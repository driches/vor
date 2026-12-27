/**
 * Pure reference source normalization helpers shared across domain,
 * application, `adapters_in` (`vor refs`), and `adapters_out` (`loader.ts`).
 */

import type {
  ReferenceMode,
  ReferenceSourceInput,
  ReferenceSourceObject,
} from '../config/types.js';

export type NormalizedSource =
  | {
      kind: 'repo-file';
      path: string;
      id?: string;
      title?: string;
      mode: ReferenceMode;
      ttl_seconds?: number;
      applies_to?: string[];
    }
  | {
      kind: 'repo-glob';
      glob: string;
      id?: string;
      title?: string;
      mode: ReferenceMode;
      ttl_seconds?: number;
      applies_to?: string[];
    }
  | {
      kind: 'url';
      url: string;
      id?: string;
      title?: string;
      mode: ReferenceMode;
      ttl_seconds?: number;
      applies_to?: string[];
    }
  | {
      kind: 'github';
      owner: string;
      repo: string;
      path: string;
      ref: string;
      rawSpec: string;
      id?: string;
      title?: string;
      mode: ReferenceMode;
      ttl_seconds?: number;
      applies_to?: string[];
    };

export function hasGlobMeta(value: string): boolean {
  return value.includes('*') || value.includes('?') || value.includes('{');
}

export function parseGithubSpec(raw: string): {
  owner: string;
  repo: string;
  path: string;
  ref: string;
} | null {
  const cleaned = raw.startsWith('github:') ? raw.slice('github:'.length) : raw;
  const parts = cleaned.split('/');
  if (parts.length < 3 || !parts[0] || !parts[1]) return null;
  const owner = parts[0];
  const repo = parts[1];
  const rest = parts.slice(2).join('/');
  const lastAt = rest.lastIndexOf('@');
  if (lastAt > 0 && rest[lastAt - 1] !== '/' && lastAt < rest.length - 1) {
    const path = rest.slice(0, lastAt);
    const ref = rest.slice(lastAt + 1);
    if (path && ref && !ref.startsWith('/')) {
      return { owner, repo, path, ref };
    }
    return null;
  }
  return rest ? { owner, repo, path: rest, ref: 'HEAD' } : null;
}

export function normalizeSourceInput(
  entry: ReferenceSourceInput,
  warnings: string[],
): NormalizedSource | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed) return null;
    if (/^https?:\/\//i.test(trimmed)) {
      return { kind: 'url', url: trimmed, mode: 'auto' };
    }
    if (trimmed.startsWith('github:')) {
      const gh = parseGithubSpec(trimmed);
      if (!gh) {
        warnings.push(
          `Invalid GitHub reference source '${trimmed}'. Expected github:owner/repo/path[@ref].`,
        );
        return null;
      }
      return { kind: 'github', ...gh, rawSpec: trimmed, mode: 'auto' };
    }
    if (hasGlobMeta(trimmed)) {
      return { kind: 'repo-glob', glob: trimmed, mode: 'auto' };
    }
    return { kind: 'repo-file', path: trimmed, mode: 'auto' };
  }

  const obj: ReferenceSourceObject = entry;
  const mode: ReferenceMode = obj.mode ?? 'auto';
  const appliesTo =
    obj.applies_to === undefined
      ? undefined
      : Array.isArray(obj.applies_to)
        ? obj.applies_to
        : [obj.applies_to];
  const common = {
    ...(obj.id !== undefined ? { id: obj.id } : {}),
    ...(obj.title !== undefined ? { title: obj.title } : {}),
    mode,
    ...(obj.ttl_seconds !== undefined ? { ttl_seconds: obj.ttl_seconds } : {}),
    ...(appliesTo && appliesTo.length > 0 ? { applies_to: appliesTo } : {}),
  };

  if (obj.url) return { kind: 'url', url: obj.url, ...common };
  if (obj.github) {
    const gh = parseGithubSpec(obj.github);
    if (!gh) {
      warnings.push(
        `Invalid GitHub reference source '${obj.github}'. Expected owner/repo/path[@ref].`,
      );
      return null;
    }
    return {
      kind: 'github',
      ...gh,
      rawSpec: `github:${gh.owner}/${gh.repo}/${gh.path}@${gh.ref}`,
      ...common,
    };
  }
  if (obj.glob) return { kind: 'repo-glob', glob: obj.glob, ...common };
  if (obj.path) return { kind: 'repo-file', path: obj.path, ...common };

  warnings.push('Reference source object has none of path, glob, url, or github; skipping.');
  return null;
}
