/**
 * Whole-repository deterministic architecture check (`vor arch check` and MCP
 * `check_architecture`) plus single-file diagnostic explanation (`vor arch explain`).
 *
 * Zero LLM calls. Reuses the exact same evaluator, import resolver, and
 * ignore-list semantics used on PR reviews.
 */

import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { expiredIgnoreNotice, IgnoreList } from '../scanners/ignore-list.js';
import type { ScanFinding } from '../scanners/types.js';
import type { WorkspaceResolveLoader } from '../ports/runtime.js';
import { SEVERITY_RANK, type Severity } from '../types.js';
import { ConfigError } from '../util/errors.js';
import { logger } from '../util/logger.js';
import {
  classifyLayer,
  evaluateFileArchitecture,
  evaluateFileArchitectureDetailed,
  fingerprintOf,
  type ArchViolation,
} from './evaluator.js';
import {
  detectBarrelViolations,
  detectCouplingBudgetViolations,
  detectCycleViolations,
  type ArchEdge,
} from './graph.js';
import {
  extractContext,
  isTestFile,
  matchesAnyGlob,
  normalizePath,
  type ContextMatch,
} from './glob.js';
import {
  buildCSharpNamespaceMap,
  detectArchLanguage,
  extractCSharpNamespace,
  extractImports,
  extractKotlinDeclarations,
  resolveImports,
  type ArchLanguage,
} from './imports.js';
import { DEFAULT_BASELINE_FILE, isSafeRelativePath, loadArchBaseline } from './loader.js';
import type { ResolvedArchitectureSpec } from './presets.js';

const WALK_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'vendor',
  'coverage',
  '__generated__',
  '.venv',
  'venv',
  'target',
  'bin',
  'obj',
  '.dart_tool',
]);

export interface RepoArchCheckOptions {
  workspaceDir: string;
  spec: ResolvedArchitectureSpec;
  /** Repo-wide exclude globs (typically `.vor.yml` `exclude.paths`). */
  excludePaths?: readonly string[];
  /** Path to `.vor/security-ignore.yml` relative to workspace. */
  ignoreFilePath?: string;
  /** Path to baseline JSON file relative to workspace. */
  baselinePath?: string;
  useBaseline?: boolean;
  failOn?: Severity;
  /** Optional workspace resolve loader injected by the composition root. */
  workspaceResolveLoader?: WorkspaceResolveLoader;
}

export interface UnclassifiedDirSummary {
  dir: string;
  count: number;
}

export interface RepoArchGraphEdge {
  from: string;
  to: string;
  kind: 'layer' | 'context';
  count: number;
  violating_count: number;
  rule_ids: string[];
  sample_files: string[];
}

export interface RepoArchGraphResult {
  preset: ResolvedArchitectureSpec['preset'];
  files_scanned: number;
  layers_matched: number;
  contexts_matched: number;
  layers: string[];
  contexts: string[];
  edges: RepoArchGraphEdge[];
  unclassified_files_count: number;
  unclassified_dirs: UnclassifiedDirSummary[];
  violations_count: number;
  duration_ms: number;
}

export interface RepoArchCheckResult {
  preset: ResolvedArchitectureSpec['preset'];
  files_scanned: number;
  layers_matched: number;
  contexts_matched: number;
  unclassified_files: number;
  unclassified_files_count: number;
  unclassified_dirs: UnclassifiedDirSummary[];
  unclassified_paths?: string[];
  warnings?: string[];
  suppressed_by_ignore: number;
  suppressed_by_baseline: number;
  stale_baseline_count: number;
  violations: ArchViolation[];
  /** Fingerprints of all non-ignore-list violations (including baseline-suppressed ones; used for writing baselines). */
  all_fingerprints: string[];
  passed: boolean;
  fail_on: Severity;
  duration_ms: number;
}

export interface ExplainedImport {
  line: number;
  specifier: string;
  resolved_path?: string;
  package_name?: string;
  target_layer: string | null;
  target_context: string | null;
  violations: ArchViolation[];
}

export interface FileArchitectureExplanation {
  file_path: string;
  language: ArchLanguage | null;
  ignored_reason: 'test_file' | 'excluded' | 'unsupported_language' | null;
  layer: {
    name: string;
    description?: string;
    can_import?: string[];
    cannot_import?: string[];
    forbid_packages?: string[];
    allow_packages?: string[];
  } | null;
  context: ContextMatch | null;
  imports: ExplainedImport[];
}

export function enumerateRepoFiles(workspaceDir: string): string[] {
  try {
    // Include `--others --exclude-standard` so newly created uncommitted source files
    // are checked by local `vor arch check` while `.gitignore` excludes build outputs.
    const out = execFileSync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      {
        cwd: workspaceDir,
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return out
      .split('\0')
      .map((p) => normalizePath(p))
      .filter(Boolean);
  } catch {
    // Non-git directory fallback: walk filesystem directly while pruning heavy build dirs.
    const files: string[] = [];
    const walk = (dir: string, relBase: string): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return; // unreadable or vanished directory during walk
      }
      for (const entry of entries) {
        // Cargo binary targets live in `src/bin/` (and `<crate>/src/bin/`),
        // which are source files rather than compiled `bin/` output folders.
        const isCargoBinDir =
          entry.name === 'bin' && (relBase === 'src' || relBase.endsWith('/src'));
        if (WALK_SKIP_DIRS.has(entry.name) && !isCargoBinDir) continue;
        // Skip symlinks before isDirectory()/isFile() so circular directory
        // links cannot cause infinite recursion or escape workspaceDir.
        if (entry.isSymbolicLink()) continue;
        const abs = join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(abs, rel);
        } else if (entry.isFile()) {
          files.push(normalizePath(rel));
        }
      }
    };
    walk(workspaceDir, '');
    return files;
  }
}

function loadLocalIgnoreList(workspaceDir: string, ignoreFilePath: string): IgnoreList {
  if (!isSafeRelativePath(workspaceDir, ignoreFilePath)) {
    return IgnoreList.empty();
  }
  try {
    const raw = readFileSync(resolve(workspaceDir, ignoreFilePath), 'utf-8');
    return IgnoreList.fromString(raw, ignoreFilePath);
  } catch {
    return IgnoreList.empty(); // missing ignore file means no suppressions
  }
}

function violationToIgnoreProbe(v: ArchViolation): ScanFinding {
  return {
    scanner: 'architecture',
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
}

const MAX_SYMBOL_INDEX_FILES = 2000;
const MAX_INDEX_FILE_BYTES = 512 * 1024;
const MAX_SCAN_FILES = 10_000;

function scanPartitionedRepoFiles(
  workspaceDir: string,
  repoFiles: Iterable<string>,
  extRe: RegExp,
  excludeGlobs: readonly string[],
  onFile: (normRelPath: string, content: string) => void,
  onCapHit?: (eligibleCount: number) => void,
): void {
  const prodFiles: string[] = [];
  const testFiles: string[] = [];
  for (const f of repoFiles) {
    if (!extRe.test(f)) continue;
    if (excludeGlobs.length > 0 && matchesAnyGlob(f, excludeGlobs)) continue;
    if (isTestFile(f)) testFiles.push(f);
    else prodFiles.push(f);
  }
  prodFiles.sort();
  testFiles.sort();

  const root = resolve(workspaceDir);
  let scanned = 0;
  for (const list of [prodFiles, testFiles]) {
    for (const relPath of list) {
      if (scanned >= MAX_SYMBOL_INDEX_FILES) {
        onCapHit?.(prodFiles.length + testFiles.length);
        return;
      }
      const absPath = resolve(root, relPath);
      let content: string;
      try {
        const st = lstatSync(absPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_INDEX_FILE_BYTES) continue;
        content = readFileSync(absPath, 'utf-8');
      } catch {
        continue; // missing, unreadable, or non-regular file
      }
      scanned += 1;
      onFile(normalizePath(relPath), content);
    }
  }
}

function buildCSharpNamespaceIndex(
  workspaceDir: string,
  repoFiles: Iterable<string>,
  excludeGlobs: readonly string[] = [],
  onCapHit?: (eligibleCount: number) => void,
): Map<string, string> {
  const fileNamespaces = new Map<string, string>();
  scanPartitionedRepoFiles(
    workspaceDir,
    repoFiles,
    /\.cs$/i,
    excludeGlobs,
    (normPath, content) => {
      const ns = extractCSharpNamespace(content);
      if (ns) fileNamespaces.set(normPath, ns);
    },
    onCapHit,
  );
  return buildCSharpNamespaceMap(fileNamespaces);
}

function buildKotlinSymbolIndex(
  workspaceDir: string,
  repoFiles: Iterable<string>,
  excludeGlobs: readonly string[] = [],
  onCapHit?: (eligibleCount: number) => void,
): Map<string, string> {
  const index = new Map<string, string>();
  scanPartitionedRepoFiles(
    workspaceDir,
    repoFiles,
    /\.(?:kt|kts)$/i,
    excludeGlobs,
    (normPath, content) => {
      const decl = extractKotlinDeclarations(content);
      if (!decl.packageName) return;
      for (const sym of decl.symbols) {
        const fqn = `${decl.packageName}.${sym}`;
        // Sorted prodFiles run before testFiles, so production declarations win deterministically.
        if (!index.has(fqn)) {
          index.set(fqn, normPath);
        }
      }
    },
    onCapHit,
  );
  return index;
}

function summarizeUnclassifiedDirs(paths: readonly string[]): UnclassifiedDirSummary[] {
  const counts = new Map<string, number>();
  for (const filePath of paths) {
    const parts = normalizePath(filePath).split('/').filter(Boolean);
    let dir = '.';
    if (parts.length >= 3) dir = `${parts[0]}/${parts[1]}`;
    else if (parts.length === 2) dir = parts[0]!;
    counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .map(([dir, count]) => ({ dir, count }))
    .sort((a, b) => b.count - a.count || a.dir.localeCompare(b.dir))
    .slice(0, 20);
}

interface ScannedRepoState {
  filesScanned: number;
  layersMatched: number;
  contextsMatched: number;
  hasLayerRules: boolean;
  unclassifiedFiles: string[];
  unclassifiedDirs: UnclassifiedDirSummary[];
  warnings: string[];
  edges: ArchEdge[];
  rawViolations: ArchViolation[];
  fileLayers: Map<string, string>;
  fileContexts: Map<string, string>;
}

function scanRepoArchitecture(
  opts: Pick<
    RepoArchCheckOptions,
    'workspaceDir' | 'spec' | 'excludePaths' | 'workspaceResolveLoader'
  >,
): ScannedRepoState {
  const excludePaths = opts.excludePaths ?? [];
  const allRepoFiles = enumerateRepoFiles(opts.workspaceDir);
  const knownFiles = new Set(allRepoFiles);
  const resolveCtx = opts.workspaceResolveLoader
    ? opts.workspaceResolveLoader(opts.workspaceDir, { knownFiles })
    : { workspaceDir: opts.workspaceDir, knownFiles };

  const allExcludeGlobs = [...excludePaths, ...opts.spec.exclude];
  const warnings: string[] = [];
  let hasScannableCSharp = false;
  let hasScannableKotlin = false;
  for (const filePath of allRepoFiles) {
    const lang = detectArchLanguage(filePath);
    if (lang !== 'csharp' && lang !== 'kotlin') continue;
    if (matchesAnyGlob(filePath, allExcludeGlobs)) continue;
    if (opts.spec.ignore_tests && isTestFile(filePath)) continue;
    if (lang === 'csharp') hasScannableCSharp = true;
    else hasScannableKotlin = true;
    if (hasScannableCSharp && hasScannableKotlin) break;
  }

  // Build cross-file symbol indexes up front (each bounded by MAX_SYMBOL_INDEX_FILES
  // and MAX_INDEX_FILE_BYTES) before the main MAX_SCAN_FILES evaluation pass so
  // namespace/package imports can resolve accurately against symbol declarations.
  if (hasScannableCSharp) {
    resolveCtx.csharpNamespaces = buildCSharpNamespaceIndex(
      opts.workspaceDir,
      allRepoFiles,
      allExcludeGlobs,
      (totalEligible) => {
        const msg = `C# symbol index capped at ${MAX_SYMBOL_INDEX_FILES} files (${totalEligible} eligible). Narrow spec.exclude if needed.`;
        warnings.push(msg);
        void logger.warn(msg);
      },
    );
  }
  if (hasScannableKotlin) {
    resolveCtx.kotlinSymbols = buildKotlinSymbolIndex(
      opts.workspaceDir,
      allRepoFiles,
      allExcludeGlobs,
      (totalEligible) => {
        const msg = `Kotlin symbol index capped at ${MAX_SYMBOL_INDEX_FILES} files (${totalEligible} eligible). Narrow spec.exclude if needed.`;
        warnings.push(msg);
        void logger.warn(msg);
      },
    );
  }

  let filesScanned = 0;
  let layersMatched = 0;
  let contextsMatched = 0;
  const hasLayerRules = Object.keys(opts.spec.layers).length > 0;
  const scannedFiles: string[] = [];
  const unclassifiedFiles: string[] = [];
  const edges: ArchEdge[] = [];
  const directViolations: ArchViolation[] = [];
  const rawViolations: ArchViolation[] = [];
  const fileLayers = new Map<string, string>();
  const fileContexts = new Map<string, string>();

  for (const filePath of allRepoFiles) {
    if (detectArchLanguage(filePath) === null) continue;
    if (matchesAnyGlob(filePath, excludePaths)) continue;
    if (matchesAnyGlob(filePath, opts.spec.exclude)) continue;
    if (opts.spec.ignore_tests && isTestFile(filePath)) continue;

    let content: string;
    try {
      const absPath = resolve(opts.workspaceDir, filePath);
      const st = lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_INDEX_FILE_BYTES) continue;
      // Check the cap after filtering symlinks, non-regular files, and oversized
      // files (before `readFileSync`) so trailing ineligible entries cannot trigger a
      // false cap warning on a repo with <= MAX_SCAN_FILES eligible files;
      // addressing #136 (review 4653035762).
      if (filesScanned >= MAX_SCAN_FILES) {
        const capMsg = `Architecture scan capped at ${MAX_SCAN_FILES} scanned source files; narrow spec.exclude or root to scan remaining files.`;
        warnings.push(capMsg);
        void logger.warn(capMsg);
        break;
      }
      content = readFileSync(absPath, 'utf-8');
    } catch {
      continue; // deleted or unreadable symlink in dirty working tree
    }

    filesScanned += 1;
    const normFile = normalizePath(filePath);
    scannedFiles.push(normFile);

    const fileRes = evaluateFileArchitectureDetailed({
      filePath: normFile,
      content,
      spec: opts.spec,
      resolveCtx,
    });

    if (fileRes.sourceLayer) {
      layersMatched += 1;
      fileLayers.set(normFile, fileRes.sourceLayer.name);
    } else if (hasLayerRules) {
      unclassifiedFiles.push(normFile);
    }
    if (fileRes.sourceContext) {
      contextsMatched += 1;
      fileContexts.set(normFile, fileRes.sourceContext.context);
    }

    for (const resolved of fileRes.resolvedImports) {
      if (!resolved.resolvedPath) continue;
      const targetNorm = normalizePath(resolved.resolvedPath);
      if (!fileLayers.has(targetNorm)) {
        const targetLayer = classifyLayer(targetNorm, opts.spec);
        if (targetLayer) fileLayers.set(targetNorm, targetLayer.name);
      }
      if (!fileContexts.has(targetNorm) && opts.spec.contexts) {
        const targetCtx = extractContext(targetNorm, opts.spec.contexts.pattern);
        if (targetCtx) fileContexts.set(targetNorm, targetCtx.context);
      }
      edges.push({
        fromFile: normFile,
        toFile: targetNorm,
        line: resolved.line,
        specifier: resolved.specifier,
        snippet: resolved.snippet,
        isReExport: resolved.isReExport === true,
        isTypeOnly: resolved.isTypeOnly === true,
      });
    }

    for (const v of fileRes.violations) {
      directViolations.push(v);
      rawViolations.push(v);
    }
  }

  for (const v of detectCycleViolations(edges, opts.spec)) {
    rawViolations.push(v);
  }
  for (const v of detectBarrelViolations(edges, opts.spec, directViolations)) {
    rawViolations.push(v);
  }
  for (const v of detectCouplingBudgetViolations(edges, scannedFiles, opts.spec)) {
    rawViolations.push(v);
  }

  if (hasLayerRules && filesScanned > 0 && layersMatched === 0) {
    const zeroMsg =
      'Warning: 0 files matched any configured layer glob. Verify `root` or `layers.*.paths`.';
    warnings.push(zeroMsg);
    void logger.warn(zeroMsg);
  }

  const unmappedPolicy =
    opts.spec.unmapped_policy ?? (opts.spec.strict_layers ? 'forbid' : 'ignore');
  if (hasLayerRules && unclassifiedFiles.length > 0) {
    if (unmappedPolicy === 'warn') {
      const sample = unclassifiedFiles.slice(0, 5).join(', ');
      const suffix = unclassifiedFiles.length > 5 ? ` (+${unclassifiedFiles.length - 5} more)` : '';
      const msg = `${unclassifiedFiles.length} source file(s) did not match any configured architecture layer: ${sample}${suffix}.`;
      warnings.push(msg);
      void logger.warn(msg);
    } else if (unmappedPolicy === 'forbid') {
      for (const unmappedPath of unclassifiedFiles) {
        const rule_id = 'arch:unmapped-layer';
        rawViolations.push({
          rule_id,
          file_path: unmappedPath,
          line: 1,
          severity: opts.spec.severity,
          title: 'Source file does not belong to any configured architecture layer',
          description: `\`${unmappedPath}\` matched none of the configured layer globs under preset \`${opts.spec.preset}\` with strict layer mapping enabled. Assign it to a layer or exclude it via \`architecture.exclude\`.`,
          fingerprint: fingerprintOf(rule_id, unmappedPath, unmappedPath, 0),
          specifier: unmappedPath,
          snippet: unmappedPath,
        });
      }
    }
  }

  return {
    filesScanned,
    layersMatched,
    contextsMatched,
    hasLayerRules,
    unclassifiedFiles,
    unclassifiedDirs: summarizeUnclassifiedDirs(unclassifiedFiles),
    warnings,
    edges,
    rawViolations,
    fileLayers,
    fileContexts,
  };
}

export async function runRepoArchitectureCheck(
  opts: RepoArchCheckOptions,
): Promise<RepoArchCheckResult> {
  const started = Date.now();
  const failOn: Severity = opts.failOn ?? 'minor';
  const scan = scanRepoArchitecture(opts);

  const ignoreList = loadLocalIgnoreList(
    opts.workspaceDir,
    opts.ignoreFilePath ?? '.vor/security-ignore.yml',
  );
  const useBaseline = opts.useBaseline !== false;
  const baselinePath = opts.baselinePath ?? opts.spec.baseline_file ?? DEFAULT_BASELINE_FILE;
  const baseline = useBaseline
    ? loadArchBaseline(opts.workspaceDir, baselinePath)
    : new Set<string>();

  let suppressedByIgnore = 0;
  let suppressedByBaseline = 0;
  const violations: ArchViolation[] = [];
  const allFingerprints: string[] = [];

  for (const v of scan.rawViolations) {
    const probe = violationToIgnoreProbe(v);
    const ignoreMatch = ignoreList.matches(probe);
    if (ignoreMatch.ignored) {
      suppressedByIgnore += 1;
      if (ignoreMatch.expired) {
        void logger.notice(expiredIgnoreNotice('architecture', probe, ignoreMatch));
      }
      continue;
    }

    allFingerprints.push(v.fingerprint);

    if (baseline.has(v.fingerprint)) {
      suppressedByBaseline += 1;
      continue;
    }

    violations.push(v);
  }

  const activeSet = new Set(allFingerprints);
  const staleBaselineCount =
    useBaseline && baseline.size > 0 ? [...baseline].filter((fp) => !activeSet.has(fp)).length : 0;

  violations.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    const pathDiff = a.file_path.localeCompare(b.file_path);
    if (pathDiff !== 0) return pathDiff;
    return a.line - b.line;
  });

  const passed = !violations.some((v) => SEVERITY_RANK[v.severity] >= SEVERITY_RANK[failOn]);
  const unmappedPolicy =
    opts.spec.unmapped_policy ?? (opts.spec.strict_layers ? 'forbid' : 'ignore');

  return {
    preset: opts.spec.preset,
    files_scanned: scan.filesScanned,
    layers_matched: scan.layersMatched,
    contexts_matched: scan.contextsMatched,
    unclassified_files: scan.unclassifiedFiles.length,
    unclassified_files_count: scan.unclassifiedFiles.length,
    unclassified_dirs: scan.unclassifiedDirs,
    ...(scan.unclassifiedFiles.length > 0 && unmappedPolicy !== 'ignore'
      ? { unclassified_paths: scan.unclassifiedFiles.slice(0, 50) }
      : {}),
    ...(scan.warnings.length > 0 ? { warnings: scan.warnings } : {}),
    suppressed_by_ignore: suppressedByIgnore,
    suppressed_by_baseline: suppressedByBaseline,
    stale_baseline_count: staleBaselineCount,
    violations,
    all_fingerprints: allFingerprints,
    passed,
    fail_on: failOn,
    duration_ms: Date.now() - started,
  };
}

export async function buildRepoArchitectureGraph(
  opts: Omit<RepoArchCheckOptions, 'baselinePath' | 'useBaseline' | 'failOn'>,
): Promise<RepoArchGraphResult> {
  const started = Date.now();
  const scan = scanRepoArchitecture(opts);

  const violationsByLoc = new Map<string, ArchViolation[]>();
  const aggregateViolationsByEdgeKey = new Map<string, ArchViolation[]>();
  for (const v of scan.rawViolations) {
    const locKey = `${v.file_path}:${v.line}:${v.specifier}`;
    const list = violationsByLoc.get(locKey) ?? [];
    list.push(v);
    violationsByLoc.set(locKey, list);

    if (v.source_layer && v.target_layer) {
      const k = `layer:${v.source_layer}->${v.target_layer}`;
      const agg = aggregateViolationsByEdgeKey.get(k) ?? [];
      agg.push(v);
      aggregateViolationsByEdgeKey.set(k, agg);
    }
    if (v.source_context && v.target_context && v.source_context !== v.target_context) {
      const k = `context:${v.source_context}->${v.target_context}`;
      const agg = aggregateViolationsByEdgeKey.get(k) ?? [];
      agg.push(v);
      aggregateViolationsByEdgeKey.set(k, agg);
    }
  }

  interface MutableEdge {
    from: string;
    to: string;
    kind: 'layer' | 'context';
    count: number;
    violating_count: number;
    ruleIds: Set<string>;
    sampleFiles: Set<string>;
  }

  const edgeMap = new Map<string, MutableEdge>();
  const addEdgeHit = (
    kind: 'layer' | 'context',
    from: string,
    to: string,
    edge: ArchEdge,
    matchedViolations: ArchViolation[],
  ): void => {
    const key = `${kind}:${from}->${to}`;
    let entry = edgeMap.get(key);
    if (!entry) {
      entry = {
        from,
        to,
        kind,
        count: 0,
        violating_count: 0,
        ruleIds: new Set<string>(),
        sampleFiles: new Set<string>(),
      };
      edgeMap.set(key, entry);
    }
    entry.count += 1;
    if (matchedViolations.length > 0) {
      entry.violating_count += matchedViolations.length;
      for (const mv of matchedViolations) {
        entry.ruleIds.add(mv.rule_id);
      }
    }
    if (entry.sampleFiles.size < 5) {
      entry.sampleFiles.add(edge.fromFile);
    }
  };

  for (const edge of scan.edges) {
    const locViolations =
      violationsByLoc.get(`${edge.fromFile}:${edge.line}:${edge.specifier}`) ?? [];
    const fromLayer = scan.fileLayers.get(edge.fromFile);
    const toLayer = scan.fileLayers.get(edge.toFile);
    if (fromLayer && toLayer) {
      const layerViolations = locViolations.filter(
        (v) =>
          v.rule_id.startsWith('arch:layer:') ||
          v.rule_id.startsWith('arch:rule:') ||
          v.rule_id.startsWith('arch:barrel-'),
      );
      if (fromLayer !== toLayer || layerViolations.length > 0) {
        addEdgeHit('layer', fromLayer, toLayer, edge, layerViolations);
      }
    }

    const fromCtx = scan.fileContexts.get(edge.fromFile);
    const toCtx = scan.fileContexts.get(edge.toFile);
    if (fromCtx && toCtx && fromCtx !== toCtx) {
      const ctxViolations = locViolations.filter(
        (v) => v.rule_id === 'arch:context-boundary' || v.rule_id.startsWith('arch:barrel-'),
      );
      addEdgeHit('context', fromCtx, toCtx, edge, ctxViolations);
    }
  }

  for (const [key, aggViolations] of aggregateViolationsByEdgeKey) {
    const existing = edgeMap.get(key);
    if (!existing) continue;
    for (const v of aggViolations) {
      if (v.rule_id.startsWith('arch:cycle:')) {
        existing.violating_count += 1;
        existing.ruleIds.add(v.rule_id);
      }
    }
  }

  const edges: RepoArchGraphEdge[] = Array.from(edgeMap.values())
    .map((e) => ({
      from: e.from,
      to: e.to,
      kind: e.kind,
      count: e.count,
      violating_count: e.violating_count,
      rule_ids: Array.from(e.ruleIds).sort(),
      sample_files: Array.from(e.sampleFiles).sort(),
    }))
    .sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
    );

  const layers = Array.from(
    new Set([...Object.keys(opts.spec.layers), ...scan.fileLayers.values()]),
  ).sort();
  const contexts = Array.from(new Set(scan.fileContexts.values())).sort();

  return {
    preset: opts.spec.preset,
    files_scanned: scan.filesScanned,
    layers_matched: scan.layersMatched,
    contexts_matched: scan.contextsMatched,
    layers,
    contexts,
    edges,
    unclassified_files_count: scan.unclassifiedFiles.length,
    unclassified_dirs: scan.unclassifiedDirs,
    violations_count: scan.rawViolations.length,
    duration_ms: Date.now() - started,
  };
}

export function explainFileArchitecture(
  workspaceDir: string,
  filePath: string,
  spec: ResolvedArchitectureSpec,
  excludePaths: readonly string[] = [],
  knownFiles?: ReadonlySet<string>,
  workspaceResolveLoader?: WorkspaceResolveLoader,
): FileArchitectureExplanation {
  const root = resolve(workspaceDir);
  const rawRel = isAbsolute(filePath) ? relative(root, filePath) : filePath;
  if (!isSafeRelativePath(workspaceDir, rawRel)) {
    throw new ConfigError(`File path '${filePath}' escapes workspace root.`);
  }
  const relPath = normalizePath(rawRel);

  const language = detectArchLanguage(relPath);
  const layerMatch = classifyLayer(relPath, spec);
  const contextMatch = spec.contexts ? extractContext(relPath, spec.contexts.pattern) : null;

  let ignoredReason: FileArchitectureExplanation['ignored_reason'] = null;
  if (language === null) ignoredReason = 'unsupported_language';
  else if (spec.ignore_tests && isTestFile(relPath)) ignoredReason = 'test_file';
  else if (matchesAnyGlob(relPath, excludePaths) || matchesAnyGlob(relPath, spec.exclude)) {
    ignoredReason = 'excluded';
  }

  const layerSummary = layerMatch
    ? {
        name: layerMatch.name,
        ...(layerMatch.def.description ? { description: layerMatch.def.description } : {}),
        ...(layerMatch.def.can_import ? { can_import: layerMatch.def.can_import } : {}),
        ...(layerMatch.def.cannot_import ? { cannot_import: layerMatch.def.cannot_import } : {}),
        ...(layerMatch.def.forbid_packages
          ? { forbid_packages: layerMatch.def.forbid_packages }
          : {}),
        ...(layerMatch.def.allow_packages ? { allow_packages: layerMatch.def.allow_packages } : {}),
      }
    : null;

  if (language === null) {
    return {
      file_path: relPath,
      language,
      ignored_reason: ignoredReason,
      layer: layerSummary,
      context: contextMatch,
      imports: [],
    };
  }

  const resolvedKnownFiles = knownFiles ?? new Set(enumerateRepoFiles(workspaceDir));
  const resolveCtx = workspaceResolveLoader
    ? workspaceResolveLoader(workspaceDir, { knownFiles: resolvedKnownFiles })
    : { workspaceDir, knownFiles: resolvedKnownFiles };
  if (language === 'csharp') {
    resolveCtx.csharpNamespaces = buildCSharpNamespaceIndex(workspaceDir, resolvedKnownFiles);
  } else if (language === 'kotlin') {
    resolveCtx.kotlinSymbols = buildKotlinSymbolIndex(workspaceDir, resolvedKnownFiles);
  }
  let content: string;
  try {
    content = readFileSync(resolve(root, relPath), 'utf-8');
  } catch (err) {
    throw new ConfigError(
      `Cannot read file '${relPath}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const { imports, meta } = extractImports(relPath, content);
  const allViolations = evaluateFileArchitecture({
    filePath: relPath,
    content,
    spec: { ...spec, ignore_tests: false, exclude: [] },
    resolveCtx,
  });

  const explainedImports: ExplainedImport[] = resolveImports(
    imports,
    relPath,
    resolveCtx,
    meta,
  ).map((resolved) => {
    const targetLayer = resolved.resolvedPath
      ? (classifyLayer(resolved.resolvedPath, spec)?.name ?? null)
      : null;
    const targetContext =
      spec.contexts && resolved.resolvedPath
        ? (extractContext(resolved.resolvedPath, spec.contexts.pattern)?.context ?? null)
        : null;
    const lineViolations = allViolations.filter(
      (v) => v.line === resolved.line && v.specifier === resolved.specifier,
    );
    return {
      line: resolved.line,
      specifier: resolved.specifier,
      ...(resolved.resolvedPath ? { resolved_path: resolved.resolvedPath } : {}),
      ...(resolved.packageName ? { package_name: resolved.packageName } : {}),
      target_layer: targetLayer,
      target_context: targetContext,
      violations: lineViolations,
    };
  });

  return {
    file_path: relPath,
    language,
    ignored_reason: ignoredReason,
    layer: layerSummary,
    context: contextMatch,
    imports: explainedImports,
  };
}
