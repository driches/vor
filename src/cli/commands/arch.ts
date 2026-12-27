/**
 * `vor arch` CLI command group — repo-wide zero-LLM architecture enforcement,
 * preset inspection, starter config generation, and single-file diagnostics.
 */

import type { Command } from 'commander';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { detectRepoArchitecture } from '../../architecture/detect.js';
import {
  DEFAULT_ARCH_FILE,
  DEFAULT_BASELINE_FILE,
  resolveSafeWorkspaceWritePath,
  resolveWorkspaceArchitectureConfig,
  saveArchBaseline,
} from '../../architecture/loader.js';
import {
  generateStarterYaml,
  listPresets,
  resolveArchitectureSpec,
} from '../../architecture/presets.js';
import {
  buildRepoArchitectureGraph,
  explainFileArchitecture,
  runRepoArchitectureCheck,
  type FileArchitectureExplanation,
  type RepoArchCheckResult,
  type RepoArchGraphEdge,
  type RepoArchGraphResult,
} from '../../architecture/repo-scan.js';
import { architecturePresetSchema } from '../../config/schema.js';
import type { ArchitecturePresetId } from '../../config/types.js';
import type { LocalWorkspacePort, WorkspaceResolveLoader } from '../../ports/runtime.js';
import type { Severity } from '../../types.js';
import { packageVersion } from '../../util/package-version.js';
import { color, out, status } from '../output.js';

type ArchCheckFormat = 'text' | 'json' | 'sarif' | 'github';
type ArchGraphFormat = 'mermaid' | 'dot' | 'json';
type ArchGraphScope = 'all' | 'layers' | 'contexts';

const SEVERITIES: readonly Severity[] = ['critical', 'important', 'minor', 'nit'];

const SEVERITY_COLOR: Record<Severity, Parameters<typeof color>[0]> = {
  critical: 'red',
  important: 'yellow',
  minor: 'blue',
  nit: 'gray',
};

function parsePresetOrExit(raw: string): ArchitecturePresetId {
  const res = architecturePresetSchema.safeParse(raw);
  if (!res.success) {
    status(
      color(
        'red',
        `Invalid preset '${raw}'. Valid presets: hexagonal, ddd, clean, layered, modular-monolith, custom.`,
      ),
    );
    process.exit(2);
  }
  return res.data;
}

function parseSeverityOrExit(raw: string): Severity {
  if ((SEVERITIES as readonly string[]).includes(raw)) {
    return raw as Severity;
  }
  status(
    color('red', `Invalid --fail-on severity '${raw}'. Valid values: ${SEVERITIES.join(', ')}.`),
  );
  process.exit(2);
}

const CHECK_FORMATS: readonly ArchCheckFormat[] = ['text', 'json', 'sarif', 'github'];
const GRAPH_FORMATS: readonly ArchGraphFormat[] = ['mermaid', 'dot', 'json'];
const GRAPH_SCOPES: readonly ArchGraphScope[] = ['all', 'layers', 'contexts'];

function resolveCheckFormatOrExit(
  rawFormat: string | undefined,
  jsonFlag?: boolean,
): ArchCheckFormat {
  if (rawFormat === undefined) {
    return jsonFlag ? 'json' : 'text';
  }
  if (!(CHECK_FORMATS as readonly string[]).includes(rawFormat)) {
    status(
      color('red', `Invalid --format '${rawFormat}'. Valid values: ${CHECK_FORMATS.join(', ')}.`),
    );
    process.exit(2);
  }
  const fmt = rawFormat as ArchCheckFormat;
  if (jsonFlag && fmt !== 'json') {
    status(color('red', `Cannot combine --json with --format ${fmt}.`));
    process.exit(2);
  }
  return fmt;
}

function parseGraphFormatOrExit(raw: string): ArchGraphFormat {
  if ((GRAPH_FORMATS as readonly string[]).includes(raw)) {
    return raw as ArchGraphFormat;
  }
  status(color('red', `Invalid --format '${raw}'. Valid values: ${GRAPH_FORMATS.join(', ')}.`));
  process.exit(2);
}

function parseGraphScopeOrExit(raw: string): ArchGraphScope {
  if ((GRAPH_SCOPES as readonly string[]).includes(raw)) {
    return raw as ArchGraphScope;
  }
  status(color('red', `Invalid --scope '${raw}'. Valid values: ${GRAPH_SCOPES.join(', ')}.`));
  process.exit(2);
}

export function renderArchCheck(result: RepoArchCheckResult): string {
  const lines: string[] = [];
  const badge = result.passed ? color('blue', 'PASS') : color('red', 'FAIL');
  lines.push(`${badge} ${color('bold', `VOR architecture check (${result.preset})`)}`);
  lines.push(
    color(
      'dim',
      `Scanned ${result.files_scanned} file(s) · ${result.layers_matched} matched layer(s) · ` +
        `${result.contexts_matched} matched context(s) · ${result.duration_ms}ms`,
    ),
  );

  if (result.suppressed_by_ignore > 0 || result.suppressed_by_baseline > 0) {
    const bits: string[] = [];
    if (result.suppressed_by_ignore > 0) bits.push(`${result.suppressed_by_ignore} ignored`);
    if (result.suppressed_by_baseline > 0) bits.push(`${result.suppressed_by_baseline} baselined`);
    lines.push(color('dim', `Suppressed: ${bits.join(', ')}`));
  }
  if (result.stale_baseline_count > 0) {
    lines.push(
      color(
        'dim',
        `Stale baseline entries: ${result.stale_baseline_count} (run --update-baseline to prune)`,
      ),
    );
  }
  if (result.unclassified_files_count > 0 && result.unclassified_dirs.length > 0) {
    const topDirs = result.unclassified_dirs
      .slice(0, 5)
      .map((d) => `${d.dir} (${d.count})`)
      .join(', ');
    lines.push(
      color('dim', `Unclassified: ${result.unclassified_files_count} file(s) across ${topDirs}`),
    );
  }

  if (result.warnings && result.warnings.length > 0) {
    for (const warning of result.warnings) {
      lines.push(color('yellow', warning.startsWith('Warning:') ? warning : `Warning: ${warning}`));
    }
  } else if (
    result.layers_matched === 0 &&
    result.contexts_matched === 0 &&
    result.files_scanned > 0
  ) {
    lines.push(
      color(
        'yellow',
        'Warning: 0 files matched any configured layer or bounded-context glob. Verify `root` or `layers.*.paths`.',
      ),
    );
  }

  if (result.violations.length === 0) {
    lines.push('');
    lines.push('No architecture violations found.');
    return lines.join('\n');
  }

  for (const v of result.violations) {
    lines.push('');
    const tag = color(SEVERITY_COLOR[v.severity], `[${v.severity}]`);
    lines.push(`${tag} ${color('bold', v.title)}  ${color('dim', `${v.file_path}:${v.line}`)}`);
    lines.push(color('dim', `  rule: ${v.rule_id} · import: ${v.specifier}`));
    lines.push(`  ${v.description}`);
  }

  lines.push('');
  const statusWord = result.passed ? 'passed' : 'failed';
  lines.push(
    `${result.violations.length} violation(s) found (${statusWord} against --fail-on ${result.fail_on}).`,
  );
  return lines.join('\n');
}

export function renderArchExplain(info: FileArchitectureExplanation): string {
  const lines: string[] = [];
  lines.push(color('bold', `Architecture profile — ${info.file_path}`));
  lines.push(color('dim', `language: ${info.language ?? 'unsupported'}`));
  if (info.ignored_reason) {
    lines.push(color('yellow', `ignored in normal scans: ${info.ignored_reason}`));
  }

  lines.push('');
  if (info.layer) {
    lines.push(`${color('bold', 'Layer:')} ${info.layer.name}`);
    if (info.layer.description) lines.push(`  ${info.layer.description}`);
    if (info.layer.can_import?.length) {
      lines.push(`  can_import: ${info.layer.can_import.join(', ')}`);
    }
    if (info.layer.cannot_import?.length) {
      lines.push(`  cannot_import: ${info.layer.cannot_import.join(', ')}`);
    }
    if (info.layer.forbid_packages?.length) {
      lines.push(
        `  forbid_packages: ${info.layer.forbid_packages.slice(0, 8).join(', ')}` +
          (info.layer.forbid_packages.length > 8
            ? ` (+${info.layer.forbid_packages.length - 8} more)`
            : ''),
      );
    }
  } else {
    lines.push(`${color('bold', 'Layer:')} (unclassified)`);
  }

  if (info.context) {
    lines.push(
      `${color('bold', 'Context:')} ${info.context.context} (root: ${info.context.contextRoot}, rel: ${info.context.relativePath || '.'})`,
    );
  }

  lines.push('');
  if (info.imports.length === 0) {
    lines.push(color('dim', 'No imports found.'));
    return lines.join('\n');
  }

  lines.push(color('bold', `Imports (${info.imports.length}):`));
  for (const imp of info.imports) {
    const targetDesc = imp.resolved_path
      ? `${imp.resolved_path}${imp.target_layer ? ` [layer: ${imp.target_layer}]` : ''}${imp.target_context ? ` [context: ${imp.target_context}]` : ''}`
      : `pkg:${imp.package_name ?? imp.specifier}`;
    const statusLabel =
      imp.violations.length === 0 ? color('blue', 'OK') : color('red', 'VIOLATION');
    lines.push(`  L${imp.line}  ${statusLabel}  ${imp.specifier} -> ${targetDesc}`);
    for (const v of imp.violations) {
      lines.push(`       ${color('red', `[${v.severity}] ${v.rule_id}`)}: ${v.title}`);
    }
  }

  return lines.join('\n');
}

export function renderArchPresets(): string {
  const presets = listPresets();
  const lines: string[] = [];
  for (const p of presets) {
    lines.push(`${color('bold', p.id)} — ${p.name}`);
    lines.push(`  ${p.summary}`);
    const layerNames = Object.keys(p.layers);
    if (layerNames.length > 0) {
      lines.push(color('dim', `  layers: ${layerNames.join(', ')}`));
    }
    if (p.contexts) {
      lines.push(color('dim', `  contexts: ${p.contexts.pattern}`));
    }
    if (p.principles.length > 0) {
      lines.push(color('dim', `  semantic principles: ${p.principles.length}`));
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

export interface ArchCommandDeps {
  workspace: LocalWorkspacePort;
  workspaceResolveLoader?: WorkspaceResolveLoader;
}

function sarifLevel(severity: Severity): 'error' | 'warning' | 'note' {
  if (severity === 'critical' || severity === 'important') return 'error';
  if (severity === 'minor') return 'warning';
  return 'note';
}

export function renderArchCheckSarif(result: RepoArchCheckResult): string {
  const rulesMap = new Map<
    string,
    { id: string; shortDescription: { text: string }; defaultConfiguration: { level: string } }
  >();
  for (const v of result.violations) {
    if (!rulesMap.has(v.rule_id)) {
      rulesMap.set(v.rule_id, {
        id: v.rule_id,
        shortDescription: { text: v.title },
        defaultConfiguration: { level: sarifLevel(v.severity) },
      });
    }
  }

  const sarif = {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'vor-architecture',
            version: packageVersion(),
            informationUri: 'https://github.com/driches/vor',
            rules: Array.from(rulesMap.values()),
          },
        },
        results: result.violations.map((v) => ({
          ruleId: v.rule_id,
          level: sarifLevel(v.severity),
          message: { text: `${v.title} — ${v.description}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: v.file_path },
                region: { startLine: Math.max(1, v.line) },
              },
            },
          ],
          partialFingerprints: {
            primaryLocationLineHash: v.fingerprint,
          },
        })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2);
}

function escapeGitHubData(value: string): string {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function escapeGitHubProperty(value: string): string {
  return escapeGitHubData(value).replaceAll(':', '%3A').replaceAll(',', '%2C');
}

export function renderArchCheckGitHub(result: RepoArchCheckResult): string {
  return result.violations
    .map((v) => {
      const level =
        v.severity === 'critical' || v.severity === 'important'
          ? 'error'
          : v.severity === 'minor'
            ? 'warning'
            : 'notice';
      const title = escapeGitHubProperty(`${v.rule_id}: ${v.title}`);
      const file = escapeGitHubProperty(v.file_path);
      const line = Math.max(1, v.line);
      const msg = escapeGitHubData(v.description);
      return `::${level} file=${file},line=${line},title=${title}::${msg}`;
    })
    .join('\n');
}

function filterGraphEdges(graph: RepoArchGraphResult, scope: ArchGraphScope): RepoArchGraphEdge[] {
  if (scope === 'layers') return graph.edges.filter((e) => e.kind === 'layer');
  if (scope === 'contexts') return graph.edges.filter((e) => e.kind === 'context');
  return graph.edges;
}

function graphNodeId(kind: 'layer' | 'context', name: string): string {
  const prefix = kind === 'layer' ? 'layer' : 'ctx';
  const slug = name.replace(/[^A-Za-z0-9_]/g, '_');
  return `${prefix}_${slug}`;
}

function escapeDotLabel(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function escapeMermaidLabel(value: string): string {
  return value.replaceAll('"', "'");
}

export function renderArchGraphMermaid(
  graph: RepoArchGraphResult,
  scope: ArchGraphScope = 'all',
): string {
  const edges = filterGraphEdges(graph, scope);
  const lines: string[] = ['flowchart LR'];

  if (scope === 'all' || scope === 'layers') {
    for (const layer of graph.layers) {
      lines.push(`  ${graphNodeId('layer', layer)}["layer: ${escapeMermaidLabel(layer)}"]`);
    }
  }
  if (scope === 'all' || scope === 'contexts') {
    for (const ctx of graph.contexts) {
      lines.push(`  ${graphNodeId('context', ctx)}["context: ${escapeMermaidLabel(ctx)}"]`);
    }
  }

  const violatingIndices: number[] = [];
  edges.forEach((edge, idx) => {
    const fromId = graphNodeId(edge.kind, edge.from);
    const toId = graphNodeId(edge.kind, edge.to);
    if (edge.violating_count > 0) {
      violatingIndices.push(idx);
      const rules = edge.rule_ids.length > 0 ? `: ${edge.rule_ids.join(', ')}` : '';
      const label = escapeMermaidLabel(
        `${edge.count} (${edge.violating_count} violation(s)${rules})`,
      );
      lines.push(`  ${fromId} -.->|"${label}"| ${toId}`);
    } else {
      lines.push(`  ${fromId} -->|"${edge.count}"| ${toId}`);
    }
  });

  for (const idx of violatingIndices) {
    lines.push(`  linkStyle ${idx} stroke:#e53935,stroke-width:2px`);
  }

  if (graph.unclassified_dirs.length > 0) {
    const summary = graph.unclassified_dirs
      .slice(0, 8)
      .map((d) => `${d.dir} (${d.count})`)
      .join(', ');
    lines.push(`  %% Unclassified (${graph.unclassified_files_count}): ${summary}`);
  }

  return lines.join('\n');
}

export function renderArchGraphDot(
  graph: RepoArchGraphResult,
  scope: ArchGraphScope = 'all',
): string {
  const edges = filterGraphEdges(graph, scope);
  const lines: string[] = ['digraph vor_architecture {', '  rankdir=LR;'];

  if (graph.unclassified_dirs.length > 0) {
    const summary = graph.unclassified_dirs
      .slice(0, 8)
      .map((d) => `${d.dir} (${d.count})`)
      .join(', ');
    lines.push(`  // Unclassified (${graph.unclassified_files_count}): ${summary}`);
  }

  if (scope === 'all' || scope === 'layers') {
    for (const layer of graph.layers) {
      lines.push(
        `  "${escapeDotLabel(graphNodeId('layer', layer))}" [label="${escapeDotLabel(`layer: ${layer}`)}"];`,
      );
    }
  }
  if (scope === 'all' || scope === 'contexts') {
    for (const ctx of graph.contexts) {
      lines.push(
        `  "${escapeDotLabel(graphNodeId('context', ctx))}" [label="${escapeDotLabel(`context: ${ctx}`)}"];`,
      );
    }
  }

  for (const edge of edges) {
    const fromId = escapeDotLabel(graphNodeId(edge.kind, edge.from));
    const toId = escapeDotLabel(graphNodeId(edge.kind, edge.to));
    if (edge.violating_count > 0) {
      const rules = edge.rule_ids.length > 0 ? `: ${edge.rule_ids.join(', ')}` : '';
      const label = escapeDotLabel(`${edge.count} (${edge.violating_count} violation(s)${rules})`);
      lines.push(`  "${fromId}" -> "${toId}" [label="${label}", color="red", penwidth=2];`);
    } else {
      lines.push(`  "${fromId}" -> "${toId}" [label="${edge.count}"];`);
    }
  }

  lines.push('}');
  return lines.join('\n');
}

export function registerArch(program: Command, deps: ArchCommandDeps): void {
  const resolveWorkspace = () => deps.workspace.repoRoot(process.cwd());
  const arch = program
    .command('arch')
    .description(
      'Enforce software architecture standards (hexagonal, DDD, clean, layered, modular-monolith)',
    );

  arch
    .command('check')
    .description(
      'Check the repository deterministically against configured architecture rules (zero LLM cost)',
    )
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--arch-config <path>', 'Path to standalone architecture YAML file')
    .option('--preset <preset>', 'Override or run ad-hoc with a built-in preset')
    .option('--root <dir>', 'Scope default preset globs under a root directory (e.g. src)')
    .option('--fail-on <severity>', 'Minimum severity to fail with exit code 1', 'minor')
    .option('--json', 'Emit JSON result to stdout')
    .option('--format <format>', 'Output format (text, json, sarif, github)')
    .option('--update-baseline', 'Write current violations to baseline file and exit 0')
    .option('--no-baseline', 'Ignore any existing baseline file during check')
    .action(
      async (flags: {
        config: string;
        archConfig?: string;
        preset?: string;
        root?: string;
        failOn: string;
        json?: boolean;
        format?: string;
        updateBaseline?: boolean;
        baseline: boolean;
      }) => {
        const format = resolveCheckFormatOrExit(flags.format, flags.json);
        const ws = resolveWorkspace();
        const preset = flags.preset ? parsePresetOrExit(flags.preset) : undefined;
        const failOn = parseSeverityOrExit(flags.failOn);

        let resolved;
        try {
          resolved = resolveWorkspaceArchitectureConfig({
            workspaceDir: ws,
            configPath: flags.config,
            ...(flags.archConfig !== undefined ? { archConfigPath: flags.archConfig } : {}),
            ...(preset !== undefined ? { preset } : {}),
            ...(flags.root !== undefined ? { root: flags.root } : {}),
            strict: true,
          });
        } catch (err) {
          status(color('red', (err as Error).message));
          process.exit(2);
        }

        if (!resolved.architecture.enabled) {
          status(
            'No architecture configuration found. Add an `architecture:` block to .vor.yml, ' +
              'create .vor/architecture.yml (`vor arch init --write`), or run with `--preset hexagonal`.',
          );
          process.exit(2);
        }

        const spec = resolveArchitectureSpec(resolved.architecture);
        const result = await runRepoArchitectureCheck({
          ...(deps.workspaceResolveLoader
            ? { workspaceResolveLoader: deps.workspaceResolveLoader }
            : {}),
          workspaceDir: ws,
          spec,
          excludePaths: resolved.reviewConfig.exclude.paths,
          ignoreFilePath: resolved.reviewConfig.security.ignore_file,
          useBaseline: flags.updateBaseline ? false : flags.baseline,
          failOn,
        });

        const printResult = (): void => {
          if (format === 'json') out(JSON.stringify(result, null, 2));
          else if (format === 'sarif') out(renderArchCheckSarif(result));
          else if (format === 'github') {
            const annotations = renderArchCheckGitHub(result);
            if (annotations.length > 0) out(annotations);
          } else out(renderArchCheck(result));
        };

        if (flags.updateBaseline) {
          const baselinePath = spec.baseline_file ?? DEFAULT_BASELINE_FILE;
          saveArchBaseline(ws, baselinePath, result.all_fingerprints);
          status(
            color(
              'blue',
              `Saved ${new Set(result.all_fingerprints).size} baseline fingerprint(s) to ${baselinePath}.`,
            ),
          );
          printResult();
          return;
        }

        printResult();

        if (!result.passed) {
          process.exit(1);
        }
      },
    );

  arch
    .command('init')
    .description('Generate a starter architecture configuration YAML')
    .option('--preset <preset>', 'Architecture preset', 'hexagonal')
    .option('--root <dir>', 'Optional root directory (e.g. src)')
    .option('--file <path>', 'Target file when --write is set', DEFAULT_ARCH_FILE)
    .option('--detect', 'Inspect repository layout and manifests to recommend preset and excludes')
    .option('--write', 'Write generated config to --file instead of printing only')
    .option('--force', 'Overwrite --file if it already exists')
    .action(
      (flags: {
        preset: string;
        root?: string;
        file: string;
        detect?: boolean;
        write?: boolean;
        force?: boolean;
      }) => {
        const ws = resolveWorkspace();
        let chosenPreset = parsePresetOrExit(flags.preset);
        let yaml: string;

        if (flags.detect) {
          const detected = detectRepoArchitecture(
            ws,
            flags.root !== undefined ? { root: flags.root } : {},
          );
          chosenPreset = detected.preset;
          yaml = detected.yaml;
          status(
            color(
              'dim',
              `Detected preset=${detected.preset} (${detected.matched_files}/${detected.total_source_files} source files matched` +
                `${detected.root ? `, root=${detected.root}` : ''}` +
                `${detected.languages.length > 0 ? `, languages=${detected.languages.join(',')}` : ''}).`,
            ),
          );
          if (detected.suggested_excludes.length > 0) {
            status(color('dim', `Suggested excludes: ${detected.suggested_excludes.join(', ')}`));
          }
        } else {
          yaml = generateStarterYaml(
            chosenPreset,
            flags.root !== undefined ? { root: flags.root } : {},
          );
        }

        if (!flags.write) {
          out(yaml.trimEnd());
          return;
        }

        let target: string;
        try {
          target = resolveSafeWorkspaceWritePath(ws, flags.file);
        } catch (err) {
          status(color('red', (err as Error).message));
          process.exit(2);
        }

        if (existsSync(target) && !flags.force) {
          status(color('red', `${flags.file} already exists. Re-run with --force to overwrite.`));
          process.exit(1);
        }

        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, yaml, 'utf-8');
        status(color('blue', `Wrote ${flags.file} (preset: ${chosenPreset}).`));
        status(
          'To enable during PR reviews, add `architecture: { enabled: true, file: ' +
            `${flags.file} }` +
            '` to .vor.yml (or run `vor arch check` directly).',
        );
      },
    );

  arch
    .command('graph')
    .description(
      'Export deterministic layer and bounded-context dependency graph (mermaid, dot, json)',
    )
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--arch-config <path>', 'Path to standalone architecture YAML file')
    .option('--preset <preset>', 'Override or inspect with a built-in preset')
    .option('--root <dir>', 'Scope default preset globs under a root directory')
    .option('--format <format>', 'Output format (mermaid, dot, json)', 'mermaid')
    .option('--scope <scope>', 'Graph scope (all, layers, contexts)', 'all')
    .action(
      async (flags: {
        config: string;
        archConfig?: string;
        preset?: string;
        root?: string;
        format: string;
        scope: string;
      }) => {
        const format = parseGraphFormatOrExit(flags.format);
        const scope = parseGraphScopeOrExit(flags.scope);
        const ws = resolveWorkspace();
        const preset = flags.preset ? parsePresetOrExit(flags.preset) : undefined;
        let resolved;
        try {
          resolved = resolveWorkspaceArchitectureConfig({
            workspaceDir: ws,
            configPath: flags.config,
            ...(flags.archConfig !== undefined ? { archConfigPath: flags.archConfig } : {}),
            ...(preset !== undefined ? { preset } : {}),
            ...(flags.root !== undefined ? { root: flags.root } : {}),
            strict: true,
          });
        } catch (err) {
          status(color('red', (err as Error).message));
          process.exit(2);
        }

        if (!resolved.architecture.enabled) {
          status(
            'No architecture configuration found. Add an `architecture:` block to .vor.yml, ' +
              'create .vor/architecture.yml, or pass `--preset hexagonal`.',
          );
          process.exit(2);
        }

        const spec = resolveArchitectureSpec(resolved.architecture);
        const graph = await buildRepoArchitectureGraph({
          workspaceDir: ws,
          spec,
          excludePaths: resolved.reviewConfig.exclude.paths,
          ...(deps.workspaceResolveLoader
            ? { workspaceResolveLoader: deps.workspaceResolveLoader }
            : {}),
        });

        if (format === 'json') out(JSON.stringify(graph, null, 2));
        else if (format === 'dot') out(renderArchGraphDot(graph, scope));
        else out(renderArchGraphMermaid(graph, scope));
      },
    );

  arch
    .command('presets')
    .description('List built-in architecture presets and their layers/principles')
    .option('--json', 'Emit JSON instead of human-readable text')
    .action((flags: { json?: boolean }) => {
      if (flags.json) {
        out(JSON.stringify(listPresets(), null, 2));
      } else {
        out(renderArchPresets());
      }
    });

  arch
    .command('explain <file>')
    .description('Explain which layer/context a file belongs to and check its imports')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--arch-config <path>', 'Path to standalone architecture YAML file')
    .option('--preset <preset>', 'Override or inspect with a built-in preset')
    .option('--root <dir>', 'Scope default preset globs under a root directory')
    .option('--json', 'Emit JSON instead of human-readable text')
    .action(
      (
        file: string,
        flags: {
          config: string;
          archConfig?: string;
          preset?: string;
          root?: string;
          json?: boolean;
        },
      ) => {
        const ws = resolveWorkspace();
        const preset = flags.preset ? parsePresetOrExit(flags.preset) : undefined;
        let resolved;
        try {
          resolved = resolveWorkspaceArchitectureConfig({
            workspaceDir: ws,
            configPath: flags.config,
            ...(flags.archConfig !== undefined ? { archConfigPath: flags.archConfig } : {}),
            ...(preset !== undefined ? { preset } : {}),
            ...(flags.root !== undefined ? { root: flags.root } : {}),
            strict: true,
          });
        } catch (err) {
          status(color('red', (err as Error).message));
          process.exit(2);
        }

        if (!resolved.architecture.enabled) {
          status(
            'No architecture configuration found. Add an `architecture:` block to .vor.yml, ' +
              'create .vor/architecture.yml, or pass `--preset hexagonal`.',
          );
          process.exit(2);
        }

        const spec = resolveArchitectureSpec(resolved.architecture);
        let info: FileArchitectureExplanation;
        try {
          info = explainFileArchitecture(
            ws,
            file,
            spec,
            resolved.reviewConfig.exclude.paths,
            undefined,
            deps.workspaceResolveLoader,
          );
        } catch (err) {
          status(color('red', `Could not read ${file}: ${(err as Error).message}`));
          process.exit(1);
        }

        if (flags.json) {
          out(JSON.stringify(info, null, 2));
        } else {
          out(renderArchExplain(info));
        }
      },
    );
}
