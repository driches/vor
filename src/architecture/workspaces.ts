/**
 * Pure monorepo and workspace manifest parsers for TS/JS (`package.json`,
 * `pnpm-workspace.yaml`), Dart (`pubspec.yaml`), and Python (`pyproject.toml`).
 *
 * Uses zero external subprocesses and zero new dependencies (`yaml` is already
 * in production dependencies). Both `loadWorkspaceResolveContext` (CLI/repo scan)
 * and `hydrateResolveContext` (PR HEAD scanner) share these helpers.
 */

import { posix } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { normalizePath } from './glob.js';

export interface WorkspaceNodePackage {
  name: string;
  /** Repo-relative POSIX directory containing this package (`''` for repo root). */
  dir: string;
  main?: string;
  exports?: Record<string, string[]>;
}

export interface PackageSubpathImports {
  /** Repo-relative POSIX directory containing the owning `package.json`. */
  dir: string;
  imports: Record<string, string[]>;
}

export interface ParsedPackageJson {
  name?: string;
  workspaces: string[];
  main?: string;
  exports?: Record<string, string[]>;
  imports?: Record<string, string[]>;
  declaredDependencies?: ReadonlySet<string>;
}

export interface PubspecPathDependency {
  name: string;
  /** Repo-relative POSIX directory of the local path dependency. */
  dir: string;
}

export interface PubspecInfo {
  name?: string;
  workspaceDirs: string[];
  pathDeps: PubspecPathDependency[];
}

const CONDITION_PRIORITY = [
  'source',
  'types',
  'import',
  'module',
  'default',
  'require',
  'node',
  'browser',
] as const;

function cleanRelSubpath(raw: string): string | undefined {
  const normalized = raw.replace(/\\/g, '/').trim().replace(/^\.\//, '');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../')
  ) {
    return undefined;
  }
  return normalized;
}

function cleanHashImportTarget(raw: string): string | undefined {
  const normalized = raw.replace(/\\/g, '/').trim();
  if (!normalized || normalized.startsWith('/')) return undefined;
  return normalized;
}

export function rebaseRepoRelativePath(baseDir: string, relTarget: string): string | undefined {
  const clean = relTarget.replace(/\\/g, '/').trim();
  if (!clean || clean.startsWith('/')) return undefined;
  const joined = baseDir ? posix.join(baseDir, clean) : posix.normalize(clean);
  const norm = normalizePath(joined);
  if (!norm || norm === '.') return '';
  if (norm === '..' || norm.startsWith('../')) return undefined;
  return norm;
}

function collectExportConditionTargets(
  val: unknown,
  out: string[],
  seen: Set<string>,
  requirePrefix: '.' | '#',
): void {
  if (typeof val === 'string') {
    const clean = requirePrefix === '#' ? cleanHashImportTarget(val) : cleanRelSubpath(val);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      collectExportConditionTargets(item, out, seen, requirePrefix);
    }
    return;
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const visited = new Set<string>();
    for (const key of CONDITION_PRIORITY) {
      if (Object.hasOwn(rec, key)) {
        visited.add(key);
        collectExportConditionTargets(rec[key], out, seen, requirePrefix);
      }
    }
    for (const [k, v] of Object.entries(rec)) {
      if (!visited.has(k)) {
        collectExportConditionTargets(v, out, seen, requirePrefix);
      }
    }
  }
}

function normalizeConditionTargetMap(
  rawMap: unknown,
  requirePrefix: '.' | '#',
): Record<string, string[]> | undefined {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return undefined;
  const rec = rawMap as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 0) return undefined;

  // `exports` can be shorthand (`"." : "./src/index.ts"` or direct condition object `{ import: "./..." }`).
  const isSubpathKeys = keys.some(
    (k) => k === '.' || k.startsWith(`${requirePrefix === '.' ? './' : '#'}`),
  );
  const result: Record<string, string[]> = {};

  if (!isSubpathKeys && requirePrefix === '.') {
    const targets: string[] = [];
    collectExportConditionTargets(rec, targets, new Set<string>(), requirePrefix);
    if (targets.length > 0) {
      result['.'] = targets;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }

  for (const [key, val] of Object.entries(rec)) {
    if (requirePrefix === '.' && key !== '.' && !key.startsWith('./')) continue;
    if (requirePrefix === '#' && !key.startsWith('#')) continue;
    const targets: string[] = [];
    collectExportConditionTargets(val, targets, new Set<string>(), requirePrefix);
    if (targets.length > 0) {
      result[key] = targets;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function parsePackageJsonInfo(raw: string): ParsedPackageJson | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined; // ignore malformed package.json during workspace discovery
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;

  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;

  const workspaces: string[] = [];
  if (Array.isArray(obj.workspaces)) {
    for (const w of obj.workspaces) {
      if (typeof w === 'string' && w.trim()) workspaces.push(w.trim());
    }
  } else if (
    obj.workspaces &&
    typeof obj.workspaces === 'object' &&
    Array.isArray((obj.workspaces as { packages?: unknown }).packages)
  ) {
    for (const w of (obj.workspaces as { packages: unknown[] }).packages) {
      if (typeof w === 'string' && w.trim()) workspaces.push(w.trim());
    }
  }

  let main: string | undefined;
  for (const field of ['source', 'module', 'main'] as const) {
    if (typeof obj[field] === 'string') {
      const clean = cleanRelSubpath(obj[field]);
      if (clean) {
        main = clean;
        break;
      }
    }
  }

  let exportsMap: Record<string, string[]> | undefined;
  if (typeof obj.exports === 'string') {
    const clean = cleanRelSubpath(obj.exports);
    if (clean) exportsMap = { '.': [clean] };
  } else {
    exportsMap = normalizeConditionTargetMap(obj.exports, '.');
  }

  const importsMap = normalizeConditionTargetMap(obj.imports, '#');

  const declaredDeps = new Set<string>();
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const) {
    const depObj = obj[field];
    if (depObj && typeof depObj === 'object' && !Array.isArray(depObj)) {
      for (const depName of Object.keys(depObj)) {
        if (depName.trim()) declaredDeps.add(depName.trim());
      }
    }
  }

  return {
    ...(name !== undefined ? { name } : {}),
    workspaces,
    ...(main !== undefined ? { main } : {}),
    ...(exportsMap !== undefined ? { exports: exportsMap } : {}),
    ...(importsMap !== undefined ? { imports: importsMap } : {}),
    ...(declaredDeps.size > 0 ? { declaredDependencies: declaredDeps } : {}),
  };
}

export function parsePnpmWorkspacePatterns(raw: string): string[] {
  try {
    const parsed: unknown = parseYaml(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const pkgs = (parsed as { packages?: unknown }).packages;
    if (!Array.isArray(pkgs)) return [];
    return pkgs
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  } catch {
    return []; // malformed pnpm-workspace.yaml falls back cleanly
  }
}

export function matchPackageSubpathPattern(
  subpathKey: string,
  patternMap: Record<string, string[]>,
): string[] {
  const exact = patternMap[subpathKey];
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (t: string): void => {
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  if (exact) {
    for (const t of exact) push(t);
  }

  const wildcardMatches: Array<{
    prefixLen: number;
    suffixLen: number;
    wildcard: string;
    targets: string[];
  }> = [];

  for (const [pattern, targets] of Object.entries(patternMap)) {
    const starIdx = pattern.indexOf('*');
    if (starIdx === -1 || pattern.indexOf('*', starIdx + 1) !== -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (
      subpathKey.length >= prefix.length + suffix.length &&
      subpathKey.startsWith(prefix) &&
      subpathKey.endsWith(suffix)
    ) {
      wildcardMatches.push({
        prefixLen: prefix.length,
        suffixLen: suffix.length,
        wildcard: subpathKey.slice(prefix.length, subpathKey.length - suffix.length),
        targets,
      });
    }
  }

  wildcardMatches.sort((a, b) => b.prefixLen - a.prefixLen || b.suffixLen - a.suffixLen);
  for (const m of wildcardMatches) {
    for (const target of m.targets) {
      push(target.replace(/\*/g, m.wildcard));
    }
  }

  return out;
}

function splitNodePackageSpecifier(specifier: string): { packageName: string; subpathKey: string } {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    if (parts.length < 2) return { packageName: specifier, subpathKey: '.' };
    const packageName = `${parts[0]}/${parts[1]}`;
    const rest = parts.slice(2).join('/');
    return { packageName, subpathKey: rest ? `./${rest}` : '.' };
  }
  const slash = specifier.indexOf('/');
  if (slash === -1) return { packageName: specifier, subpathKey: '.' };
  const packageName = specifier.slice(0, slash);
  const rest = specifier.slice(slash + 1);
  return { packageName, subpathKey: rest ? `./${rest}` : '.' };
}

function mirrorBuildToSourceCandidates(relPath: string): string[] {
  const candidates = [relPath];
  const noLeading = relPath.replace(/^\.\//, '');
  const distReplaced = noLeading.replace(/^(dist|build|out|lib)\//, 'src/');
  const strippedBuilt = noLeading.replace(/^(dist|build|out)\//, '');
  for (const variant of [distReplaced, strippedBuilt]) {
    if (variant !== noLeading) candidates.push(variant);
  }
  return candidates;
}

export function resolveNodeWorkspaceSpecifier(
  specifier: string,
  packages: ReadonlyMap<string, WorkspaceNodePackage>,
  existsFile: (repoRelPath: string) => boolean,
  resolveCandidate: (basePath: string) => string,
): string | undefined {
  const { packageName, subpathKey } = splitNodePackageSpecifier(specifier);
  const pkg = packages.get(packageName);
  if (!pkg) return undefined;

  const relTargets: string[] = [];
  if (pkg.exports) {
    relTargets.push(...matchPackageSubpathPattern(subpathKey, pkg.exports));
  }
  if (subpathKey === '.' && pkg.main) {
    relTargets.push(pkg.main);
  }
  if (subpathKey === '.') {
    relTargets.push('src/index', 'index');
  } else {
    const relSub = subpathKey.slice(2);
    relTargets.push(relSub, `src/${relSub}`);
  }

  const expandedTargets: string[] = [];
  for (const target of relTargets) {
    for (const variant of mirrorBuildToSourceCandidates(target)) {
      const joined = normalizePath(pkg.dir ? posix.join(pkg.dir, variant) : variant);
      if (joined && joined !== '..' && !joined.startsWith('../')) {
        expandedTargets.push(joined);
      }
    }
  }

  for (const joined of expandedTargets) {
    const resolved = resolveCandidate(joined);
    if (existsFile(resolved)) return resolved;
  }

  return expandedTargets[0];
}

export type HashImportResolution =
  | { kind: 'file'; path: string }
  | { kind: 'package'; specifier: string };

export function resolvePackageHashImport(
  specifier: string,
  pkgImports: PackageSubpathImports,
  existsFile: (repoRelPath: string) => boolean,
  resolveCandidate: (basePath: string) => string,
): HashImportResolution | undefined {
  const targets = matchPackageSubpathPattern(specifier, pkgImports.imports);
  if (targets.length === 0) return undefined;

  let fallback: HashImportResolution | undefined;
  for (const target of targets) {
    if (target.startsWith('#')) continue;
    if (target.startsWith('./') || target.startsWith('../')) {
      const joined = normalizePath(pkgImports.dir ? posix.join(pkgImports.dir, target) : target);
      if (!joined || joined === '..' || joined.startsWith('../')) continue;
      const resolved = resolveCandidate(joined);
      if (existsFile(resolved)) {
        return { kind: 'file', path: resolved };
      }
      fallback ??= { kind: 'file', path: resolved };
      continue;
    }
    // Bare target (e.g. `#db -> pg` or `@acme/infra`): route through package/workspace resolution.
    return { kind: 'package', specifier: target };
  }

  return fallback;
}

export function parsePubspecInfo(raw: string, pubspecDir = ''): PubspecInfo {
  const fallbackNameMatch = raw.match(/^[ \t]*name:[ \t]*['"]?([A-Za-z0-9_-]+)['"]?/m);
  try {
    const parsed: unknown = parseYaml(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ...(fallbackNameMatch?.[1] ? { name: fallbackNameMatch[1].trim() } : {}),
        workspaceDirs: [],
        pathDeps: [],
      };
    }
    const rec = parsed as Record<string, unknown>;
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : fallbackNameMatch?.[1]?.trim();

    const workspaceDirs: string[] = [];
    if (Array.isArray(rec.workspace)) {
      for (const entry of rec.workspace) {
        if (typeof entry !== 'string') continue;
        const rebased = rebaseRepoRelativePath(pubspecDir, entry);
        if (rebased !== undefined && !workspaceDirs.includes(rebased)) {
          workspaceDirs.push(rebased);
        }
      }
    }

    const pathDeps: PubspecPathDependency[] = [];
    const seenDeps = new Set<string>();
    for (const section of ['dependencies', 'dev_dependencies', 'dependency_overrides'] as const) {
      const map = rec[section];
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
      for (const [depName, depSpec] of Object.entries(map as Record<string, unknown>)) {
        if (!depSpec || typeof depSpec !== 'object' || Array.isArray(depSpec)) continue;
        const rawPath = (depSpec as { path?: unknown }).path;
        if (typeof rawPath !== 'string') continue;
        const rebased = rebaseRepoRelativePath(pubspecDir, rawPath);
        if (rebased !== undefined && !seenDeps.has(depName)) {
          seenDeps.add(depName);
          pathDeps.push({ name: depName, dir: rebased });
        }
      }
    }

    return {
      ...(name ? { name } : {}),
      workspaceDirs,
      pathDeps,
    };
  } catch {
    return {
      // Malformed YAML pubspec falls back cleanly to regex-based name lookup.
      ...(fallbackNameMatch?.[1] ? { name: fallbackNameMatch[1].trim() } : {}),
      workspaceDirs: [],
      pathDeps: [],
    };
  }
}

function unquoteTomlString(raw: string): string | undefined {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return undefined;
}

function parseTomlStringList(rawVal: string): string[] {
  const t = rawVal.trim();
  if (!t.startsWith('[') || !t.endsWith(']')) return [];
  const inner = t.slice(1, -1);
  const out: string[] = [];
  for (const m of inner.matchAll(/(['"])([^'"]+)\1/g)) {
    const val = m[2]?.trim();
    if (val) out.push(val);
  }
  return out;
}

/**
 * Extract normalized repo-relative Python module search roots from a
 * `pyproject.toml` file (supporting `setuptools`, `hatch`, and `poetry`).
 */
export function parsePyprojectRoots(raw: string, manifestDir = ''): string[] {
  const roots: string[] = [];
  const pushRoot = (rel: string): void => {
    const rebased = rebaseRepoRelativePath(manifestDir, rel);
    if (rebased !== undefined && !roots.includes(rebased)) {
      roots.push(rebased);
    }
  };

  let section = '';
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const noComment = lines[i]!.replace(/#.*$/, '').trim();
    if (!noComment) continue;

    if (noComment.startsWith('[') && !noComment.startsWith('[[')) {
      section = noComment.replace(/^\[+|\]+$/g, '').trim();
      continue;
    }

    let stmt = noComment;
    // Accumulate multiline `[...]` / `{...}` assignments so multi-line `where = [...]` or `packages = [...]` parse.
    if (stmt.includes('=')) {
      const openBrackets = (stmt.match(/\[/g)?.length ?? 0) - (stmt.match(/\]/g)?.length ?? 0);
      const openBraces = (stmt.match(/\{/g)?.length ?? 0) - (stmt.match(/\}/g)?.length ?? 0);
      let balance = openBrackets + openBraces;
      while (balance > 0 && i + 1 < lines.length) {
        i += 1;
        const nextLine = lines[i]!.replace(/#.*$/, '').trim();
        stmt += ` ${nextLine}`;
        balance +=
          (nextLine.match(/\[/g)?.length ?? 0) -
          (nextLine.match(/\]/g)?.length ?? 0) +
          (nextLine.match(/\{/g)?.length ?? 0) -
          (nextLine.match(/\}/g)?.length ?? 0);
      }
    }

    const eqIdx = stmt.indexOf('=');
    if (eqIdx === -1) continue;
    const key = stmt.slice(0, eqIdx).trim();
    const rawVal = stmt.slice(eqIdx + 1).trim();

    if (section === 'tool.setuptools.packages.find' && key === 'where') {
      for (const dir of parseTomlStringList(rawVal)) {
        pushRoot(dir);
      }
    } else if (section === 'tool.setuptools.package-dir' && (key === '""' || key === "''")) {
      const val = unquoteTomlString(rawVal);
      if (val !== undefined) pushRoot(val);
    } else if (section === 'tool.setuptools' && key === 'package-dir') {
      const m = rawVal.match(/["']{2}\s*=\s*(['"])([^'"]+)\1/);
      if (m?.[2]) pushRoot(m[2]);
    } else if (section === 'tool.hatch.build.targets.wheel' && key === 'packages') {
      for (const pkgPath of parseTomlStringList(rawVal)) {
        const clean = pkgPath.replace(/\\/g, '/').replace(/\/+$/, '');
        const slash = clean.lastIndexOf('/');
        // A bare package name like "mypackage" at repo root already resolves via root '';
        // only push '.' for nested subproject manifests (e.g. services/billing/pyproject.toml).
        if (slash !== -1) {
          pushRoot(clean.slice(0, slash));
        } else if (manifestDir) {
          pushRoot('.');
        }
      }
    } else if (section === 'tool.poetry' && key === 'packages') {
      for (const m of rawVal.matchAll(/\bfrom\s*=\s*(['"])([^'"]+)\1/g)) {
        if (m[2]) pushRoot(m[2]);
      }
    }
  }

  return roots;
}
