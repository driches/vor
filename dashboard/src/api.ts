// Thin client for the dashboard JSON API. Shapes mirror src/local/summary.ts.

export interface RunFinding {
  severity: 'critical' | 'important' | 'minor' | 'nit' | string;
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
  target: 'working-tree' | 'range';
  base: { ref: string; sha: string | null };
  head: { ref: string; sha: string | null };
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

export interface ArchViolation {
  rule_id: string;
  file_path: string;
  line: number;
  severity: string;
  title: string;
  description: string;
  specifier: string;
}

export interface ArchitectureStatus {
  enabled: boolean;
  preset?: string;
  files_scanned?: number;
  layers_matched?: number;
  contexts_matched?: number;
  unclassified_files_count?: number;
  unclassified_dirs?: Array<{ dir: string; count: number }>;
  suppressed_by_ignore?: number;
  suppressed_by_baseline?: number;
  stale_baseline_count?: number;
  warnings?: string[];
  violations?: ArchViolation[];
  passed?: boolean;
  fail_on?: string;
  duration_ms?: number;
}

export interface ReferenceCatalogItem {
  id: string;
  title: string;
  kind: 'repo' | 'url' | 'github';
  placement: 'inline' | 'on_demand';
  byte_length: number;
  applies_to?: string[];
}

export interface ReferencesStatus {
  enabled: boolean;
  corpus_digest?: string;
  total_inline_bytes?: number;
  total_bytes?: number;
  cache_dir?: string;
  cache_stats?: {
    hits: number;
    revalidated: number;
    misses: number;
    stale_fallbacks: number;
    uncached: number;
  };
  warnings?: string[];
  docs: ReferenceCatalogItem[];
}

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = (await res.json()) as { message?: string; error?: string };
      detail = body.message ?? body.error ?? detail;
    } catch {
      /* non-JSON error body */
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export async function listRuns(): Promise<RunSummary[]> {
  const data = await json<{ runs: RunSummary[] }>(await fetch('api/runs'));
  return data.runs;
}

export function getRun(id: string): Promise<RunSummary> {
  return fetch(`api/runs/${encodeURIComponent(id)}`).then((r) => json<RunSummary>(r));
}

export interface ReviewRequest {
  target?: 'auto' | 'working-tree' | 'range';
  base?: string;
  head?: string;
  model?: string;
}

export function review(req: ReviewRequest): Promise<RunSummary> {
  return fetch('api/review', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  }).then((r) => json<RunSummary>(r));
}

export function getArchitecture(): Promise<ArchitectureStatus> {
  return fetch('api/architecture').then((r) => json<ArchitectureStatus>(r));
}

export function getReferences(): Promise<ReferencesStatus> {
  return fetch('api/references').then((r) => json<ReferencesStatus>(r));
}
