import type { Command } from 'commander';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { matchesGlob, normalizePath } from '../../architecture/glob.js';
import {
  DEFAULT_ARCH_FILE,
  resolveWorkspaceArchitectureConfig,
  validateArchitectureRules,
} from '../../architecture/loader.js';
import type { ReviewConfig } from '../../config/types.js';
import { unsafeReasoningEffortWarning } from '../../config/warnings.js';
import type { LocalWorkspacePort } from '../../ports/runtime.js';
import { ConfigError } from '../../util/errors.js';
import { isSafeRelativePath } from '../../util/path-safety.js';
import { color, out, status } from '../output.js';

const REF_GLOB_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage']);

function walkWorkspaceRelPaths(root: string): string[] {
  const results: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (REF_GLOB_SKIP_DIRS.has(entry.name)) continue;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        visit(abs);
      } else if (entry.isFile()) {
        results.push(normalizePath(relative(root, abs)));
      }
    }
  };
  visit(root);
  return results;
}

function validateLocalReferences(ws: string, config: ReviewConfig): string[] {
  if (!config.references.enabled) return [];
  const warnings: string[] = [];
  const seenIds = new Set<string>();
  const includeSet = new Set(config.context.include.map((p) => normalizePath(p)));
  let workspaceFiles: string[] | null = null;

  for (const entry of config.references.sources) {
    let refPath: string | undefined;
    let refGlob: string | undefined;

    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('github:')) {
        continue;
      }
      if (/[*?{}[\]]/.test(trimmed)) {
        refGlob = trimmed;
      } else {
        refPath = trimmed;
      }
    } else {
      if (entry.id !== undefined) {
        if (seenIds.has(entry.id)) {
          throw new ConfigError(`Duplicate reference source id '${entry.id}'.`);
        }
        seenIds.add(entry.id);
      }
      refPath = entry.path;
      refGlob = entry.glob;
    }

    if (refPath !== undefined) {
      if (!isSafeRelativePath(ws, refPath)) {
        throw new ConfigError(`Reference path '${refPath}' escapes workspace root.`);
      }
      if (!existsSync(join(ws, refPath))) {
        throw new ConfigError(`Referenced file '${refPath}' in references.sources was not found.`);
      }
      if (includeSet.has(normalizePath(refPath))) {
        warnings.push(
          `Reference source '${refPath}' overlaps with context.include and will be included twice in system prompts.`,
        );
      }
    } else if (refGlob !== undefined) {
      workspaceFiles ??= walkWorkspaceRelPaths(ws);
      if (!workspaceFiles.some((f) => matchesGlob(f, refGlob))) {
        warnings.push(`Reference glob '${refGlob}' matched 0 files in workspace.`);
      }
    }
  }

  return warnings;
}

function readOptionalFile(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8');
  } catch {
    return null; // absent optional config
  }
}

function warnOnUnsafeOverrides(config: ReviewConfig): void {
  const value = config.providers.openai.unsafe_reasoning_effort_override;
  if (value !== undefined) {
    status(color('yellow', unsafeReasoningEffortWarning(config.model, value)));
  }
}

export interface ConfigCommandDeps {
  workspace?: LocalWorkspacePort;
}

export function registerConfig(program: Command, deps: ConfigCommandDeps = {}): void {
  const resolveWorkspace = () =>
    deps.workspace ? deps.workspace.repoRoot(process.cwd()) : process.cwd();
  const config = program
    .command('config')
    .description('Inspect the resolved .vor.yml configuration');

  config
    .command('show')
    .description('Print the effective config, including any unsafe overrides')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .option('--json', 'Emit as JSON instead of YAML')
    .action((flags: { config: string; json?: boolean }) => {
      const ws = resolveWorkspace();
      const raw = readOptionalFile(join(ws, flags.config));
      const resolvedArch = resolveWorkspaceArchitectureConfig({
        workspaceDir: ws,
        configPath: flags.config,
        strict: false,
      });
      const resolved: ReviewConfig = {
        ...resolvedArch.reviewConfig,
        architecture: resolvedArch.architecture,
      };
      if (raw === null) {
        const suffix = resolved.architecture.enabled
          ? ` — showing defaults merged with ${DEFAULT_ARCH_FILE}.`
          : ' — showing defaults.';
        status(color('dim', `No ${flags.config} found${suffix}`));
      }
      warnOnUnsafeOverrides(resolved);
      out(flags.json ? JSON.stringify(resolved, null, 2) : stringifyYaml(resolved));
    });

  config
    .command('validate')
    .description('Validate .vor.yml against the schema (exits non-zero on error)')
    .option('--config <path>', 'Path to .vor.yml (default: .vor.yml)', '.vor.yml')
    .action((flags: { config: string }) => {
      const ws = resolveWorkspace();
      const hasConfig = existsSync(join(ws, flags.config));
      const hasDefaultArch = existsSync(join(ws, DEFAULT_ARCH_FILE));
      if (!hasConfig && !hasDefaultArch) {
        status(color('dim', `No ${flags.config} found — defaults are valid.`));
        return;
      }
      try {
        const resolved = resolveWorkspaceArchitectureConfig({
          workspaceDir: ws,
          configPath: flags.config,
          strict: true,
        });
        if (resolved.architecture.rules) {
          const issues = validateArchitectureRules(resolved.architecture.rules);
          if (issues.length > 0) {
            throw new ConfigError(`architecture.rules invalid: ${issues.join('; ')}`);
          }
        }
        warnOnUnsafeOverrides(resolved.reviewConfig);
        for (const warning of validateLocalReferences(ws, resolved.reviewConfig)) {
          status(color('yellow', warning));
        }
        status(color('blue', `${hasConfig ? flags.config : DEFAULT_ARCH_FILE} is valid.`));
      } catch (err) {
        status(
          color(
            'red',
            `${hasConfig ? flags.config : DEFAULT_ARCH_FILE} is invalid: ${(err as Error).message}`,
          ),
        );
        process.exit(1);
      }
    });
}
