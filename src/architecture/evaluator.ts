/**
 * Pure architecture rule evaluation engine.
 *
 * Evaluates a single file's extracted + resolved imports against a
 * {@link ResolvedArchitectureSpec} across:
 *   1. Layer dependency rules (`can_import` / `cannot_import`)
 *   2. Layer package restrictions (`forbid_packages` / `allow_packages`)
 *   3. Bounded-context / module isolation (`contexts`)
 *   4. Custom repo rules (`rules`)
 */

import { createHash } from 'node:crypto';
import type { ArchitectureLayerDef } from '../config/types.js';
import type { Severity } from '../types.js';
import {
  extractContext,
  globSpecificity,
  isTestFile,
  matchesAnyGlob,
  matchesGlob,
  normalizePath,
  parseNegatedGlob,
  type ContextMatch,
} from './glob.js';
import {
  detectArchLanguage,
  extractImports,
  resolveImports,
  type ResolvedImport,
  type WorkspaceResolveContext,
} from './imports.js';
import type { ResolvedArchitectureSpec } from './presets.js';

export interface ArchViolation {
  rule_id: string;
  file_path: string;
  line: number;
  severity: Severity;
  title: string;
  description: string;
  fingerprint: string;
  specifier: string;
  snippet: string;
  source_layer?: string;
  target_layer?: string;
  source_context?: string;
  target_context?: string;
}

export interface EvaluateFileInput {
  filePath: string;
  content: string;
  spec: ResolvedArchitectureSpec;
  resolveCtx: WorkspaceResolveContext;
  /** Optional line filter (e.g. PR `added_lines`) so only changed imports fire. */
  onlyLines?: ReadonlySet<number>;
}

export interface EvaluateFileResult {
  violations: ArchViolation[];
  resolvedImports: ResolvedImport[];
  sourceLayer: LayerMatch | null;
  sourceContext: ContextMatch | null;
}

export interface LayerMatch {
  name: string;
  def: ArchitectureLayerDef;
}

function isDirectoryTarget(normPath: string): boolean {
  // Directory/namespace targets (including dotted .NET project folders such as
  // `src/Acme.Infrastructure`) probe `${norm}/index` so subtree globs (`/**`) match.
  return (
    detectArchLanguage(normPath) === null &&
    !/\.(?:json|ya?ml|md|txt|toml|xml|csproj|fsproj|sln|lock|mod|sum)$/i.test(normPath)
  );
}

function matchesTargetGlob(filePath: string, pattern: string, forceDir = false): boolean {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  const isDir = forceDir || isDirectoryTarget(norm);
  return matchesGlob(norm, pattern) || (isDir && matchesGlob(`${norm}/index`, pattern));
}

function matchesTargetPatterns(
  filePath: string,
  patterns: readonly string[],
  forceDir = false,
): boolean {
  const norm = normalizePath(filePath);
  if (!norm || patterns.length === 0) return false;
  const isDir = forceDir || isDirectoryTarget(norm);
  let matchedPositive = false;
  for (const raw of patterns) {
    const { negated, pattern } = parseNegatedGlob(raw);
    if (!pattern) continue;
    const hit = matchesTargetGlob(norm, pattern, isDir);
    if (negated) {
      if (hit) return false;
    } else if (hit) {
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

function matchesLayerPath(filePath: string, patterns: readonly string[]): number {
  const norm = normalizePath(filePath);
  if (!norm) return -1;
  const isDir = isDirectoryTarget(norm);
  let best = -1;
  for (const raw of patterns) {
    const { negated, pattern } = parseNegatedGlob(raw);
    if (!pattern) continue;
    const hit = matchesGlob(norm, pattern) || (isDir && matchesGlob(`${norm}/index`, pattern));
    if (negated) {
      // Any `!pattern` exclusion opts this file out of the entire layer even if
      // another positive glob in `paths` matched it (for example a composition root).
      if (hit) return -1;
      continue;
    }
    if (hit) {
      const score = globSpecificity(pattern);
      if (score > best) best = score;
    }
  }
  return best;
}

/**
 * Classify `filePath` into its most specific matching layer.
 * Ties in glob specificity preserve layer declaration order.
 */
export function classifyLayer(filePath: string, spec: ResolvedArchitectureSpec): LayerMatch | null {
  let best: LayerMatch | null = null;
  let bestScore = -1;
  for (const [name, def] of Object.entries(spec.layers)) {
    const score = matchesLayerPath(filePath, def.paths);
    if (score >= 0 && score > bestScore) {
      bestScore = score;
      best = { name, def };
    }
  }
  return best;
}

/**
 * Match an import specifier or package name against a pattern. A trailing `*` is
 * a literal prefix wildcard (use `@scope/*` to restrict to one npm scope).
 */
export function matchesPackagePattern(
  packageName: string,
  rawSpecifier: string,
  pattern: string,
): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p.endsWith('*')) {
    const prefix = p.slice(0, -1);
    return packageName.startsWith(prefix) || rawSpecifier.startsWith(prefix);
  }
  return packageName === p || rawSpecifier === p || rawSpecifier.startsWith(`${p}/`);
}

export function fingerprintOf(
  rule_id: string,
  file_path: string,
  specifier: string,
  occurrence: number,
): string {
  // Line-number-independent so baselines stay stable across unrelated edits.
  return createHash('sha256')
    .update(`${rule_id}:${file_path}:${specifier}:${occurrence}`)
    .digest('hex')
    .slice(0, 12);
}

/** Expose `contexts.shared` test for graph analysis so cycle checks exclude shared kernel modules. */
export function isSharedContextRoot(contextRoot: string, spec: ResolvedArchitectureSpec): boolean {
  return (
    spec.contexts?.shared !== undefined &&
    matchesTargetPatterns(contextRoot, spec.contexts.shared, true)
  );
}

const DEFAULT_PUBLIC_API_PATTERNS = [
  'index.*',
  '__init__.py',
  'mod.rs',
  'lib.rs',
  'public/**',
  'contracts/**',
  'api/**',
];

function matchesAnyTarget(
  target: string,
  resolvedPath: string | undefined,
  targetLayer: LayerMatch | null,
): boolean {
  if (targetLayer && target === targetLayer.name) return true;
  if (!resolvedPath) return false;
  return matchesTargetGlob(resolvedPath, target);
}

const ROOT_ENTRYPOINT_PROBES = ['index', 'index.ts', '__init__.py', 'mod.rs', 'lib.rs'] as const;

function hasNegatedGlobMatch(filePath: string, patterns: readonly string[]): boolean {
  const norm = normalizePath(filePath);
  if (!norm) return false;
  for (const raw of patterns) {
    const { negated, pattern } = parseNegatedGlob(raw);
    if (!negated || !pattern) continue;
    if (matchesTargetGlob(norm, pattern, true)) return true;
  }
  return false;
}

function allowsRootEntrypoint(publicGlobs: readonly string[]): boolean {
  if (hasNegatedGlobMatch('index', publicGlobs)) return false;
  return ROOT_ENTRYPOINT_PROBES.some((probe) => matchesTargetPatterns(probe, publicGlobs));
}

function matchesRuleTargetList(
  targets: readonly string[],
  resolvedPath: string | undefined,
  targetLayer: LayerMatch | null,
): boolean {
  let matchedPositive = false;
  for (const raw of targets) {
    const { negated, pattern } = parseNegatedGlob(raw);
    if (!pattern) continue;
    const hit = matchesAnyTarget(pattern, resolvedPath, targetLayer);
    if (negated) {
      if (hit) return false;
    } else if (hit) {
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

function matchesRuleFromList(
  fromList: readonly string[],
  normFile: string,
  sourceLayer: LayerMatch | null,
): boolean {
  let matchedPositive = false;
  for (const raw of fromList) {
    const { negated, pattern } = parseNegatedGlob(raw);
    if (!pattern) continue;
    const hit =
      (sourceLayer !== null && pattern === sourceLayer.name) || matchesGlob(normFile, pattern);
    if (negated) {
      if (hit) return false;
    } else if (hit) {
      matchedPositive = true;
    }
  }
  return matchedPositive;
}

export interface EvaluateResolvedImportParams {
  normFile: string;
  sourceLayer: LayerMatch | null;
  sourceCtx: ContextMatch | null;
  resolved: ResolvedImport;
  spec: ResolvedArchitectureSpec;
  /** Optional annotation for transitive barrel re-export violations (e.g. `src/index.ts -> infra/db.ts`). */
  viaChain?: string;
  /** Skip bounded-context checks when the consumer legitimately imported through the target context's public facade. */
  skipContextBoundary?: boolean;
  emitViolation: (v: Omit<ArchViolation, 'fingerprint'>) => void;
}

/**
 * Determine whether `targetPath` is a permitted cross-context `public_api` facade
 * when imported by `sourceCtx` (used to preserve public context facades during barrel tracing).
 */
export function isPermittedContextFacade(
  sourceCtx: ContextMatch,
  targetPath: string,
  spec: ResolvedArchitectureSpec,
): ContextMatch | null {
  if (!spec.contexts) return null;
  const targetCtx = extractContext(targetPath, spec.contexts.pattern);
  if (!targetCtx || targetCtx.contextRoot === sourceCtx.contextRoot) return null;
  if (isSharedContextRoot(targetCtx.contextRoot, spec)) return null;

  const allowDeps =
    spec.contexts.allow_dependencies?.[sourceCtx.contextRoot] ??
    spec.contexts.allow_dependencies?.[sourceCtx.context];
  if (
    allowDeps !== undefined &&
    !allowDeps.includes(targetCtx.contextRoot) &&
    !allowDeps.includes(targetCtx.context)
  ) {
    return null;
  }

  const publicGlobs = spec.contexts.public_api ?? DEFAULT_PUBLIC_API_PATTERNS;
  const allowPublicApi = spec.contexts.allow_public_api_imports !== false;
  if (!allowPublicApi) return null;

  const isRootEntrypoint = targetCtx.relativePath === '' || targetCtx.relativePath === 'index';
  const isPublicTarget =
    matchesTargetPatterns(targetCtx.relativePath, publicGlobs) ||
    (isRootEntrypoint && allowsRootEntrypoint(publicGlobs));

  return isPublicTarget ? targetCtx : null;
}

/**
 * Evaluate a single resolved import edge against layer, package, bounded-context,
 * and custom rules. Reused by both direct file evaluation and transitive barrel tracing.
 */
export function evaluateResolvedImportRules(params: EvaluateResolvedImportParams): void {
  const {
    normFile,
    sourceLayer,
    sourceCtx,
    resolved,
    spec,
    viaChain,
    skipContextBoundary,
    emitViolation,
  } = params;
  const viaNote = viaChain ? ` (via re-export chain \`${viaChain}\`)` : '';
  const targetLayer = resolved.resolvedPath ? classifyLayer(resolved.resolvedPath, spec) : null;
  const allowLayerType =
    resolved.isTypeOnly === true && sourceLayer?.def.allow_type_imports === true;

  // 1. Layer dependency boundary (same-layer imports are always permitted
  // regardless of can_import / cannot_import config).
  if (!allowLayerType && sourceLayer && targetLayer && sourceLayer.name !== targetLayer.name) {
    const forbiddenExplicit = sourceLayer.def.cannot_import?.includes(targetLayer.name) ?? false;
    // An explicit empty allowlist (`can_import: []`) forbids all cross-layer imports.
    const disallowedByAllowlist =
      sourceLayer.def.can_import !== undefined &&
      !sourceLayer.def.can_import.includes(targetLayer.name);

    if (forbiddenExplicit || disallowedByAllowlist) {
      const rule_id = `arch:layer:${sourceLayer.name}-to-${targetLayer.name}`;
      const allowedText =
        sourceLayer.def.can_import === undefined
          ? ''
          : sourceLayer.def.can_import.length > 0
            ? ` Allowed layer dependencies for \`${sourceLayer.name}\`: ${sourceLayer.def.can_import.map((l) => `\`${l}\``).join(', ')}.`
            : ` Layer \`${sourceLayer.name}\` cannot import any other layer (\`can_import: []\`).`;
      emitViolation({
        rule_id,
        file_path: normFile,
        line: resolved.line,
        severity: sourceLayer.def.severity ?? spec.severity,
        title: `Layer '${sourceLayer.name}' cannot import '${targetLayer.name}'`,
        description:
          `\`${normFile}\` (layer \`${sourceLayer.name}\`) imports \`${resolved.specifier}\` ` +
          (resolved.resolvedPath
            ? `(resolved to \`${resolved.resolvedPath}\`${viaNote}, layer \`${targetLayer.name}\`), which violates `
            : `(layer \`${targetLayer.name}\`), which violates `) +
          `the configured \`${spec.preset}\` architecture boundaries.${allowedText}`,
        specifier: resolved.specifier,
        snippet: resolved.snippet,
        source_layer: sourceLayer.name,
        target_layer: targetLayer.name,
      });
    }
  }

  // 2. Layer forbidden external packages
  let matchedForbiddenPackage = false;
  if (
    !allowLayerType &&
    !resolved.resolvedPath &&
    resolved.packageName &&
    sourceLayer?.def.forbid_packages?.length
  ) {
    const matchedPattern = sourceLayer.def.forbid_packages.find((p) =>
      matchesPackagePattern(resolved.packageName!, resolved.specifier, p),
    );
    if (matchedPattern) {
      matchedForbiddenPackage = true;
      emitViolation({
        rule_id: `arch:forbidden-package:${sourceLayer.name}`,
        file_path: normFile,
        line: resolved.line,
        severity: sourceLayer.def.severity ?? spec.severity,
        title: `Forbidden package '${resolved.packageName}' in '${sourceLayer.name}' layer`,
        description:
          `\`${normFile}\` (layer \`${sourceLayer.name}\`) imports package \`${resolved.packageName}\` ` +
          `(matched rule \`${matchedPattern}\`). Pure \`${sourceLayer.name}\` code must remain independent ` +
          `of framework, transport, and persistence libraries; depend on a port/interface instead.`,
        specifier: resolved.specifier,
        snippet: resolved.snippet,
        source_layer: sourceLayer.name,
      });
    }
  }

  // 3. Layer package allowlist (when explicitly configured); skipped when
  // forbid_packages already flagged this import so one import does not emit
  // two separate findings.
  if (
    !allowLayerType &&
    !matchedForbiddenPackage &&
    !resolved.resolvedPath &&
    resolved.packageName &&
    sourceLayer?.def.allow_packages !== undefined
  ) {
    const allowed = sourceLayer.def.allow_packages.some((p) =>
      matchesPackagePattern(resolved.packageName!, resolved.specifier, p),
    );
    if (!allowed) {
      const allowListText =
        sourceLayer.def.allow_packages.length > 0
          ? ` Allowed packages: ${sourceLayer.def.allow_packages.map((p) => `\`${p}\``).join(', ')}.`
          : ' No external packages are permitted in this layer.';
      emitViolation({
        rule_id: `arch:disallowed-package:${sourceLayer.name}`,
        file_path: normFile,
        line: resolved.line,
        severity: sourceLayer.def.severity ?? spec.severity,
        title: `Package '${resolved.packageName}' is not allowlisted for '${sourceLayer.name}'`,
        description:
          `\`${normFile}\` (layer \`${sourceLayer.name}\`) imports external package \`${resolved.packageName}\`, ` +
          `which is outside the layer's \`allow_packages\` policy.${allowListText}`,
        specifier: resolved.specifier,
        snippet: resolved.snippet,
        source_layer: sourceLayer.name,
      });
    }
  }

  // 4. Bounded-context / module boundary check
  const allowContextType =
    resolved.isTypeOnly === true && spec.contexts?.allow_type_imports === true;
  if (
    !skipContextBoundary &&
    !allowContextType &&
    spec.contexts &&
    sourceCtx &&
    resolved.resolvedPath
  ) {
    const targetCtx = extractContext(resolved.resolvedPath, spec.contexts.pattern);
    if (targetCtx && targetCtx.contextRoot !== sourceCtx.contextRoot) {
      // Check `targetCtx.contextRoot` rather than `resolved.resolvedPath` so a
      // nested subfolder inside another bounded context (e.g. `billing/common/internal.ts`)
      // cannot bypass that context's boundary when `**/common/**` is in `shared`.
      const isShared = isSharedContextRoot(targetCtx.contextRoot, spec);

      if (!isShared) {
        const ctxSeverity = spec.contexts.severity ?? spec.severity;
        const allowDeps =
          spec.contexts.allow_dependencies?.[sourceCtx.contextRoot] ??
          spec.contexts.allow_dependencies?.[sourceCtx.context];
        const sameLeafName = targetCtx.context === sourceCtx.context;
        const sourceLabel = sameLeafName ? sourceCtx.contextRoot : sourceCtx.context;
        const targetLabel = sameLeafName ? targetCtx.contextRoot : targetCtx.context;
        const targetAllowed =
          allowDeps !== undefined &&
          (allowDeps.includes(targetCtx.contextRoot) || allowDeps.includes(targetCtx.context));

        if (allowDeps !== undefined && !targetAllowed) {
          const permitted =
            allowDeps.length > 0
              ? ` Allowed context dependencies: ${allowDeps.map((c) => `\`${c}\``).join(', ')}.`
              : ' This context has no allowed cross-context dependencies.';
          emitViolation({
            rule_id: 'arch:context-boundary',
            file_path: normFile,
            line: resolved.line,
            severity: ctxSeverity,
            title: `Context '${sourceLabel}' cannot depend on context '${targetLabel}'`,
            description:
              `\`${normFile}\` (context \`${sourceLabel}\`) imports \`${resolved.resolvedPath}\`${viaNote} ` +
              `(context \`${targetLabel}\`).${permitted}`,
            specifier: resolved.specifier,
            snippet: resolved.snippet,
            source_context: sourceCtx.context,
            target_context: targetCtx.context,
          });
        } else {
          // Both unconfigured contexts and explicitly listed `allow_dependencies` contexts
          // still enforce the target context's `public_api` boundary (`evaluator.test.ts`).
          const publicGlobs = spec.contexts.public_api ?? DEFAULT_PUBLIC_API_PATTERNS;
          const allowPublicApi = spec.contexts.allow_public_api_imports !== false;
          const isRootEntrypoint =
            targetCtx.relativePath === '' || targetCtx.relativePath === 'index';
          const isPublicTarget =
            matchesTargetPatterns(targetCtx.relativePath, publicGlobs) ||
            (isRootEntrypoint && allowsRootEntrypoint(publicGlobs));

          if (!allowPublicApi || !isPublicTarget) {
            emitViolation({
              rule_id: 'arch:context-boundary',
              file_path: normFile,
              line: resolved.line,
              severity: ctxSeverity,
              title: `Cross-context import bypasses '${targetLabel}' public API`,
              description:
                `\`${normFile}\` (context \`${sourceLabel}\`) imports internal path ` +
                `\`${resolved.resolvedPath}\`${viaNote} from context \`${targetLabel}\`. ` +
                (allowPublicApi
                  ? `Import through \`${targetLabel}\`'s public API (${publicGlobs.map((g) => `\`${g}\``).join(', ')}) or shared kernel instead.`
                  : `Direct cross-context imports are disabled; communicate via events or shared contracts.`),
              specifier: resolved.specifier,
              snippet: resolved.snippet,
              source_context: sourceCtx.context,
              target_context: targetCtx.context,
            });
          }
        }
      }
    }
  }

  // 5. Custom rules
  for (const rule of spec.rules) {
    if (resolved.isTypeOnly === true && rule.allow_type_imports === true) continue;
    const fromList = Array.isArray(rule.from) ? rule.from : [rule.from];
    if (!matchesRuleFromList(fromList, normFile, sourceLayer)) continue;

    let violated = false;
    // Matches resolved internal repository paths only; unresolved specifiers
    // (e.g. missing path aliases or external packages) fall through to `forbid_packages`.
    if (rule.forbid_imports?.length && resolved.resolvedPath) {
      violated = matchesRuleTargetList(rule.forbid_imports, resolved.resolvedPath, targetLayer);
    }
    if (
      !violated &&
      rule.forbid_packages?.length &&
      !resolved.resolvedPath &&
      resolved.packageName
    ) {
      violated = rule.forbid_packages.some((p) =>
        matchesPackagePattern(resolved.packageName!, resolved.specifier, p),
      );
    }

    if (violated) {
      emitViolation({
        rule_id: `arch:rule:${rule.id}`,
        file_path: normFile,
        line: resolved.line,
        severity: rule.severity ?? spec.severity,
        title: `Architecture rule '${rule.id}' violated`,
        description: `${rule.reason} (offending import: \`${resolved.specifier}\`${viaNote}).`,
        specifier: resolved.specifier,
        snippet: resolved.snippet,
        ...(sourceLayer ? { source_layer: sourceLayer.name } : {}),
        ...(targetLayer ? { target_layer: targetLayer.name } : {}),
      });
    }
  }
}

export function evaluateFileArchitectureDetailed(input: EvaluateFileInput): EvaluateFileResult {
  const normFile = normalizePath(input.filePath);
  if (!normFile) {
    return { violations: [], resolvedImports: [], sourceLayer: null, sourceContext: null };
  }
  if (input.spec.ignore_tests && isTestFile(normFile)) {
    return { violations: [], resolvedImports: [], sourceLayer: null, sourceContext: null };
  }
  if (matchesAnyGlob(normFile, input.spec.exclude)) {
    return { violations: [], resolvedImports: [], sourceLayer: null, sourceContext: null };
  }

  const sourceLayer = classifyLayer(normFile, input.spec);
  const sourceCtx: ContextMatch | null = input.spec.contexts
    ? extractContext(normFile, input.spec.contexts.pattern)
    : null;

  const { imports, meta } = extractImports(normFile, input.content);
  if (imports.length === 0) {
    return { violations: [], resolvedImports: [], sourceLayer, sourceContext: sourceCtx };
  }

  const allResolved = resolveImports(imports, normFile, input.resolveCtx, meta);
  const activeResolved = input.spec.ignore_tests
    ? allResolved.filter((r) => !r.isTestOnly)
    : allResolved;
  if (activeResolved.length === 0) {
    return { violations: [], resolvedImports: [], sourceLayer, sourceContext: sourceCtx };
  }

  if (input.onlyLines && !activeResolved.some((r) => input.onlyLines!.has(r.line))) {
    return {
      violations: [],
      resolvedImports: activeResolved,
      sourceLayer,
      sourceContext: sourceCtx,
    };
  }

  const violations: ArchViolation[] = [];
  const occCounts = new Map<string, number>();

  const pushViolation = (v: Omit<ArchViolation, 'fingerprint'>): void => {
    const key = `${v.rule_id}:${v.specifier}`;
    const occ = occCounts.get(key) ?? 0;
    // Count occurrence indices across the entire file even when filtering by `onlyLines`,
    // so baseline fingerprints on untouched lines do not collide with new duplicate imports;
    // addressing #4818956232 (review).
    occCounts.set(key, occ + 1);
    if (input.onlyLines && !input.onlyLines.has(v.line)) {
      return;
    }
    violations.push({
      ...v,
      fingerprint: fingerprintOf(v.rule_id, normFile, v.specifier, occ),
    });
  };

  for (const resolved of activeResolved) {
    evaluateResolvedImportRules({
      normFile,
      sourceLayer,
      sourceCtx,
      resolved,
      spec: input.spec,
      emitViolation: pushViolation,
    });
  }

  return {
    violations,
    resolvedImports: activeResolved,
    sourceLayer,
    sourceContext: sourceCtx,
  };
}

export function evaluateFileArchitecture(input: EvaluateFileInput): ArchViolation[] {
  return evaluateFileArchitectureDetailed(input).violations;
}
