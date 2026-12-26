/**
 * Repository layout and manifest inspection for `vor arch init --detect`.
 * Scores built-in presets by layer/context coverage and suggests excludes or
 * a tailored `custom` layer map when no built-in preset matches well.
 */

import { DEFAULT_CONFIG } from '../config/defaults.js';
import type { ArchitecturePresetId } from '../config/types.js';
import { classifyLayer } from './evaluator.js';
import { extractContext, isTestFile, matchesAnyGlob, normalizePath } from './glob.js';
import { detectArchLanguage, type ArchLanguage } from './imports.js';
import { generateStarterYaml, resolveArchitectureSpec } from './presets.js';
import { enumerateRepoFiles } from './repo-scan.js';

export interface PresetCandidateScore {
  preset: ArchitecturePresetId;
  matched_files: number;
  total_source_files: number;
  coverage: number;
  matched_layers: number;
  matched_contexts: number;
}

export interface DetectedArchitectureRecommendation {
  preset: ArchitecturePresetId;
  root?: string;
  languages: ArchLanguage[];
  manifests: string[];
  total_source_files: number;
  matched_files: number;
  coverage: number;
  suggested_excludes: string[];
  candidates: PresetCandidateScore[];
  custom_layers?: Record<string, { paths: string[]; can_import?: string[] }>;
  yaml: string;
}

const KNOWN_MANIFESTS = new Set([
  'tsconfig.json',
  'package.json',
  'go.mod',
  'Cargo.toml',
  'pyproject.toml',
  'pubspec.yaml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
]);

const CANDIDATE_ROOTS = ['src', 'lib', 'app', 'pkg', 'internal', 'packages'] as const;

const AUXILIARY_DIRS = new Set([
  'scripts',
  'e2e',
  'fixtures',
  'migrations',
  'generated',
  'site',
  'docs',
  'examples',
]);

const BUILTIN_PRESETS: readonly Exclude<ArchitecturePresetId, 'custom'>[] = [
  'hexagonal',
  'ddd',
  'clean',
  'layered',
  'modular-monolith',
];

function detectRootDirectory(sourceFiles: readonly string[]): string | undefined {
  if (sourceFiles.length === 0) return undefined;
  let bestRoot: string | undefined;
  let bestCount = 0;
  for (const root of CANDIDATE_ROOTS) {
    const count = sourceFiles.filter((f) => f.startsWith(`${root}/`)).length;
    if (count > bestCount) {
      bestCount = count;
      bestRoot = root;
    }
  }
  if (bestRoot && bestCount / sourceFiles.length >= 0.6) {
    return bestRoot;
  }
  return undefined;
}

function inferCustomLayers(
  sourceFiles: readonly string[],
  root?: string,
): Record<string, { paths: string[]; can_import?: string[] }> | undefined {
  const dirCounts = new Map<string, number>();
  for (const f of sourceFiles) {
    const rel = root && f.startsWith(`${root}/`) ? f.slice(root.length + 1) : f;
    const parts = rel.split('/').filter(Boolean);
    if (parts.length < 2) continue;
    const top = parts[0]!;
    if (!/^[A-Za-z0-9_-]+$/.test(top)) continue;
    dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1);
  }
  const ranked = Array.from(dirCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6);
  if (ranked.length === 0) return undefined;

  const layers: Record<string, { paths: string[]; can_import?: string[] }> = {};
  for (const [dirName] of ranked) {
    const safeName = dirName.replace(/[^A-Za-z0-9_-]/g, '_');
    const glob = root ? `${root}/${dirName}/**` : `${dirName}/**`;
    layers[safeName] = { paths: [glob], can_import: [safeName] };
  }
  return layers;
}

export function detectRepoArchitecture(
  workspaceDir: string,
  opts: { root?: string } = {},
): DetectedArchitectureRecommendation {
  const allFiles = enumerateRepoFiles(workspaceDir);
  const manifests: string[] = [];
  const languages = new Set<ArchLanguage>();
  const sourceFiles: string[] = [];

  for (const rawPath of allFiles) {
    const norm = normalizePath(rawPath);
    const base = norm.split('/').pop() ?? norm;
    if (KNOWN_MANIFESTS.has(base) || base.endsWith('.csproj')) {
      if (!manifests.includes(norm)) manifests.push(norm);
    }
    const lang = detectArchLanguage(norm);
    if (!lang) continue;
    if (isTestFile(norm)) continue;
    languages.add(lang);
    sourceFiles.push(norm);
  }
  manifests.sort();

  const root = opts.root ? normalizePath(opts.root) : detectRootDirectory(sourceFiles);
  const auxDirsFound = new Set<string>();
  for (const f of sourceFiles) {
    const top = f.split('/')[0];
    if (!top || top === root) continue;
    if (AUXILIARY_DIRS.has(top)) {
      auxDirsFound.add(`${top}/**`);
    }
  }
  const suggestedExcludes = Array.from(auxDirsFound).sort();

  const scopedSources =
    suggestedExcludes.length > 0
      ? sourceFiles.filter((f) => !matchesAnyGlob(f, suggestedExcludes))
      : sourceFiles;
  const evalFiles = scopedSources.length > 0 ? scopedSources : sourceFiles;

  const candidates: PresetCandidateScore[] = BUILTIN_PRESETS.map((preset) => {
    const spec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset,
      ...(root !== undefined ? { root } : {}),
      exclude: suggestedExcludes,
    });
    let matched = 0;
    const hitLayers = new Set<string>();
    const hitContexts = new Set<string>();
    for (const f of evalFiles) {
      const layer = classifyLayer(f, spec);
      const ctx = spec.contexts ? extractContext(f, spec.contexts.pattern) : null;
      if (layer) hitLayers.add(layer.name);
      if (ctx) hitContexts.add(ctx.context);
      if (layer || ctx) matched += 1;
    }
    return {
      preset,
      matched_files: matched,
      total_source_files: evalFiles.length,
      coverage: evalFiles.length > 0 ? matched / evalFiles.length : 0,
      matched_layers: hitLayers.size,
      matched_contexts: hitContexts.size,
    };
  });

  const rankedCandidates = [...candidates].sort((a, b) => {
    const multiA = a.matched_layers >= 2 || a.matched_contexts >= 2 ? 1 : 0;
    const multiB = b.matched_layers >= 2 || b.matched_contexts >= 2 ? 1 : 0;
    if (multiB !== multiA) return multiB - multiA;
    if (b.coverage !== a.coverage) return b.coverage - a.coverage;
    const structureA = a.matched_layers + a.matched_contexts;
    const structureB = b.matched_layers + b.matched_contexts;
    if (structureB !== structureA) return structureB - structureA;
    return 0;
  });

  const best = rankedCandidates[0];
  const useBuiltin =
    best !== undefined &&
    best.matched_files > 0 &&
    (best.matched_layers >= 2 || best.matched_contexts >= 2 || best.coverage >= 0.25);

  const chosenPreset: ArchitecturePresetId = useBuiltin ? best.preset : 'custom';
  const customLayers = chosenPreset === 'custom' ? inferCustomLayers(evalFiles, root) : undefined;

  let matchedFiles = best?.matched_files ?? 0;
  let coverage = best?.coverage ?? 0;
  if (chosenPreset === 'custom' && customLayers) {
    const customSpec = resolveArchitectureSpec({
      ...DEFAULT_CONFIG.architecture,
      enabled: true,
      preset: 'custom',
      layers: customLayers,
      exclude: suggestedExcludes,
    });
    matchedFiles = evalFiles.filter((f) => classifyLayer(f, customSpec) !== null).length;
    coverage = evalFiles.length > 0 ? matchedFiles / evalFiles.length : 0;
  }

  const pct = Math.round(coverage * 100);
  const langList = Array.from(languages).sort();
  const detectedComment =
    `Generated by \`vor arch init --detect\` ` +
    `(languages: ${langList.join(', ') || 'none'}, coverage: ${matchedFiles}/${evalFiles.length} = ${pct}%)`;

  const yaml = generateStarterYaml(chosenPreset, {
    ...(root !== undefined ? { root } : {}),
    ...(suggestedExcludes.length > 0 ? { exclude: suggestedExcludes } : {}),
    ...(customLayers !== undefined ? { customLayers } : {}),
    detectedComment,
  });

  return {
    preset: chosenPreset,
    ...(root !== undefined ? { root } : {}),
    languages: langList,
    manifests,
    total_source_files: evalFiles.length,
    matched_files: matchedFiles,
    coverage,
    suggested_excludes: suggestedExcludes,
    candidates: rankedCandidates,
    ...(customLayers !== undefined ? { custom_layers: customLayers } : {}),
    yaml,
  };
}
