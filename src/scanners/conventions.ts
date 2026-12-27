/**
 * Deterministic `conventions` scanner: enforces repo-specific mechanical checks
 * (max line length, forbidden/required filename patterns on added/renamed paths,
 * and added-line regex rules) at zero LLM token cost.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { matchesAnyGlob } from '../architecture/glob.js';
import type { ConventionRuleConfig } from '../config/types.js';
import type { Category, ChangedFile, ScannerId, Severity } from '../types.js';
import { logger as defaultLogger } from '../util/logger.js';
import { expiredIgnoreNotice } from './ignore-list.js';
import type {
  ScanError,
  ScanFinding,
  ScanResult,
  Scanner,
  ScannerDeps,
  ScannerMetrics,
} from './types.js';

const SCANNER_ID: ScannerId = 'conventions';
const URL_PATTERN = /https?:\/\//i;
const MAX_TITLE_CHARS = 120;
const MAX_SNIPPET_CHARS = 120;

export type Logger = Pick<typeof defaultLogger, 'debug' | 'notice' | 'warn'>;

export interface ConventionsScannerOptions {
  logger?: Logger;
}

interface CompiledRule {
  raw: ConventionRuleConfig;
  forbidPath?: RegExp;
  requirePath?: RegExp;
  addedLine?: RegExp;
  unlessLine?: RegExp;
}

function fingerprintOf(ruleId: string, filePath: string, line: number): string {
  return createHash('sha1').update(`${ruleId}:${filePath}:${line}`).digest('hex').slice(0, 12);
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 3)}...` : text;
}

function matchesScope(
  filePath: string,
  paths?: readonly string[],
  exclude?: readonly string[],
): boolean {
  if (paths && paths.length > 0 && !matchesAnyGlob(filePath, paths)) return false;
  if (exclude && exclude.length > 0 && matchesAnyGlob(filePath, exclude)) return false;
  return true;
}

function compileRuleRegex(
  pattern: string,
  ruleId: string,
  field: string,
  errors: ScanError[],
): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch (err) {
    errors.push({
      message: `conventions: rule '${ruleId}' has invalid ${field} regex: ${(err as Error).message}`,
      fatal: false,
    });
    return null;
  }
}

function compileRules(rules: readonly ConventionRuleConfig[], errors: ScanError[]): CompiledRule[] {
  const compiled: CompiledRule[] = [];
  for (const raw of rules) {
    let invalid = false;
    const entry: CompiledRule = { raw };

    if (raw.forbid_path_regex !== undefined) {
      const re = compileRuleRegex(raw.forbid_path_regex, raw.id, 'forbid_path_regex', errors);
      if (!re) invalid = true;
      else entry.forbidPath = re;
    }
    if (raw.require_path_regex !== undefined) {
      const re = compileRuleRegex(raw.require_path_regex, raw.id, 'require_path_regex', errors);
      if (!re) invalid = true;
      else entry.requirePath = re;
    }
    if (raw.added_line_regex !== undefined) {
      const re = compileRuleRegex(raw.added_line_regex, raw.id, 'added_line_regex', errors);
      if (!re) invalid = true;
      else entry.addedLine = re;
    }
    if (raw.unless_regex !== undefined) {
      const re = compileRuleRegex(raw.unless_regex, raw.id, 'unless_regex', errors);
      if (!re) invalid = true;
      else entry.unlessLine = re;
    }

    if (!invalid) {
      compiled.push(entry);
    }
  }
  return compiled;
}

function firstReviewableAnchor(file: ChangedFile): number | null {
  for (const ln of file.added_lines) return ln;
  return file.reviewable_lines[0]?.[0] ?? null;
}

function pushUnlessIgnored(
  finding: ScanFinding,
  deps: ScannerDeps,
  findings: ScanFinding[],
  log: Logger,
): void {
  const match = deps.ignoreList.matches(finding);
  if (match.ignored) {
    if (match.expired) {
      void log.notice(expiredIgnoreNotice(SCANNER_ID, finding, match));
    }
    return;
  }
  findings.push(finding);
}

function buildRuleFinding(params: {
  ruleId: string;
  ruleKey: string;
  filePath: string;
  line: number;
  severity: Severity;
  category: Category;
  title: string;
  description: string;
  snippet?: string;
}): ScanFinding {
  return {
    scanner: SCANNER_ID,
    rule_id: params.ruleId,
    file_path: params.filePath,
    line: params.line,
    severity: params.severity,
    category: params.category,
    title: truncateText(params.title, MAX_TITLE_CHARS),
    description: params.description,
    confidence: 'high',
    evidence: {
      kind: 'conventions',
      rule: params.ruleKey,
      ...(params.snippet !== undefined
        ? { snippet: truncateText(params.snippet, MAX_SNIPPET_CHARS) }
        : {}),
    },
    fingerprint: fingerprintOf(params.ruleId, params.filePath, params.line),
  };
}

export function createConventionsScanner(options: ConventionsScannerOptions = {}): Scanner {
  const log = options.logger ?? defaultLogger;

  return {
    id: SCANNER_ID,

    applies(files: readonly ChangedFile[]): boolean {
      return files.some(
        (f) =>
          !f.is_binary &&
          !f.is_generated &&
          f.status !== 'removed' &&
          (f.added_lines.size > 0 || f.reviewable_lines.length > 0),
      );
    },

    async scan(deps: ScannerDeps): Promise<ScanResult> {
      const started = Date.now();
      const errors: ScanError[] = [];
      const findings: ScanFinding[] = [];
      const cfg = deps.config.scanners.conventions;
      const maxLenCfg = cfg.max_line_length;
      const configuredRules = cfg.rules ?? [];

      if (!maxLenCfg && configuredRules.length === 0) {
        return {
          scanner: SCANNER_ID,
          findings: [],
          errors: [],
          metrics: {
            duration_ms: Date.now() - started,
            files_examined: 0,
            network_calls: 0,
            cache_hits: 0,
          },
        };
      }

      const compiledRules = compileRules(configuredRules, errors);
      let filesExamined = 0;

      try {
        for (const file of deps.changedFiles) {
          if (deps.signal.aborted) break;
          if (file.is_binary || file.is_generated || file.status === 'removed') continue;
          if (file.added_lines.size === 0 && file.reviewable_lines.length === 0) continue;

          filesExamined += 1;

          if (maxLenCfg && matchesScope(file.path, maxLenCfg.paths, maxLenCfg.exclude)) {
            const ruleId = 'conventions:max-line-length';
            const severity = maxLenCfg.severity ?? 'minor';
            const ignoreUrls = maxLenCfg.ignore_urls !== false;
            const orderedAdded = [...file.added_lines].sort((a, b) => a - b);
            for (const lineNo of orderedAdded) {
              const lineText = file.head_line_text.get(lineNo);
              if (lineText === undefined) continue;
              if (ignoreUrls && URL_PATTERN.test(lineText)) continue;
              if (lineText.length <= maxLenCfg.limit) continue;

              const finding = buildRuleFinding({
                ruleId,
                ruleKey: 'max-line-length',
                filePath: file.path,
                line: lineNo,
                severity,
                category: 'readability',
                title: `[conventions] Line length ${lineText.length} exceeds ${maxLenCfg.limit}-character limit in ${path.basename(file.path)}`,
                description:
                  `Added line is ${lineText.length} characters, exceeding the configured \`${maxLenCfg.limit}\`-character repository limit. ` +
                  `Wrap or extract expressions to conform to the configured line-width standard.`,
                snippet: lineText.trim(),
              });
              pushUnlessIgnored(finding, deps, findings, log);
            }
          }

          const isAddedOrRenamed = file.status === 'added' || file.status === 'renamed';
          const anchorLine = firstReviewableAnchor(file);
          const orderedAdded = [...file.added_lines].sort((a, b) => a - b);

          for (const rule of compiledRules) {
            if (!matchesScope(file.path, rule.raw.paths, rule.raw.exclude)) continue;
            const ruleId = `conventions:${rule.raw.id}`;
            const severity = rule.raw.severity ?? 'minor';
            const category = rule.raw.category ?? 'architecture';
            const baseTitle = rule.raw.title ?? `[conventions/${rule.raw.id}] ${rule.raw.message}`;

            if (isAddedOrRenamed && anchorLine !== null) {
              const forbidHit = rule.forbidPath ? rule.forbidPath.test(file.path) : false;
              const requireMiss = rule.requirePath ? !rule.requirePath.test(file.path) : false;
              if (forbidHit || requireMiss) {
                const finding = buildRuleFinding({
                  ruleId,
                  ruleKey: rule.raw.id,
                  filePath: file.path,
                  line: anchorLine,
                  severity,
                  category,
                  title: baseTitle,
                  description: `${rule.raw.message} (path: \`${file.path}\`)`,
                });
                pushUnlessIgnored(finding, deps, findings, log);
              }
            }

            if (rule.addedLine) {
              for (const lineNo of orderedAdded) {
                const lineText = file.head_line_text.get(lineNo);
                if (lineText === undefined) continue;
                if (!rule.addedLine.test(lineText)) continue;
                if (rule.unlessLine && rule.unlessLine.test(lineText)) continue;

                const finding = buildRuleFinding({
                  ruleId,
                  ruleKey: rule.raw.id,
                  filePath: file.path,
                  line: lineNo,
                  severity,
                  category,
                  title: baseTitle,
                  description: rule.raw.message,
                  snippet: lineText.trim(),
                });
                pushUnlessIgnored(finding, deps, findings, log);
              }
            }
          }
        }
      } catch (err) {
        errors.push({
          message: `conventions scan failed: ${(err as Error).message}`,
          fatal: false,
        });
      }

      const metrics: ScannerMetrics = {
        duration_ms: Date.now() - started,
        files_examined: filesExamined,
        network_calls: 0,
        cache_hits: 0,
      };
      return { scanner: SCANNER_ID, findings, errors, metrics };
    },
  };
}
