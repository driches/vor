/**
 * Compact projection of a LocalRunRecord — the shape the dashboard API and MCP
 * tools hand back to consumers. Keeps `kept_comments` (the eval contract) intact
 * on disk while exposing a flatter, agent/UI-friendly view.
 */

import type { LocalRunRecord } from './types.js';

export interface RunFinding {
  severity: string;
  file: string;
  line: number;
  category: string;
  title: string;
  why: string;
  suggestion?: string;
  remediation?: string;
}

export interface RunSummary {
  id: string;
  timestamp: string;
  target: LocalRunRecord['target'];
  base: LocalRunRecord['base'];
  head: LocalRunRecord['head'];
  files: number;
  additions: number;
  deletions: number;
  ended: string;
  turns: number;
  cost_usd: number;
  architecture_findings?: number;
  reference_docs_read?: number;
  findings: RunFinding[];
}

export function summarizeRun(record: LocalRunRecord): RunSummary {
  const archFindings = record.result.kept_comments.filter(
    (c) => c.category === 'architecture',
  ).length;
  const refsRead = record.result.telemetry?.tool_calls.reference_doc_reads.length ?? 0;

  return {
    id: record.id,
    timestamp: record.timestamp,
    target: record.target,
    base: record.base,
    head: record.head,
    files: record.files,
    additions: record.additions,
    deletions: record.deletions,
    ended: record.result.ended,
    turns: record.result.turns,
    cost_usd: record.result.cost_usd,
    ...(archFindings > 0 ? { architecture_findings: archFindings } : {}),
    ...(refsRead > 0 ? { reference_docs_read: refsRead } : {}),
    findings: record.result.kept_comments.map((c) => ({
      severity: c.severity,
      file: c.file_path,
      line: c.line,
      category: c.category,
      title: c.title,
      why: c.why_it_matters,
      ...(c.suggestion !== undefined ? { suggestion: c.suggestion } : {}),
      ...(c.remediation !== undefined ? { remediation: c.remediation } : {}),
    })),
  };
}
