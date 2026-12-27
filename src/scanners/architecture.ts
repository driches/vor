/**
 * Concrete `Scanner` for deterministic software architecture boundary
 * enforcement on PR-added lines.
 *
 * Mirrors the other custom scanners (`debris.ts`, `migration-safety.ts`):
 *   - Runs at zero LLM cost in parallel with the agent.
 *   - Evaluates only PR-added lines (`file.added_lines`) so pre-existing
 *     violations in untouched lines do not pollute unrelated PRs.
 *   - Honors `.vor/security-ignore.yml` suppressions (`file` + `rule`).
 *   - Never throws; per-file failures become non-fatal `ScanError` entries.
 */

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { posix, resolve } from 'node:path';
import { classifyLayer, evaluateFileArchitecture } from '../architecture/evaluator.js';
import {
  extractContext,
  isTestFile,
  matchesAnyGlob,
  matchesGlob,
  normalizePath,
} from '../architecture/glob.js';
import {
  buildCSharpNamespaceMap,
  detectArchLanguage,
  extractCSharpNamespace,
  extractImports,
  extractKotlinDeclarations,
  extractNpmPackageName,
  extractTsConfigExtends,
  extractTsConfigReferences,
  findJvmPackageDirsInTree,
  findJvmSourceRoot,
  hasExplicitTsConfigPathMatch,
  listAncestorDirs,
  listTsConfigAliasCandidates,
  parseCargoManifest,
  parseGoModModule,
  parseGoModReplaces,
  parseGoWork,
  parseTsConfigContent,
  resolveImport,
  resolveTsConfigForFile,
  type ArchLanguage,
  type CargoManifestInfo,
  type GoReplaceEntry,
  type GoWorkInfo,
  type TsConfigPaths,
  type WorkspaceResolveContext,
} from '../architecture/imports.js';
import {
  parsePackageJsonInfo,
  parsePnpmWorkspacePatterns,
  parsePubspecInfo,
  parsePyprojectRoots,
  type PackageSubpathImports,
  type PubspecInfo,
  type WorkspaceNodePackage,
} from '../architecture/workspaces.js';
import type { ResolvedArchitectureSpec } from '../architecture/presets.js';
import {
  DEFAULT_BASELINE_FILE,
  isSafeRelativePath,
  loadArchBaseline,
  parseArchBaselineContent,
} from '../architecture/loader.js';
import type { ChangedFile, ScannerId } from '../types.js';
import { logger as defaultLogger } from '../util/logger.js';
import { expiredIgnoreNotice } from './ignore-list.js';
import {
  emptyResult,
  type ScanError,
  type ScanFinding,
  type ScanResult,
  type Scanner,
  type ScannerDeps,
} from './types.js';

const SCANNER_ID: ScannerId = 'architecture';
const MAX_GO_WORKSPACE_MODULES = 64;
const MAX_WORKSPACE_MANIFESTS = 64;
const MAX_API_CONCURRENCY = 6;
const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));

export type Logger = Pick<typeof defaultLogger, 'debug' | 'notice' | 'warn'>;

export interface ArchitectureScannerOptions {
  logger?: Logger;
}

interface ScanCounters {
  networkCalls: number;
  cacheHits: number;
}

interface ProbeBudget {
  remaining: number;
  exhaustedWarned: boolean;
}

function consumeProbeBudget(budget: ProbeBudget, log: Logger, context: string): boolean {
  if (budget.remaining <= 0) {
    if (!budget.exhaustedWarned) {
      budget.exhaustedWarned = true;
      void log.warn(
        `architecture: remote file probe budget (64) exhausted during ${context}; remaining imports fall back to checkout/specifier inference.`,
      );
    }
    return false;
  }
  budget.remaining -= 1;
  return true;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0 || signal.aborted) return;
  let nextIdx = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (!signal.aborted) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      await worker(items[idx]!);
    }
  });
  await Promise.all(runners);
}

function reconstructFromHeadLines(file: ChangedFile): string {
  if (file.head_line_text.size === 0) return '';
  let maxLine = 0;
  for (const ln of file.head_line_text.keys()) {
    if (ln > maxLine) maxLine = ln;
  }
  const lines = new Array<string>(maxLine).fill('');
  for (const [ln, text] of file.head_line_text) {
    if (ln >= 1) lines[ln - 1] = text;
  }
  // Padding absent lines with '' preserves exact 1-based line numbers for diff lines,
  // though context outside hunks is unavailable; callers prefer remote API and disk reads above this fallback.
  return lines.join('\n');
}

async function readHeadFileContent(
  deps: ScannerDeps,
  file: ChangedFile,
  counters: ScanCounters,
  log: Logger,
): Promise<string> {
  try {
    counters.networkCalls += 1;
    const remote = await deps.fileReader.read({
      owner: deps.owner,
      repo: deps.repo,
      path: file.path,
      ref: deps.head_sha,
    });
    if (remote !== null) return remote;
  } catch {
    // Fall back to workspace disk or diff hunk lines below.
  }

  if (deps.workspaceDir) {
    try {
      return readFileSync(resolve(deps.workspaceDir, file.path), 'utf-8');
    } catch {
      // File may not exist in workspace during API-only reviews.
    }
  }

  if (file.head_line_text.size > 0) {
    void log.warn(
      `architecture: unavailable PR HEAD content for ${file.path}; falling back to diff hunk lines (multi-line imports/comments outside hunks may be missed).`,
    );
  }
  return reconstructFromHeadLines(file);
}

type MetadataReadResult =
  | { status: 'found'; content: string }
  | { status: 'absent' }
  | { status: 'error' };

async function readMetadataFile(
  deps: ScannerDeps,
  path: string,
  counters: ScanCounters,
  headTree: ReadonlySet<string> | null,
  removedFiles: ReadonlySet<string>,
): Promise<MetadataReadResult> {
  const norm = normalizePath(path);
  if (removedFiles.has(norm) || (headTree !== null && !headTree.has(norm))) {
    return { status: 'absent' };
  }
  try {
    counters.networkCalls += 1;
    const raw = await deps.fileReader.read({
      owner: deps.owner,
      repo: deps.repo,
      path: norm,
      ref: deps.head_sha,
    });
    return raw !== null ? { status: 'found', content: raw } : { status: 'absent' };
  } catch {
    return { status: 'error' }; // transient error allows checkout fallback in caller
  }
}

async function hydrateTsConfigFromHead(
  deps: ScannerDeps,
  headRaw: string,
  counters: ScanCounters,
  headTree: ReadonlySet<string> | null,
  removedFiles: ReadonlySet<string>,
  configDir = '',
): Promise<ReturnType<typeof parseTsConfigContent>> {
  const preloaded = new Map<string, string | null>();

  // Pre-fetch up to 5 relative `extends` and solution `references` hops from
  // PR HEAD (falling back to local checkout only on transient read errors) so
  // synchronous `parseTsConfigContent` resolves monorepo aliases and `${configDir}` cleanly.
  const queue: Array<{ raw: string; dir: string; depth: number }> = [
    { raw: headRaw, dir: configDir, depth: 0 },
  ];
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (item.depth >= 5) continue;
    const hops = [...extractTsConfigExtends(item.raw), ...extractTsConfigReferences(item.raw)];
    for (const hopPath of hops) {
      const joined = normalizePath(
        item.dir && item.dir !== '.' ? posix.join(item.dir, hopPath) : hopPath,
      );
      if (!joined || joined === '..' || joined.startsWith('../')) {
        continue;
      }
      const candidates = joined.endsWith('.json')
        ? [joined]
        : [joined, `${joined}.json`, joined === '.' ? 'tsconfig.json' : `${joined}/tsconfig.json`];
      if (candidates.every((c) => preloaded.has(c))) continue;
      let foundRaw: string | null = null;
      let foundPath = joined;
      for (const candidate of candidates) {
        let rawCandidate: string | null = null;
        if (preloaded.has(candidate)) {
          rawCandidate = preloaded.get(candidate) ?? null;
        } else {
          const readRes = await readMetadataFile(deps, candidate, counters, headTree, removedFiles);
          if (readRes.status === 'found') {
            rawCandidate = readRes.content;
          } else if (readRes.status === 'error' && deps.workspaceDir) {
            try {
              rawCandidate = readFileSync(resolve(deps.workspaceDir, candidate), 'utf-8');
            } catch {
              rawCandidate = null; // extended tsconfig missing locally too
            }
          }
          preloaded.set(candidate, rawCandidate);
        }
        if (rawCandidate !== null) {
          foundRaw = rawCandidate;
          foundPath = candidate;
          break;
        }
      }
      if (foundRaw) {
        const nextDir = posix.dirname(foundPath);
        queue.push({ raw: foundRaw, dir: nextDir === '.' ? '' : nextDir, depth: item.depth + 1 });
      }
    }
  }

  return parseTsConfigContent(
    headRaw,
    (relPath) => {
      const norm = normalizePath(relPath);
      if (preloaded.has(norm)) return preloaded.get(norm) ?? null;
      if (removedFiles.has(norm) || (headTree !== null && !headTree.has(norm))) {
        return null;
      }
      if (deps.workspaceDir) {
        try {
          return readFileSync(resolve(deps.workspaceDir, norm), 'utf-8');
        } catch {
          return null; // optional extended tsconfig missing on disk
        }
      }
      return null;
    },
    0,
    configDir,
  );
}

async function fetchHeadTreeFiles(
  deps: ScannerDeps,
  counters: ScanCounters,
  log: Logger,
): Promise<Set<string> | null> {
  if (!deps.repoTree || deps.signal.aborted) {
    return null;
  }
  try {
    counters.networkCalls += 1;
    const res = await deps.repoTree.listTree({
      owner: deps.owner,
      repo: deps.repo,
      ref: deps.head_sha,
      recursive: true,
      signal: deps.signal,
    });
    if (!res) {
      return null;
    }
    if (res.truncated) {
      void log.warn(
        'architecture: git.getTree response was truncated by GitHub; falling back to local checkout / bounded remote candidate probes.',
      );
      return null;
    }
    const files = new Set<string>();
    for (const entry of res.entries) {
      if (entry.type === 'blob' && entry.path) {
        const norm = normalizePath(entry.path);
        if (norm) files.add(norm);
      }
    }
    return files;
  } catch {
    void log.debug('architecture: repoTree.listTree failed; falling back to local checkout.');
    return null;
  }
}

async function probeHeadAliasTargets(
  deps: ScannerDeps,
  filePath: string,
  content: string,
  onlyLines: ReadonlySet<number> | undefined,
  resolveCtx: WorkspaceResolveContext,
  probeCache: Map<string, boolean>,
  probeBudget: ProbeBudget,
  counters: ScanCounters,
  log: Logger,
): Promise<void> {
  if (resolveCtx.knownFiles) return;
  const lang = detectArchLanguage(filePath);
  if (lang !== 'typescript' && lang !== 'javascript') return;
  const tsconfig = resolveTsConfigForFile(filePath, resolveCtx);
  if (!tsconfig) return;

  const { imports } = extractImports(filePath, content);
  const relevant = imports.filter(
    (imp) =>
      (!onlyLines || onlyLines.has(imp.line)) &&
      !imp.specifier.startsWith('./') &&
      !imp.specifier.startsWith('../') &&
      !imp.specifier.startsWith('node:'),
  );
  if (relevant.length === 0) return;

  const mutableExtra = resolveCtx.extraFiles ? new Set(resolveCtx.extraFiles) : new Set<string>();
  let extraUpdated = false;

  for (const imp of relevant) {
    if (resolveImport(imp, filePath, resolveCtx).resolvedPath) continue;
    // When no explicit `tsconfig.paths` pattern matches `imp.specifier`, avoid wasting
    // remote `baseUrl` probes on Node.js builtins or external dependencies declared in
    // `package.json` (unless it is also a workspace package name).
    if (!hasExplicitTsConfigPathMatch(imp.specifier, tsconfig)) {
      const pkgName = extractNpmPackageName(imp.specifier);
      const isWorkspacePkg = resolveCtx.nodeWorkspacePackages?.has(pkgName) ?? false;
      if (
        !isWorkspacePkg &&
        (NODE_BUILTINS.has(pkgName) || resolveCtx.declaredNpmPackages?.has(pkgName))
      ) {
        continue;
      }
    }
    const candidates = listTsConfigAliasCandidates(imp.specifier, tsconfig);
    for (const candidate of candidates) {
      if (deps.signal.aborted) break;
      let exists = probeCache.get(candidate);
      if (exists === undefined) {
        if (!consumeProbeBudget(probeBudget, log, 'TypeScript alias resolution')) break;
        counters.networkCalls += 1;
        try {
          const hit = await deps.fileReader.read({
            owner: deps.owner,
            repo: deps.repo,
            path: candidate,
            ref: deps.head_sha,
          });
          exists = hit !== null;
        } catch {
          exists = false; // treat transient probe error as absent
        }
        probeCache.set(candidate, exists);
      } else {
        counters.cacheHits += 1;
      }
      if (exists) {
        mutableExtra.add(candidate);
        resolveCtx.extraFiles = mutableExtra;
        extraUpdated = true;
        break;
      }
    }
    if (probeBudget.remaining <= 0 || deps.signal.aborted) break;
  }

  if (extraUpdated) {
    resolveCtx.extraFiles = mutableExtra;
  }
}

function hasKotlinSymbolMatch(symbols: ReadonlyMap<string, string>, cleanSpec: string): boolean {
  if (symbols.has(cleanSpec)) return true;
  let prefix = cleanSpec;
  while (prefix.includes('.')) {
    prefix = prefix.slice(0, prefix.lastIndexOf('.'));
    if (symbols.has(prefix)) return true;
  }
  return false;
}

async function probeHeadKotlinSymbols(
  deps: ScannerDeps,
  filePath: string,
  content: string,
  onlyLines: ReadonlySet<number> | undefined,
  resolveCtx: WorkspaceResolveContext,
  indexedKotlinFiles: Set<string>,
  probeBudget: ProbeBudget,
  counters: ScanCounters,
  log: Logger,
): Promise<void> {
  if (detectArchLanguage(filePath) !== 'kotlin') return;
  if (probeBudget.remaining <= 0 || deps.signal.aborted) return;

  const normSource = normalizePath(filePath);
  const { imports, meta } = extractImports(normSource, content);
  const relevant = imports.filter(
    (imp) => (!onlyLines || onlyLines.has(imp.line)) && !imp.specifier.endsWith('.*'),
  );
  if (relevant.length === 0) return;

  const sourceRoot = findJvmSourceRoot(normSource, meta.declaredPackage);
  const prefix = sourceRoot ? `${sourceRoot}/` : '';

  const mutableSymbols = resolveCtx.kotlinSymbols
    ? new Map(resolveCtx.kotlinSymbols)
    : new Map<string, string>();
  const targetDirs = new Set<string>();
  const pendingSpecs: string[] = [];

  const fileSets: Array<ReadonlySet<string>> = [];
  if (resolveCtx.knownFiles) fileSets.push(resolveCtx.knownFiles);
  if (resolveCtx.extraFiles) fileSets.push(resolveCtx.extraFiles);

  const hasExactFile = (spec: string): boolean => {
    const specPath = spec.replace(/\./g, '/');
    for (const ext of ['kt', 'kts', 'java']) {
      const candidate = `${prefix}${specPath}.${ext}`;
      if (fileSets.some((s) => s.has(candidate))) return true;
    }
    return false;
  };

  for (const imp of relevant) {
    if (hasKotlinSymbolMatch(mutableSymbols, imp.specifier)) continue;
    if (hasExactFile(imp.specifier)) continue;
    pendingSpecs.push(imp.specifier);

    const segs = imp.specifier.split('.');
    if (segs.length >= 2) {
      const parentPkgPath = segs.slice(0, -1).join('/');
      const parentDir = normalizePath(`${prefix}${parentPkgPath}`);
      if (parentDir) targetDirs.add(parentDir);
      for (const dir of findJvmPackageDirsInTree(parentPkgPath, resolveCtx)) {
        targetDirs.add(dir);
      }
    }
    if (segs.length >= 3) {
      const grandPkgPath = segs.slice(0, -2).join('/');
      const grandDir = normalizePath(`${prefix}${grandPkgPath}`);
      if (grandDir) targetDirs.add(grandDir);
      for (const dir of findJvmPackageDirsInTree(grandPkgPath, resolveCtx)) {
        targetDirs.add(dir);
      }
    }
  }
  if (targetDirs.size === 0 || pendingSpecs.length === 0) return;

  const directChildren: string[] = [];
  const nestedChildren: string[] = [];
  const seenCandidates = new Set<string>();
  const addCandidate = (cand: string, isDirect: boolean): void => {
    if (indexedKotlinFiles.has(cand) || seenCandidates.has(cand)) return;
    seenCandidates.add(cand);
    if (isDirect) directChildren.push(cand);
    else nestedChildren.push(cand);
  };

  if (fileSets.length > 0) {
    const dirList = [...targetDirs];
    for (const set of fileSets) {
      for (const f of set) {
        if (!/\.(?:kt|kts)$/i.test(f)) continue;
        for (const dir of dirList) {
          const slash = `${dir}/`;
          if (!f.startsWith(slash)) continue;
          const rest = f.slice(slash.length);
          addCandidate(f, !rest.includes('/'));
          break;
        }
      }
    }
  }

  // Fallback when `git.getTree` is absent or truncated: probe standard public entrypoint files.
  if (!resolveCtx.knownFiles) {
    for (const dir of targetDirs) {
      addCandidate(`${dir}/index.kt`, true);
      addCandidate(`${dir}/index.kts`, true);
    }
  }

  directChildren.sort();
  nestedChildren.sort();
  const candidates = [...directChildren, ...nestedChildren];

  for (const candidate of candidates) {
    if (deps.signal.aborted) break;
    if (pendingSpecs.every((s) => hasKotlinSymbolMatch(mutableSymbols, s))) break;
    if (!consumeProbeBudget(probeBudget, log, 'Kotlin symbol resolution')) break;
    indexedKotlinFiles.add(candidate);
    counters.networkCalls += 1;

    try {
      const hit = await deps.fileReader.read({
        owner: deps.owner,
        repo: deps.repo,
        path: candidate,
        ref: deps.head_sha,
      });
      if (!hit) continue;
      const decl = extractKotlinDeclarations(hit);
      if (!decl.packageName) continue;
      for (const sym of decl.symbols) {
        const fqn = `${decl.packageName}.${sym}`;
        if (!mutableSymbols.has(fqn)) {
          mutableSymbols.set(fqn, candidate);
        }
      }
      resolveCtx.kotlinSymbols = mutableSymbols;
    } catch {
      continue; // treat transient probe error as absent
    }
  }
}

async function hydrateResolveContext(
  deps: ScannerDeps,
  applicable: readonly ChangedFile[],
  counters: ScanCounters,
  log: Logger,
): Promise<{
  ctx: WorkspaceResolveContext;
  removedFiles: Set<string>;
  headTree: ReadonlySet<string> | null;
}> {
  const ctx = deps.workspaceResolveLoader
    ? deps.workspaceResolveLoader(deps.workspaceDir)
    : { ...(deps.workspaceDir ? { workspaceDir: deps.workspaceDir } : {}) };
  const headTree = await fetchHeadTreeFiles(deps, counters, log);
  if (headTree) {
    ctx.knownFiles = headTree;
  }
  const removedFiles = new Set<string>();
  const prFiles: string[] = [];
  for (const f of deps.changedFiles) {
    const norm = normalizePath(f.path);
    if (f.status === 'removed') {
      removedFiles.add(norm);
    } else {
      prFiles.push(norm);
      if (f.status === 'renamed' && f.previous_path) {
        const prevNorm = normalizePath(f.previous_path);
        if (prevNorm && prevNorm !== norm) removedFiles.add(prevNorm);
      }
    }
  }
  if (prFiles.length > 0) {
    ctx.extraFiles = new Set(prFiles);
  }

  const tsJsPaths: string[] = [];
  const pythonPaths: string[] = [];
  const goPaths: string[] = [];
  const dartPaths: string[] = [];
  const rustPaths: string[] = [];
  for (const f of applicable) {
    const lang = detectArchLanguage(f.path);
    if (lang === 'typescript' || lang === 'javascript') {
      tsJsPaths.push(f.path);
    } else if (lang === 'python') {
      pythonPaths.push(f.path);
    } else if (lang === 'go') {
      goPaths.push(f.path);
    } else if (lang === 'dart') {
      dartPaths.push(f.path);
    } else if (lang === 'rust') {
      rustPaths.push(f.path);
    }
  }

  if (tsJsPaths.length > 0) {
    const ancestorDirs = new Set<string>(['']);
    for (const filePath of tsJsPaths) {
      for (const dir of listAncestorDirs(filePath)) {
        ancestorDirs.add(dir);
      }
    }

    const byDir = new Map<string, TsConfigPaths | null>();
    await runWithConcurrency([...ancestorDirs], MAX_API_CONCURRENCY, deps.signal, async (dir) => {
      const tsPath = dir ? `${dir}/tsconfig.json` : 'tsconfig.json';
      let res = await readMetadataFile(deps, tsPath, counters, headTree, removedFiles);
      if (res.status !== 'found') {
        const jsPath = dir ? `${dir}/jsconfig.json` : 'jsconfig.json';
        const jsRes = await readMetadataFile(deps, jsPath, counters, headTree, removedFiles);
        if (jsRes.status === 'found') {
          res = jsRes;
        }
      }
      if (res.status === 'found') {
        const parsed = await hydrateTsConfigFromHead(
          deps,
          res.content,
          counters,
          headTree,
          removedFiles,
          dir,
        );
        // Preserve an existing tsconfig/jsconfig without `baseUrl`/`paths` as a project
        // boundary so nested files do not inherit an unrelated root config.
        byDir.set(dir, parsed ?? { paths: {} });
        if (dir === '') {
          if (parsed) ctx.tsconfig = parsed;
          else delete ctx.tsconfig;
        }
      } else if (res.status === 'absent') {
        byDir.set(dir, null);
        if (dir === '') {
          // Clear stale checkout metadata when tsconfig.json is confirmed absent at PR HEAD.
          delete ctx.tsconfig;
        }
      }
    });

    if (byDir.size > 0) {
      ctx.tsconfigsByDir = byDir;
    }

    // Hydrate ancestor `package.json` `#imports` + monorepo workspace packages from PR HEAD.
    const pkgJsonByDir = new Map<string, ReturnType<typeof parsePackageJsonInfo> | null>();
    const pkgImportsByDir = new Map<string, PackageSubpathImports | null>();
    const declaredNpm = new Set<string>(ctx.declaredNpmPackages ?? []);
    await runWithConcurrency([...ancestorDirs], MAX_API_CONCURRENCY, deps.signal, async (dir) => {
      const pkgPath = dir ? `${dir}/package.json` : 'package.json';
      const pkgRes = await readMetadataFile(deps, pkgPath, counters, headTree, removedFiles);
      if (pkgRes.status === 'found') {
        const parsed = parsePackageJsonInfo(pkgRes.content) ?? null;
        pkgJsonByDir.set(dir, parsed);
        // Store `{ dir, imports: {} }` even when `imports` is omitted so lookup stops at the nearest package boundary.
        pkgImportsByDir.set(dir, { dir, imports: parsed?.imports ?? {} });
        if (parsed?.declaredDependencies) {
          for (const dep of parsed.declaredDependencies) declaredNpm.add(dep);
        }
      } else if (pkgRes.status === 'absent') {
        pkgJsonByDir.set(dir, null);
        pkgImportsByDir.set(dir, null);
      }
    });
    if (pkgImportsByDir.size > 0) {
      ctx.packageImportsByDir = pkgImportsByDir;
    }

    const rootPkg = pkgJsonByDir.get('');
    const rootPkgConfirmed = pkgJsonByDir.has('');
    const wsPatterns = [...(rootPkg?.workspaces ?? [])];
    let pnpmConfirmed = false;
    if (!deps.signal.aborted) {
      const pnpmRes = await readMetadataFile(
        deps,
        'pnpm-workspace.yaml',
        counters,
        headTree,
        removedFiles,
      );
      if (pnpmRes.status === 'found') {
        pnpmConfirmed = true;
        wsPatterns.push(...parsePnpmWorkspacePatterns(pnpmRes.content));
      } else if (pnpmRes.status === 'absent') {
        pnpmConfirmed = true;
      }
    }

    if (wsPatterns.length === 0) {
      if (rootPkgConfirmed && pnpmConfirmed) {
        delete ctx.nodeWorkspacePackages;
      }
    } else if (headTree && !deps.signal.aborted) {
      const positives = wsPatterns
        .filter((p) => !p.startsWith('!'))
        .map((p) => p.replace(/\/+$/, ''));
      const negatives = wsPatterns
        .filter((p) => p.startsWith('!'))
        .map((p) => p.slice(1).replace(/\/+$/, ''))
        .filter(Boolean);
      const memberDirs: string[] = [];
      for (const file of headTree) {
        if (file === 'package.json' || !file.endsWith('/package.json')) continue;
        const dir = posix.dirname(file);
        if (
          positives.some((p) => matchesGlob(dir, p)) &&
          !negatives.some((p) => matchesGlob(dir, p))
        ) {
          memberDirs.push(dir);
        }
      }
      const targetMembers = memberDirs.sort().slice(0, MAX_WORKSPACE_MANIFESTS);
      const parsedMembers = new Map<string, ReturnType<typeof parsePackageJsonInfo> | null>();
      for (const dir of targetMembers) {
        const cached = pkgJsonByDir.get(dir);
        if (cached !== undefined) parsedMembers.set(dir, cached);
      }
      const uncachedMembers = targetMembers.filter((dir) => !parsedMembers.has(dir));
      await runWithConcurrency(uncachedMembers, MAX_API_CONCURRENCY, deps.signal, async (dir) => {
        const mRes = await readMetadataFile(
          deps,
          `${dir}/package.json`,
          counters,
          headTree,
          removedFiles,
        );
        const parsed =
          mRes.status === 'found' ? (parsePackageJsonInfo(mRes.content) ?? null) : null;
        parsedMembers.set(dir, parsed);
        if (parsed?.declaredDependencies) {
          for (const dep of parsed.declaredDependencies) declaredNpm.add(dep);
        }
      });
      const pkgMap = new Map<string, WorkspaceNodePackage>();
      for (const dir of targetMembers) {
        const parsed = parsedMembers.get(dir);
        if (parsed?.name && !pkgMap.has(parsed.name)) {
          pkgMap.set(parsed.name, {
            name: parsed.name,
            dir,
            ...(parsed.main ? { main: parsed.main } : {}),
            ...(parsed.exports ? { exports: parsed.exports } : {}),
          });
        }
      }
      if (pkgMap.size > 0) {
        ctx.nodeWorkspacePackages = pkgMap;
      }
    }
    if (declaredNpm.size > 0) {
      ctx.declaredNpmPackages = declaredNpm;
    }
  }

  if (pythonPaths.length > 0) {
    const ancestorDirs = new Set<string>(['']);
    for (const filePath of pythonPaths) {
      for (const dir of listAncestorDirs(filePath)) {
        ancestorDirs.add(dir);
      }
    }
    const pyprojectFiles = new Set<string>();
    for (const dir of ancestorDirs) {
      pyprojectFiles.add(dir ? `${dir}/pyproject.toml` : 'pyproject.toml');
    }
    if (headTree) {
      for (const f of headTree) {
        if (f === 'pyproject.toml' || f.endsWith('/pyproject.toml')) {
          pyprojectFiles.add(f);
        }
      }
    }
    const pyRoots = new Set<string>(ctx.pythonRoots ?? []);
    const targetPyprojects = [...pyprojectFiles].slice(0, 32);
    await runWithConcurrency(
      targetPyprojects,
      MAX_API_CONCURRENCY,
      deps.signal,
      async (relPath) => {
        const res = await readMetadataFile(deps, relPath, counters, headTree, removedFiles);
        if (res.status === 'found') {
          const dir = posix.dirname(relPath);
          const manifestDir = dir === '.' ? '' : dir;
          for (const r of parsePyprojectRoots(res.content, manifestDir)) {
            pyRoots.add(r);
          }
        }
      },
    );
    if (pyRoots.size > 0) {
      ctx.pythonRoots = [...pyRoots];
    }
  }

  if (goPaths.length > 0) {
    const ancestorDirs = new Set<string>(['']);
    for (const filePath of goPaths) {
      for (const dir of listAncestorDirs(filePath)) {
        ancestorDirs.add(dir);
      }
    }

    const goModulesByDir = new Map<string, string | null>();
    const goModReplacesByDir = new Map<string, readonly GoReplaceEntry[]>();
    const goWorksByDir = new Map<string, GoWorkInfo | null>();
    const workspaceUseDirs = new Set<string>();
    const recordGoMod = (dir: string, modRes: MetadataReadResult): void => {
      if (modRes.status === 'found') {
        goModulesByDir.set(dir, parseGoModModule(modRes.content) ?? '');
        goModReplacesByDir.set(dir, parseGoModReplaces(modRes.content, dir));
      } else if (modRes.status === 'absent') {
        goModulesByDir.set(dir, null);
        goModReplacesByDir.set(dir, []);
      }
    };

    await runWithConcurrency([...ancestorDirs], MAX_API_CONCURRENCY, deps.signal, async (dir) => {
      const modPath = dir ? `${dir}/go.mod` : 'go.mod';
      recordGoMod(dir, await readMetadataFile(deps, modPath, counters, headTree, removedFiles));

      if (deps.signal.aborted) return;
      const workPath = dir ? `${dir}/go.work` : 'go.work';
      const workRes = await readMetadataFile(deps, workPath, counters, headTree, removedFiles);
      if (workRes.status === 'found') {
        const parsedWork = parseGoWork(workRes.content, dir);
        goWorksByDir.set(dir, parsedWork);
        for (const useDir of parsedWork.useDirs) {
          workspaceUseDirs.add(useDir);
        }
      } else if (workRes.status === 'absent') {
        goWorksByDir.set(dir, null);
      }
    });

    const missingUseDirs = [...workspaceUseDirs]
      .filter((dir) => !goModulesByDir.has(dir))
      .slice(0, MAX_GO_WORKSPACE_MODULES);
    await runWithConcurrency(missingUseDirs, MAX_API_CONCURRENCY, deps.signal, async (useDir) => {
      const modPath = useDir ? `${useDir}/go.mod` : 'go.mod';
      recordGoMod(useDir, await readMetadataFile(deps, modPath, counters, headTree, removedFiles));
    });

    if (goModulesByDir.size > 0) {
      ctx.goModulesByDir = goModulesByDir;
    }
    if (goModReplacesByDir.size > 0) {
      ctx.goModReplacesByDir = goModReplacesByDir;
    }
    if (goWorksByDir.size > 0) {
      ctx.goWorksByDir = goWorksByDir;
    }
    const rootGo = goModulesByDir.get('');
    if (rootGo !== undefined) {
      if (rootGo) ctx.goModule = rootGo;
      else delete ctx.goModule;
    }
  }

  if (dartPaths.length > 0) {
    const ancestorDirs = new Set<string>(['']);
    for (const filePath of dartPaths) {
      for (const dir of listAncestorDirs(filePath)) {
        ancestorDirs.add(dir);
      }
    }

    const byDir = new Map<string, string | null>();
    const pubspecsByDir = new Map<string, PubspecInfo | null>();
    const dartWsMap = new Map<string, string>();
    const siblingDirs = new Set<string>();

    await runWithConcurrency([...ancestorDirs], MAX_API_CONCURRENCY, deps.signal, async (dir) => {
      const manifestPath = dir ? `${dir}/pubspec.yaml` : 'pubspec.yaml';
      const res = await readMetadataFile(deps, manifestPath, counters, headTree, removedFiles);
      if (res.status === 'found') {
        const info = parsePubspecInfo(res.content, dir);
        pubspecsByDir.set(dir, info);
        byDir.set(dir, info.name ?? '');
        if (
          info.name &&
          (info.workspaceDirs.length > 0 || info.pathDeps.length > 0) &&
          !dartWsMap.has(info.name)
        ) {
          dartWsMap.set(info.name, dir);
        }
        for (const wsDir of info.workspaceDirs) siblingDirs.add(wsDir);
        for (const dep of info.pathDeps) {
          if (!dartWsMap.has(dep.name)) dartWsMap.set(dep.name, dep.dir);
          siblingDirs.add(dep.dir);
        }
      } else if (res.status === 'absent') {
        pubspecsByDir.set(dir, null);
        byDir.set(dir, null);
      }
    });

    const missingSiblings = [...siblingDirs]
      .filter((dir) => !pubspecsByDir.has(dir))
      .slice(0, MAX_WORKSPACE_MANIFESTS);
    await runWithConcurrency(missingSiblings, MAX_API_CONCURRENCY, deps.signal, async (dir) => {
      const manifestPath = dir ? `${dir}/pubspec.yaml` : 'pubspec.yaml';
      const res = await readMetadataFile(deps, manifestPath, counters, headTree, removedFiles);
      if (res.status === 'found') {
        const info = parsePubspecInfo(res.content, dir);
        pubspecsByDir.set(dir, info);
        byDir.set(dir, info.name ?? '');
        if (info.name && !dartWsMap.has(info.name)) dartWsMap.set(info.name, dir);
      }
    });

    if (byDir.size > 0) ctx.dartPackagesByDir = byDir;
    if (pubspecsByDir.size > 0) ctx.dartPubspecsByDir = pubspecsByDir;
    ctx.dartWorkspacePackages = dartWsMap;

    const rootDart = byDir.get('');
    if (rootDart !== undefined) {
      if (rootDart) ctx.dartPackage = rootDart;
      else delete ctx.dartPackage;
    }
  }

  if (rustPaths.length > 0) {
    const ancestorDirs = new Set<string>(['']);
    for (const filePath of rustPaths) {
      for (const dir of listAncestorDirs(filePath)) {
        ancestorDirs.add(dir);
      }
    }

    const byDir = new Map<string, CargoManifestInfo | null>();
    await runWithConcurrency([...ancestorDirs], MAX_API_CONCURRENCY, deps.signal, async (dir) => {
      const manifestPath = dir ? `${dir}/Cargo.toml` : 'Cargo.toml';
      const res = await readMetadataFile(deps, manifestPath, counters, headTree, removedFiles);
      if (res.status === 'found') {
        byDir.set(dir, parseCargoManifest(res.content, dir));
      } else if (res.status === 'absent') {
        byDir.set(dir, null);
      }
    });

    // Hydrate workspace member & `path = "..."` dependency Cargo.toml manifests from PR HEAD.
    const cargoWsDirs = new Set<string>();
    for (const manifest of byDir.values()) {
      if (!manifest) continue;
      for (const dep of manifest.pathDeps ?? []) cargoWsDirs.add(dep.depDir);
      if (manifest.workspaceMembers && headTree) {
        const excludes = manifest.workspaceExclude ?? [];
        for (const f of headTree) {
          if (!f.endsWith('/Cargo.toml')) continue;
          const dir = posix.dirname(f);
          if (
            manifest.workspaceMembers.some((p) => matchesGlob(dir, p)) &&
            !excludes.some((ex) => matchesGlob(dir, ex))
          ) {
            cargoWsDirs.add(dir);
          }
        }
      }
    }
    const missingCargoDirs = [...cargoWsDirs]
      .filter((dir) => !byDir.has(dir))
      .slice(0, MAX_WORKSPACE_MANIFESTS);
    await runWithConcurrency(missingCargoDirs, MAX_API_CONCURRENCY, deps.signal, async (dir) => {
      const manifestPath = dir ? `${dir}/Cargo.toml` : 'Cargo.toml';
      const res = await readMetadataFile(deps, manifestPath, counters, headTree, removedFiles);
      if (res.status === 'found') {
        byDir.set(dir, parseCargoManifest(res.content, dir));
      } else if (res.status === 'absent') {
        byDir.set(dir, null);
      }
    });

    const cargoCrates = new Map<string, { dir: string; rootFile: string }>();
    for (const [dir, manifest] of byDir) {
      if (!manifest?.isPackage) continue;
      const rawName = manifest.libName ?? manifest.packageName;
      if (!rawName) continue;
      const crateName = rawName.trim().replace(/-/g, '_');
      if (!crateName) continue;
      const explicitLib = manifest.explicitTargets.find((t) => t.kind === 'lib');
      if (explicitLib) {
        cargoCrates.set(crateName, { dir: explicitLib.dir, rootFile: explicitLib.rootFile });
      } else if (manifest.autolib || manifest.hasLibTable) {
        const libDir = dir ? `${dir}/src` : 'src';
        const libRoot = dir ? `${dir}/src/lib.rs` : 'src/lib.rs';
        cargoCrates.set(crateName, { dir: libDir, rootFile: libRoot });
      }
    }
    if (byDir.size > 0) {
      ctx.cargoWorkspaceCrates = cargoCrates;
      ctx.cargoManifestsByDir = byDir;
    }

    if (!ctx.knownFiles && !deps.signal.aborted) {
      const probedTargets = new Set<string>();
      const extraMutable = ctx.extraFiles ? new Set(ctx.extraFiles) : new Set<string>();
      let extraUpdated = false;

      for (const filePath of rustPaths) {
        if (deps.signal.aborted) break;
        const norm = normalizePath(filePath);
        const match = norm.match(/^(.*?(?:^|\/)(?:src\/bin|examples|tests|benches)\/[^/]+)\//);
        if (!match) continue;
        const targetMain = `${match[1]}/main.rs`;
        if (targetMain === norm || probedTargets.has(targetMain) || extraMutable.has(targetMain)) {
          continue;
        }
        probedTargets.add(targetMain);
        const res = await readMetadataFile(deps, targetMain, counters, headTree, removedFiles);
        if (res.status === 'found') {
          extraMutable.add(targetMain);
          extraUpdated = true;
        }
      }

      for (const [dir, manifest] of byDir) {
        if (deps.signal.aborted) break;
        if (
          !manifest?.isPackage ||
          manifest.hasExplicitLibPath ||
          (!manifest.autolib && !manifest.hasLibTable)
        ) {
          continue;
        }
        const libPath = dir ? `${dir}/src/lib.rs` : 'src/lib.rs';
        if (probedTargets.has(libPath) || extraMutable.has(libPath)) continue;
        probedTargets.add(libPath);
        const res = await readMetadataFile(deps, libPath, counters, headTree, removedFiles);
        if (res.status === 'found') {
          extraMutable.add(libPath);
          extraUpdated = true;
        }
      }

      if (extraUpdated) {
        ctx.extraFiles = extraMutable;
      }
    }
  }

  return { ctx, removedFiles, headTree };
}

const MAX_CSHARP_DISK_INDEX_FILES = 2000;
const MAX_CSHARP_INDEX_FILE_BYTES = 512 * 1024;
const CSHARP_WALK_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.vor',
  'target',
  'vendor',
  '.next',
  'out',
  'bin',
  'obj',
  '.dart_tool',
  '__pycache__',
  '.venv',
  'venv',
]);

function walkWorkspaceCSharpFiles(workspaceDir: string): string[] {
  const results: string[] = [];
  const walk = (absDir: string, relBase: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return; // unreadable directory
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (CSHARP_WALK_SKIP_DIRS.has(entry.name)) continue;
      const abs = resolve(absDir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile() && /\.cs$/i.test(entry.name)) {
        results.push(normalizePath(rel));
      }
    }
  };
  walk(workspaceDir, '');
  return results;
}

async function hydrateHeadCSharpNamespaces(
  deps: ScannerDeps,
  applicableCSharpFiles: readonly ChangedFile[],
  resolveCtx: WorkspaceResolveContext,
  removedFiles: ReadonlySet<string>,
  headContentCache: Map<string, string>,
  probeBudget: ProbeBudget,
  counters: ScanCounters,
  specExclude: readonly string[],
  fullScanPaths: ReadonlySet<string>,
  log: Logger,
): Promise<void> {
  if (applicableCSharpFiles.length === 0 || deps.signal.aborted) return;

  const fileNamespaces = new Map<string, string>();
  const resolvedNamespaces = new Set<string>();
  const indexedPaths = new Set<string>();
  const addedSpecs = new Set<string>();

  const recordCSharpContent = (normPath: string, content: string): void => {
    indexedPaths.add(normPath);
    const ns = extractCSharpNamespace(content);
    if (ns) {
      fileNamespaces.set(normPath, ns);
      resolvedNamespaces.add(ns);
    }
  };

  for (const file of applicableCSharpFiles) {
    if (deps.signal.aborted) break;
    const norm = normalizePath(file.path);
    const content =
      headContentCache.get(norm) ?? (await readHeadFileContent(deps, file, counters, log));
    headContentCache.set(norm, content);
    indexedPaths.add(norm);
    const { imports, meta } = extractImports(norm, content);
    if (meta.declaredPackage) {
      fileNamespaces.set(norm, meta.declaredPackage);
      resolvedNamespaces.add(meta.declaredPackage);
    }
    const scanAll = fullScanPaths.has(norm);
    for (const imp of imports) {
      if (scanAll || file.added_lines.has(imp.line)) {
        addedSpecs.add(imp.specifier);
      }
    }
  }
  const neededSpecs = [...addedSpecs].filter(
    (s) =>
      s !== 'System' &&
      !s.startsWith('System.') &&
      s !== 'Microsoft' &&
      !s.startsWith('Microsoft.'),
  );
  if (neededSpecs.length === 0 || deps.signal.aborted) return;

  // Also index other PR-changed `.cs` files (e.g. test files or files with only deletions)
  // at PR HEAD so their namespaces override any stale workspace copies.
  for (const file of deps.changedFiles) {
    if (deps.signal.aborted) break;
    if (file.status === 'removed' || file.is_binary || detectArchLanguage(file.path) !== 'csharp') {
      continue;
    }
    const norm = normalizePath(file.path);
    if (indexedPaths.has(norm)) continue;
    if (matchesAnyGlob(norm, specExclude)) continue;
    const content =
      headContentCache.get(norm) ?? (await readHeadFileContent(deps, file, counters, log));
    headContentCache.set(norm, content);
    recordCSharpContent(norm, content);
  }

  const unchangedCandidates: string[] = [];
  if (resolveCtx.knownFiles) {
    for (const f of resolveCtx.knownFiles) {
      if (!/\.cs$/i.test(f)) continue;
      if (indexedPaths.has(f) || removedFiles.has(f)) continue;
      if (matchesAnyGlob(f, specExclude)) continue;
      unchangedCandidates.push(f);
    }
  } else if (deps.workspaceDir) {
    for (const f of walkWorkspaceCSharpFiles(deps.workspaceDir)) {
      if (indexedPaths.has(f) || removedFiles.has(f)) continue;
      if (matchesAnyGlob(f, specExclude)) continue;
      unchangedCandidates.push(f);
    }
  }

  const prodCandidates: string[] = [];
  const testCandidates: string[] = [];
  for (const f of unchangedCandidates) {
    if (isTestFile(f)) testCandidates.push(f);
    else prodCandidates.push(f);
  }
  prodCandidates.sort();
  testCandidates.sort();
  const orderedUnchanged = [...prodCandidates, ...testCandidates];

  const remoteCandidates: string[] = [];
  if (deps.workspaceDir) {
    const wsRoot = resolve(deps.workspaceDir);
    let diskScanned = 0;
    for (const relPath of orderedUnchanged) {
      if (diskScanned >= MAX_CSHARP_DISK_INDEX_FILES) {
        void log.warn(
          `architecture: C# namespace index capped at ${MAX_CSHARP_DISK_INDEX_FILES} files (${orderedUnchanged.length} eligible); narrow spec.exclude if needed.`,
        );
        break;
      }
      try {
        const abs = resolve(wsRoot, relPath);
        const st = lstatSync(abs);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CSHARP_INDEX_FILE_BYTES) continue;
        const content = readFileSync(abs, 'utf-8');
        diskScanned += 1;
        recordCSharpContent(relPath, content);
      } catch {
        remoteCandidates.push(relPath);
      }
    }
  } else {
    remoteCandidates.push(...orderedUnchanged);
  }

  const allNeededResolved = (): boolean => neededSpecs.every((s) => resolvedNamespaces.has(s));

  if (
    remoteCandidates.length > 0 &&
    !allNeededResolved() &&
    probeBudget.remaining > 0 &&
    !deps.signal.aborted
  ) {
    const searchTokens = new Set<string>();
    for (const spec of neededSpecs) {
      for (const seg of spec.split('.')) {
        if (seg.length >= 2) searchTokens.add(seg.toLowerCase());
      }
    }

    const prioritized: string[] = [];
    const deferred: string[] = [];
    for (const cand of remoteCandidates) {
      const lower = cand.toLowerCase();
      let matched = false;
      for (const tok of searchTokens) {
        if (lower.includes(tok)) {
          matched = true;
          break;
        }
      }
      if (matched) prioritized.push(cand);
      else deferred.push(cand);
    }

    for (const cand of [...prioritized, ...deferred]) {
      if (deps.signal.aborted || allNeededResolved()) break;
      if (!consumeProbeBudget(probeBudget, log, 'C# namespace indexing')) break;
      counters.networkCalls += 1;
      try {
        const content = await deps.fileReader.read({
          owner: deps.owner,
          repo: deps.repo,
          path: cand,
          ref: deps.head_sha,
        });
        if (content !== null) {
          recordCSharpContent(cand, content);
        }
      } catch {
        continue; // treat transient probe failure as absent
      }
    }
  }

  if (fileNamespaces.size > 0) {
    resolveCtx.csharpNamespaces = buildCSharpNamespaceMap(fileNamespaces);
  }
}

function shouldScanFullFileForRename(file: ChangedFile, spec: ResolvedArchitectureSpec): boolean {
  if (file.status !== 'renamed') return false;
  if (!file.previous_path) return true;
  const prev = normalizePath(file.previous_path);
  const curr = normalizePath(file.path);
  if (prev === curr) return false;
  if (spec.ignore_tests && isTestFile(prev)) return true;
  if (matchesAnyGlob(prev, spec.exclude)) return true;
  const prevLayer = classifyLayer(prev, spec)?.name ?? null;
  const currLayer = classifyLayer(curr, spec)?.name ?? null;
  if (prevLayer !== currLayer) return true;
  if (spec.contexts) {
    const prevCtx = extractContext(prev, spec.contexts.pattern)?.contextRoot ?? null;
    const currCtx = extractContext(curr, spec.contexts.pattern)?.contextRoot ?? null;
    if (prevCtx !== currCtx) return true;
  }
  return false;
}

function isFileApplicable(file: ChangedFile, spec: ResolvedArchitectureSpec): boolean {
  if (file.status === 'removed' || file.is_binary || file.is_generated) return false;
  if (detectArchLanguage(file.path) === null) return false;
  if (spec.ignore_tests && isTestFile(file.path)) return false;
  // Intentionally check only `spec.exclude` here; global `exclude.paths` gates LLM
  // review scope (`src/agent/pr-scope.ts`) while deterministic scanners still run on them.
  if (matchesAnyGlob(file.path, spec.exclude)) return false;
  return true;
}

async function loadBaselineForPR(
  deps: ScannerDeps,
  baselineFile: string | undefined,
  counters: ScanCounters,
  headTree: ReadonlySet<string> | null,
  removedFiles: ReadonlySet<string>,
  log: Logger,
): Promise<Set<string>> {
  // Match whole-repo check parity by falling back to `.vor/arch-baseline.json`
  // when `architecture.baseline_file` is omitted; addressing #4818956227 (review).
  const targetPath = baselineFile ?? DEFAULT_BASELINE_FILE;
  const safeBase = deps.workspaceDir || process.cwd();
  if (!isSafeRelativePath(safeBase, targetPath)) {
    void log.warn(`Baseline file '${targetPath}' escapes workspace root. Ignoring baseline.`);
    return new Set();
  }
  const headRes = await readMetadataFile(deps, targetPath, counters, headTree, removedFiles);
  if (headRes.status === 'found') {
    return parseArchBaselineContent(headRes.content, targetPath);
  }
  if (headRes.status === 'absent') {
    // Do not fall back to workspace disk when PR HEAD confirms the baseline was absent or removed.
    return new Set();
  }
  return deps.workspaceDir ? loadArchBaseline(deps.workspaceDir, targetPath) : new Set();
}

export function createArchitectureScanner(
  spec: ResolvedArchitectureSpec,
  options: ArchitectureScannerOptions = {},
): Scanner {
  const log = options.logger ?? defaultLogger;

  const hasDeterministicRules =
    spec.enabled &&
    spec.deterministic_enforcement &&
    (Object.keys(spec.layers).length > 0 || spec.contexts !== undefined || spec.rules.length > 0);

  return {
    id: SCANNER_ID,

    applies(files: readonly ChangedFile[]): boolean {
      if (!hasDeterministicRules) return false;
      return files.some((f) => isFileApplicable(f, spec));
    },

    async scan(deps: ScannerDeps): Promise<ScanResult> {
      const started = Date.now();
      if (!hasDeterministicRules) {
        return emptyResult(SCANNER_ID, Date.now() - started);
      }

      const applicable: ChangedFile[] = [];
      const fullScanPaths = new Set<string>();
      for (const f of deps.changedFiles) {
        if (!isFileApplicable(f, spec)) continue;
        const fullRename = shouldScanFullFileForRename(f, spec);
        if (f.added_lines.size > 0 || fullRename) {
          applicable.push(f);
          if (fullRename) fullScanPaths.add(normalizePath(f.path));
        }
      }
      if (applicable.length === 0) {
        return emptyResult(SCANNER_ID, Date.now() - started);
      }

      const languagesPresent = new Set<ArchLanguage>();
      for (const f of applicable) {
        const lang = detectArchLanguage(f.path);
        if (lang) languagesPresent.add(lang);
      }

      const counters: ScanCounters = { networkCalls: 0, cacheHits: 0 };
      const {
        ctx: resolveCtx,
        removedFiles,
        headTree,
      } = await hydrateResolveContext(deps, applicable, counters, log);
      const baselineFingerprints = await loadBaselineForPR(
        deps,
        spec.baseline_file,
        counters,
        headTree,
        removedFiles,
        log,
      );
      const probeCache = new Map<string, boolean>();
      const indexedKotlinFiles = new Set<string>();
      const headContentCache = new Map<string, string>();
      const probeBudget: ProbeBudget = { remaining: 64, exhaustedWarned: false };
      const findings: ScanFinding[] = [];
      const errors: ScanError[] = [];
      let filesExamined = 0;

      // Prefetch PR HEAD file contents concurrently up to MAX_API_CONCURRENCY
      // before running sequential, budget-accounted namespace/alias probes.
      await runWithConcurrency(applicable, MAX_API_CONCURRENCY, deps.signal, async (file) => {
        const normPath = normalizePath(file.path);
        if (!headContentCache.has(normPath)) {
          headContentCache.set(normPath, await readHeadFileContent(deps, file, counters, log));
        }
      });

      if (languagesPresent.has('csharp')) {
        const applicableCSharp = applicable.filter((f) => detectArchLanguage(f.path) === 'csharp');
        await hydrateHeadCSharpNamespaces(
          deps,
          applicableCSharp,
          resolveCtx,
          removedFiles,
          headContentCache,
          probeBudget,
          counters,
          spec.exclude,
          fullScanPaths,
          log,
        );
      }

      for (const file of applicable) {
        if (deps.signal.aborted) break;
        try {
          const normPath = normalizePath(file.path);
          const content =
            headContentCache.get(normPath) ??
            (await readHeadFileContent(deps, file, counters, log));
          filesExamined += 1;
          const onlyLines = fullScanPaths.has(normPath) ? undefined : file.added_lines;

          await probeHeadAliasTargets(
            deps,
            file.path,
            content,
            onlyLines,
            resolveCtx,
            probeCache,
            probeBudget,
            counters,
            log,
          );
          await probeHeadKotlinSymbols(
            deps,
            file.path,
            content,
            onlyLines,
            resolveCtx,
            indexedKotlinFiles,
            probeBudget,
            counters,
            log,
          );

          const violations = evaluateFileArchitecture({
            filePath: file.path,
            content,
            spec,
            resolveCtx,
            ...(onlyLines !== undefined ? { onlyLines } : {}),
          });

          for (const v of violations) {
            if (baselineFingerprints.has(v.fingerprint)) {
              continue;
            }
            const finding: ScanFinding = {
              scanner: SCANNER_ID,
              rule_id: v.rule_id,
              file_path: v.file_path,
              line: v.line,
              severity: v.severity,
              category: 'architecture',
              title: v.title,
              description: v.description,
              confidence: 'high',
              evidence: {
                kind: 'architecture',
                rule: v.rule_id,
                specifier: v.specifier,
                ...(v.source_layer ? { source_layer: v.source_layer } : {}),
                ...(v.target_layer ? { target_layer: v.target_layer } : {}),
                ...(v.source_context ? { source_context: v.source_context } : {}),
                ...(v.target_context ? { target_context: v.target_context } : {}),
              },
              fingerprint: v.fingerprint,
            };

            const match = deps.ignoreList.matches(finding);
            if (!match.ignored) {
              findings.push(finding);
            } else if (match.expired) {
              void log.notice(expiredIgnoreNotice('architecture', finding, match));
            }
          }
        } catch (err) {
          void log.warn(`architecture: failed scanning ${file.path}: ${(err as Error).message}`);
          errors.push({
            message: `Architecture scan failed on ${file.path}`,
            cause: (err as Error).message,
            fatal: false,
          });
        }
      }

      return {
        scanner: SCANNER_ID,
        findings,
        errors,
        metrics: {
          duration_ms: Date.now() - started,
          files_examined: filesExamined,
          network_calls: counters.networkCalls,
          cache_hits: counters.cacheHits,
        },
      };
    },
  };
}
