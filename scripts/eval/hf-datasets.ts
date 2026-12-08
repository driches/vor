/**
 * Hugging Face benchmark dataset loaders and diff transforms:
 *   1. `Qodo/PR-Review-Bench` (MIT) — real PRs on `agentic-review-benchmarks/*`
 *      paired with extracted repo rules and human/injected ground-truth issues.
 *   2. `CIRCL/vulnerability-cwe-patch` — real CVE/CWE security fix patches whose
 *      unified diffs are inverted to synthesize realistic vulnerable PRs (plus
 *      un-inverted patches as clean negative controls).
 *
 * Caches downloads under gitignored `eval-datasets/`. Zero external npm deps.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import parseDiff from 'parse-diff';

export interface QodoIssue {
  title: string;
  description: string;
  file_path: string;
  start_line: number;
  end_line: number;
  rule_name?: string;
}

export interface QodoExtractedRule {
  title: string;
  objective?: string;
  success_criteria?: string;
  failure_criteria?: string;
}

export interface QodoBenchCase {
  case_id: string;
  repo: string;
  owner: string;
  repo_name: string;
  pull_number: number;
  pr_url: string;
  issues: QodoIssue[];
  rules_markdown: string;
}

export interface CirclGroundTruth {
  file_path: string;
  line_range: readonly [number, number];
  cwe: string[];
  title: string;
}

export interface CirclBenchCase {
  case_id: string;
  advisory_id: string;
  cwe: string[];
  title: string;
  is_negative_control: boolean;
  diff: string;
  filesApi: Array<{ filename: string; changes: number; patch: string | null | undefined }>;
  beforeFiles: Map<string, string>;
  afterFiles: Map<string, string>;
  truths: CirclGroundTruth[];
}

export interface InvertedDiffFile {
  path: string;
  addedLineRanges: Array<readonly [number, number]>;
  beforeContent: string;
  afterContent: string;
  patchBody: string;
  changesCount: number;
}

export interface InvertedDiffResult {
  diff: string;
  files: InvertedDiffFile[];
}

const QODO_PRS_URL =
  'https://huggingface.co/datasets/Qodo/PR-Review-Bench/resolve/main/git_code_review_bench_100_w_open_prs.jsonl';
const QODO_RULES_URL =
  'https://huggingface.co/datasets/Qodo/PR-Review-Bench/resolve/main/rules_for_repo.jsonl';
const CIRCL_TEST_URLS = [
  'https://datasets-server.huggingface.co/rows?dataset=CIRCL%2Fvulnerability-cwe-patch&config=default&split=test&offset=0&length=100',
  'https://datasets-server.huggingface.co/rows?dataset=CIRCL%2Fvulnerability-cwe-patch&config=default&split=test&offset=100&length=75',
];

const TEST_OR_DOC_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|spec|specs|docs?|fixtures?|examples?|test_[^/]+)\/|\.(?:test|spec|md|rst|txt)\b|test_[^/]+\.py$/i;

export function isCodePathForCircl(filePath: string): boolean {
  return !TEST_OR_DOC_PATH_RE.test(filePath);
}

export function parseGitHubPrUrl(prUrl: string): {
  owner: string;
  repo: string;
  pull_number: number;
} {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(prUrl.trim());
  if (!m) {
    throw new Error(`Invalid GitHub PR URL: ${prUrl}`);
  }
  return {
    owner: m[1]!,
    repo: m[2]!,
    pull_number: Number.parseInt(m[3]!, 10),
  };
}

export function formatQodoRulesMarkdown(
  repoName: string,
  rules: readonly QodoExtractedRule[],
): string {
  const lines: string[] = [`# Repository Engineering Rules (${repoName})`, ''];
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i]!;
    lines.push(`## Rule ${i + 1}: ${r.title}`);
    if (r.objective) lines.push(`- **Objective:** ${r.objective}`);
    if (r.success_criteria) lines.push(`- **Compliant:** ${r.success_criteria}`);
    if (r.failure_criteria) lines.push(`- **Violation:** ${r.failure_criteria}`);
    lines.push('');
  }
  return lines.join('\n');
}

async function fetchTextCached(url: string, cachePath: string, refresh: boolean): Promise<string> {
  if (!refresh && existsSync(cachePath)) {
    return readFileSync(cachePath, 'utf-8');
  }
  const res = await fetch(url, { headers: { 'User-Agent': 'vor-eval/1.0' } });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  const text = await res.text();
  mkdirSync(resolve(cachePath, '..'), { recursive: true });
  writeFileSync(cachePath, text, 'utf-8');
  return text;
}

export function stratifyRoundRobin<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  limit?: number,
): T[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const bucket = groups.get(key);
    if (bucket) bucket.push(item);
    else groups.set(key, [item]);
  }
  const keys = [...groups.keys()].sort();
  const out: T[] = [];
  let exhausted = false;
  while (!exhausted && (limit === undefined || out.length < limit)) {
    exhausted = true;
    for (const k of keys) {
      const bucket = groups.get(k)!;
      if (bucket.length > 0) {
        out.push(bucket.shift()!);
        exhausted = false;
        if (limit !== undefined && out.length >= limit) break;
      }
    }
  }
  return out;
}

interface RawQodoPrRow {
  repo: string;
  pr_url_to_review: string;
  issues: QodoIssue[];
}

interface RawQodoRuleRow {
  repo: string;
  extracted_rules: QodoExtractedRule[];
}

export async function loadQodoPrReviewBench(
  opts: { cacheDir?: string; limit?: number; repos?: readonly string[]; refresh?: boolean } = {},
): Promise<QodoBenchCase[]> {
  const cacheDir = resolve(
    opts.cacheDir ?? join(process.cwd(), 'eval-datasets', 'qodo-pr-review-bench'),
  );
  const refresh = opts.refresh === true;
  const prsRaw = await fetchTextCached(
    QODO_PRS_URL,
    join(cacheDir, 'git_code_review_bench_100_w_open_prs.jsonl'),
    refresh,
  );
  const rulesRaw = await fetchTextCached(
    QODO_RULES_URL,
    join(cacheDir, 'rules_for_repo.jsonl'),
    refresh,
  );

  const rulesByRepo = new Map<string, QodoExtractedRule[]>();
  for (const line of rulesRaw.trim().split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as RawQodoRuleRow;
    rulesByRepo.set(row.repo, row.extracted_rules ?? []);
  }

  const repoFilter = opts.repos && opts.repos.length > 0 ? new Set(opts.repos) : undefined;
  const parsed: QodoBenchCase[] = [];
  for (const line of prsRaw.trim().split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as RawQodoPrRow;
    if (repoFilter && !repoFilter.has(row.repo)) continue;
    const pr = parseGitHubPrUrl(row.pr_url_to_review);
    const rules = rulesByRepo.get(row.repo) ?? [];
    parsed.push({
      case_id: `qodo:${row.repo}#${pr.pull_number}`,
      repo: row.repo,
      owner: pr.owner,
      repo_name: pr.repo,
      pull_number: pr.pull_number,
      pr_url: row.pr_url_to_review,
      issues: row.issues,
      rules_markdown: formatQodoRulesMarkdown(row.repo, rules),
    });
  }

  return stratifyRoundRobin(parsed, (c) => c.repo, opts.limit);
}

/**
 * Build either an inverted unified diff (security fix reversed into an introduced
 * vulnerability) or a clean forward unified diff (filtered to code files) with
 * sparse line-aligned `beforeContent` / `afterContent` snapshots.
 */
export function buildCirclDiffFromPatch(
  rawPatchText: string,
  opts: { invert: boolean },
): InvertedDiffResult | null {
  const diffIdx = rawPatchText.indexOf('diff --git ');
  const sliced = diffIdx >= 0 ? rawPatchText.slice(diffIdx) : rawPatchText;
  let parsedFiles: ReturnType<typeof parseDiff>;
  try {
    parsedFiles = parseDiff(sliced);
  } catch {
    return null; // malformed unified patch text
  }

  const diffChunks: string[] = [];
  const files: InvertedDiffFile[] = [];

  for (const f of parsedFiles) {
    if (f.deleted || f.new) continue;
    const filePath = f.to && f.to !== '/dev/null' ? f.to : (f.from ?? '');
    if (!filePath || filePath === '/dev/null' || !isCodePathForCircl(filePath)) continue;
    if (f.chunks.length === 0) continue;

    const hunkTexts: string[] = [];
    const beforeLines: string[] = [];
    const afterLines: string[] = [];
    const addedLineRanges: Array<readonly [number, number]> = [];
    let addedCountTotal = 0;
    let changesCount = 0;

    for (const chunk of f.chunks) {
      const targetOldStart = opts.invert ? chunk.newStart : chunk.oldStart;
      const targetOldLines = opts.invert ? chunk.newLines : chunk.oldLines;
      const targetNewStart = opts.invert ? chunk.oldStart : chunk.newStart;
      const targetNewLines = opts.invert ? chunk.oldLines : chunk.newLines;

      while (beforeLines.length < targetOldStart - 1) beforeLines.push('');
      while (afterLines.length < targetNewStart - 1) afterLines.push('');

      hunkTexts.push(
        `@@ -${targetOldStart},${targetOldLines} +${targetNewStart},${targetNewLines} @@`,
      );

      let newLineCursor = targetNewStart;
      let rangeStart: number | null = null;
      let rangeEnd = 0;

      for (const ch of chunk.changes) {
        const rawText = ch.content.slice(1);
        const mappedType =
          ch.type === 'normal'
            ? 'normal'
            : opts.invert
              ? ch.type === 'del'
                ? 'add'
                : 'del'
              : ch.type;

        if (mappedType === 'normal') {
          hunkTexts.push(` ${rawText}`);
          beforeLines.push(rawText);
          afterLines.push(rawText);
          if (rangeStart !== null) {
            addedLineRanges.push([rangeStart, rangeEnd]);
            rangeStart = null;
          }
          newLineCursor += 1;
        } else if (mappedType === 'del') {
          hunkTexts.push(`-${rawText}`);
          beforeLines.push(rawText);
          changesCount += 1;
          if (rangeStart !== null) {
            addedLineRanges.push([rangeStart, rangeEnd]);
            rangeStart = null;
          }
        } else {
          hunkTexts.push(`+${rawText}`);
          afterLines.push(rawText);
          addedCountTotal += 1;
          changesCount += 1;
          if (rangeStart === null) rangeStart = newLineCursor;
          rangeEnd = newLineCursor;
          newLineCursor += 1;
        }
      }
      if (rangeStart !== null) {
        addedLineRanges.push([rangeStart, rangeEnd]);
      }
    }

    if (addedCountTotal === 0 || addedLineRanges.length === 0) continue;

    const patchBody = hunkTexts.join('\n');
    const fileHeader = `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}`;
    diffChunks.push(`${fileHeader}\n${patchBody}`);
    files.push({
      path: filePath,
      addedLineRanges,
      beforeContent: beforeLines.join('\n'),
      afterContent: afterLines.join('\n'),
      patchBody,
      changesCount,
    });
  }

  if (files.length === 0) return null;
  return {
    diff: `${diffChunks.join('\n')}\n`,
    files,
  };
}

export function invertUnifiedDiff(rawPatchText: string): InvertedDiffResult | null {
  return buildCirclDiffFromPatch(rawPatchText, { invert: true });
}

interface CirclApiRow {
  row: {
    id: string;
    title?: string | null;
    description?: string | null;
    cwe?: string[] | null;
    patches?: Array<{ url?: string; patch_text_b64?: string }> | null;
  };
}

export async function loadCirclCweCases(
  opts: {
    cacheDir?: string;
    limit?: number;
    includeNegativeControls?: number;
    refresh?: boolean;
  } = {},
): Promise<CirclBenchCase[]> {
  const cacheDir = resolve(
    opts.cacheDir ?? join(process.cwd(), 'eval-datasets', 'circl-cwe-patch'),
  );
  const refresh = opts.refresh === true;
  const rows: CirclApiRow['row'][] = [];
  for (let i = 0; i < CIRCL_TEST_URLS.length; i++) {
    const raw = await fetchTextCached(
      CIRCL_TEST_URLS[i]!,
      join(cacheDir, `test-page-${i}.json`),
      refresh,
    );
    const parsed = JSON.parse(raw) as { rows?: CirclApiRow[] };
    for (const entry of parsed.rows ?? []) {
      rows.push(entry.row);
    }
  }

  interface Candidate {
    id: string;
    cwe: string[];
    title: string;
    patchText: string;
    inverted: InvertedDiffResult;
  }

  const candidates: Candidate[] = [];
  for (const r of rows) {
    const cwes = (r.cwe ?? []).filter(Boolean);
    const b64 = r.patches?.[0]?.patch_text_b64;
    if (cwes.length === 0 || !b64) continue;
    const patchText = Buffer.from(b64, 'base64').toString('utf-8');
    const inverted = invertUnifiedDiff(patchText);
    if (!inverted) continue;
    if (inverted.diff.length < 250 || inverted.diff.length > 6000) continue;
    if (inverted.files.length > 4) continue;
    candidates.push({
      id: r.id,
      cwe: cwes,
      title: (r.title ?? r.description ?? r.id).slice(0, 120),
      patchText,
      inverted,
    });
  }

  const selected = stratifyRoundRobin(candidates, (c) => c.cwe[0]!, opts.limit);
  const out: CirclBenchCase[] = [];

  for (const c of selected) {
    const beforeFiles = new Map<string, string>();
    const afterFiles = new Map<string, string>();
    const truths: CirclGroundTruth[] = [];
    for (const f of c.inverted.files) {
      beforeFiles.set(f.path, f.beforeContent);
      afterFiles.set(f.path, f.afterContent);
      // Merge contiguous/nearby hunks per file into file-level vulnerability targets
      // anchored on added hunk ranges so each modified vulnerable file represents 1 truth.
      const firstRange = f.addedLineRanges[0]!;
      const lastRange = f.addedLineRanges[f.addedLineRanges.length - 1]!;
      truths.push({
        file_path: f.path,
        line_range: [firstRange[0], lastRange[1]] as const,
        cwe: c.cwe,
        title: `${c.cwe.join('/')} vulnerability: ${c.title}`,
      });
    }
    out.push({
      case_id: `circl-vuln:${c.id}`,
      advisory_id: c.id,
      cwe: c.cwe,
      title: c.title,
      is_negative_control: false,
      diff: c.inverted.diff,
      filesApi: c.inverted.files.map((f) => ({
        filename: f.path,
        changes: f.changesCount,
        patch: f.patchBody,
      })),
      beforeFiles,
      afterFiles,
      truths,
    });
  }

  const negLimit = opts.includeNegativeControls ?? 0;
  let negAdded = 0;
  for (const c of selected) {
    if (negAdded >= negLimit) break;
    const forward = buildCirclDiffFromPatch(c.patchText, { invert: false });
    if (!forward) continue;
    const beforeFiles = new Map<string, string>();
    const afterFiles = new Map<string, string>();
    for (const f of forward.files) {
      beforeFiles.set(f.path, f.beforeContent);
      afterFiles.set(f.path, f.afterContent);
    }
    out.push({
      case_id: `circl-fix-ctrl:${c.id}`,
      advisory_id: c.id,
      cwe: c.cwe,
      title: `Security fix (negative control): ${c.title}`,
      is_negative_control: true,
      diff: forward.diff,
      filesApi: forward.files.map((f) => ({
        filename: f.path,
        changes: f.changesCount,
        patch: f.patchBody,
      })),
      beforeFiles,
      afterFiles,
      truths: [],
    });
    negAdded += 1;
  }

  return out;
}
