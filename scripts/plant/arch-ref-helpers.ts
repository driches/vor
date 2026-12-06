/**
 * Shared validation and anchor-replacement helpers for architecture and
 * reference-standard plant templates.
 */
import type { Category, Severity } from '../../src/types.js';
import type { PlantConfig, TruthEntry } from '../eval/types.js';
import { replaceAnchor } from './anchor.js';

const VALID_SEVERITIES = new Set<Severity>(['critical', 'important', 'minor', 'nit']);
const VALID_SOURCES = new Set<NonNullable<TruthEntry['expected_source']>>([
  'scanner',
  'agent',
  'any',
]);

export function requireNonEmptyString(
  config: PlantConfig,
  field: string,
  templateType: string,
): string {
  const val = config[field];
  if (typeof val !== 'string' || val.trim().length === 0) {
    throw new Error(`${templateType}: missing or empty '${field}' param in plants.yml entry`);
  }
  return val;
}

export function optionalSeverity(
  config: PlantConfig,
  fallback: Severity,
  templateType: string,
): Severity {
  if (config.severity === undefined) return fallback;
  if (typeof config.severity !== 'string' || !VALID_SEVERITIES.has(config.severity as Severity)) {
    throw new Error(
      `${templateType}: invalid 'severity' "${String(config.severity)}" (expected critical|important|minor|nit)`,
    );
  }
  return config.severity as Severity;
}

export function optionalExpectedSource(
  config: PlantConfig,
  fallback: NonNullable<TruthEntry['expected_source']>,
  templateType: string,
): NonNullable<TruthEntry['expected_source']> {
  if (config.expected_source === undefined) return fallback;
  if (
    typeof config.expected_source !== 'string' ||
    !VALID_SOURCES.has(config.expected_source as NonNullable<TruthEntry['expected_source']>)
  ) {
    throw new Error(
      `${templateType}: invalid 'expected_source' "${String(config.expected_source)}" (expected scanner|agent|any)`,
    );
  }
  return config.expected_source as NonNullable<TruthEntry['expected_source']>;
}

export function optionalCategories(
  config: PlantConfig,
  fallback: readonly Category[],
  templateType: string,
): readonly Category[] {
  if (config.category === undefined) return fallback;
  if (
    !Array.isArray(config.category) ||
    config.category.length === 0 ||
    !config.category.every((c) => typeof c === 'string' && c.length > 0)
  ) {
    throw new Error(`${templateType}: 'category' must be a non-empty array of strings`);
  }
  return config.category as readonly Category[];
}

export function optionalTruthExtras(
  config: PlantConfig,
  templateType: string,
): Pick<TruthEntry, 'required_citation' | 'expected_doc_reads'> {
  let required_citation: string | undefined;
  if (config.required_citation !== undefined) {
    if (
      typeof config.required_citation !== 'string' ||
      config.required_citation.trim().length === 0
    ) {
      throw new Error(`${templateType}: 'required_citation' must be a non-empty string`);
    }
    required_citation = config.required_citation;
  }

  let expected_doc_reads: readonly string[] | undefined;
  if (config.expected_doc_reads !== undefined) {
    if (
      !Array.isArray(config.expected_doc_reads) ||
      !config.expected_doc_reads.every((d) => typeof d === 'string' && d.trim().length > 0)
    ) {
      throw new Error(
        `${templateType}: 'expected_doc_reads' must be an array of non-empty strings`,
      );
    }
    expected_doc_reads = config.expected_doc_reads as readonly string[];
  }

  return {
    ...(required_citation !== undefined ? { required_citation } : {}),
    ...(expected_doc_reads !== undefined ? { expected_doc_reads } : {}),
  };
}

/** Replace `anchor` with a single- or multi-line snippet and compute its `[start, end]` line range. */
export function applySnippetAtAnchor(
  source: string,
  anchor: string,
  snippet: string,
  templateType: string,
): { mutated: string; lineRange: readonly [number, number] } {
  const { mutated, line } = replaceAnchor(source, anchor, snippet, templateType);
  const lineCount = snippet.split('\n').length;
  return { mutated, lineRange: [line, line + lineCount - 1] as const };
}
