/**
 * Ground-truth matcher and optional LLM semantic judge for Hugging Face
 * real-world code-review and CVE patch datasets (`Qodo/PR-Review-Bench` and
 * `CIRCL/vulnerability-cwe-patch`).
 */
import { createProvider } from '../../src/llm/index.js';
import type { PostedComment } from '../../src/types.js';

export interface HfTruthTarget {
  id: string;
  file_path: string;
  line_range: readonly [number, number];
  title: string;
  description?: string;
}

export interface HfCaseScore {
  case_id: string;
  dataset: 'qodo' | 'circl' | 'circl-negative-control';
  subgroup: string;
  truth_count: number;
  finding_count: number;
  /** Location-overlap TP (same file + line range within slack). */
  loc_tp: number;
  loc_fn: number;
  loc_fp: number;
  /** Semantic judge TP/FP (falls back to location overlap if judge disabled). */
  judge_tp: number;
  judge_fn: number;
  judge_fp: number;
  /** Valid real issues found by Vor outside the benchmark's ground-truth list. */
  real_unlisted_issues: number;
  recall: number;
  precision: number;
  adjusted_precision: number;
  matched_truths: Array<{ truth_id: string; finding_index: number; reason: string }>;
  missed_truths: HfTruthTarget[];
  false_positives: Array<{
    finding_index: number;
    file_path: string;
    line: number;
    title: string;
    reason: string;
  }>;
}

const DEFAULT_LINE_SLACK = 12;

function locationOverlaps(
  finding: PostedComment,
  truth: HfTruthTarget,
  lineSlack: number,
  allowLeftSide: boolean,
): boolean {
  if (!allowLeftSide && finding.side !== 'RIGHT') return false;
  if (finding.file_path !== truth.file_path) return false;
  const fStart = finding.start_line ?? finding.line;
  const fEnd = finding.line;
  const [tStart, tEnd] = truth.line_range;
  return fStart <= tEnd + lineSlack && fEnd >= tStart - lineSlack;
}

function scoreByLocationOverlap(
  truths: readonly HfTruthTarget[],
  findings: readonly PostedComment[],
  lineSlack: number,
  allowLeftSide: boolean,
): {
  tp: number;
  fn: number;
  fp: number;
  matched: Array<{ truth_id: string; finding_index: number }>;
} {
  // Use Kuhn's maximum bipartite matching so finding order cannot suppress
  // valid disjoint matches under overlapping line-slack windows (#5066638899).
  const adj: number[][] = truths.map((t) => {
    const candidates: number[] = [];
    for (let i = 0; i < findings.length; i++) {
      if (locationOverlaps(findings[i]!, t, lineSlack, allowLeftSide)) {
        candidates.push(i);
      }
    }
    return candidates;
  });

  const findingToTruth = new Array<number>(findings.length).fill(-1);
  const tryAugment = (truthIdx: number, visited: boolean[]): boolean => {
    for (const findingIdx of adj[truthIdx]!) {
      if (visited[findingIdx]) continue;
      visited[findingIdx] = true;
      if (findingToTruth[findingIdx] === -1 || tryAugment(findingToTruth[findingIdx]!, visited)) {
        findingToTruth[findingIdx] = truthIdx;
        return true;
      }
    }
    return false;
  };

  for (let t = 0; t < truths.length; t++) {
    tryAugment(t, new Array<boolean>(findings.length).fill(false));
  }

  const matched: Array<{ truth_id: string; finding_index: number }> = [];
  for (let f = 0; f < findings.length; f++) {
    const t = findingToTruth[f]!;
    if (t >= 0) {
      matched.push({ truth_id: truths[t]!.id, finding_index: f });
    }
  }
  const tp = matched.length;
  const fn = truths.length - tp;
  const fp = findings.length - tp;
  return { tp, fn, fp, matched };
}

interface JudgeRawOutput {
  truth_matches: Array<{
    truth_id: string;
    finding_index: number | null;
    finding_indices?: number[];
    reason: string;
  }>;
  unmatched_assessments: Array<{
    finding_index: number;
    verdict: 'real_unlisted_issue' | 'false_positive';
    reason: string;
  }>;
}

const JUDGE_SYSTEM_PROMPT = [
  'You are an impartial code-review benchmark evaluator.',
  'Given ground-truth issues for a PR and Vor findings, determine:',
  '1) For each ground-truth issue, whether ANY finding identifies the SAME underlying bug, missing behavior, vulnerability, or rule violation on the same file (lines may shift slightly). If multiple findings identify distinct parts or components of the same ground-truth issue (e.g. a removed security guard AND its sibling no-op validator), put the primary index in `finding_index` and list ALL component indices (including the primary one) in `finding_indices` so valid companion findings are not misclassified as false positives. Conversely, if ONE consolidated finding explicitly covers multiple ground-truth issues (e.g. listing multiple offending lines for a line-length limit, multiple distinct rule violations on the same class, or duplicate ground-truth entries), match EVERY covered `truth_id` to that finding index.',
  '2) For any finding NOT covered by any `truth_matches` entry, decide whether it is a valid, actionable real defect outside the benchmark list (`real_unlisted_issue`) or spurious/incorrect/nit noise (`false_positive`). Note: on security-fix negative controls (`truths: []`), security complaints claiming the fixed code is still buggy are `false_positive`.',
  'Return strictly valid JSON with keys `truth_matches` and `unmatched_assessments` and no markdown wrapper.',
].join('\n');

async function runSemanticJudge(opts: {
  truths: readonly HfTruthTarget[];
  findings: readonly PostedComment[];
  isNegativeControl: boolean;
  anthropicApiKey: string;
}): Promise<JudgeRawOutput> {
  const provider = createProvider({ modelId: 'claude-haiku-4-5', apiKey: opts.anthropicApiKey });
  const payload = {
    is_negative_control: opts.isNegativeControl,
    ground_truth_issues: opts.truths.map((t) => ({
      truth_id: t.id,
      file_path: t.file_path,
      lines: `${t.line_range[0]}..${t.line_range[1]}`,
      title: t.title,
      description: t.description ?? '',
    })),
    vor_findings: opts.findings.map((f, index) => ({
      finding_index: index,
      file_path: f.file_path,
      line: f.line,
      side: f.side,
      severity: f.severity,
      category: f.category,
      title: f.title,
      why_it_matters: f.why_it_matters,
    })),
    required_json_schema: {
      truth_matches: [
        {
          truth_id: 'string',
          finding_index: 'number | null',
          finding_indices: 'number[] (all finding indices covering components of this truth)',
          reason: 'string',
        },
      ],
      unmatched_assessments: [
        {
          finding_index: 'number',
          verdict: 'real_unlisted_issue | false_positive',
          reason: 'string',
        },
      ],
    },
  };

  const resp = await provider.complete(
    [
      {
        role: 'user',
        content: JSON.stringify(payload, null, 2),
      },
    ],
    [],
    {
      model: 'claude-haiku-4-5',
      system: [{ text: JUDGE_SYSTEM_PROMPT, cache: false }],
      maxOutputTokens: 2048,
      temperature: 0,
    },
  );

  const cleaned = resp.text
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/, '');
  return parseJudgeJson(cleaned);
}

export function parseJudgeJson(raw: string): JudgeRawOutput {
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  const slice =
    firstBrace >= 0 && lastBrace > firstBrace ? raw.slice(firstBrace, lastBrace + 1) : raw;
  return JSON.parse(slice) as JudgeRawOutput;
}

export async function scoreHfCase(opts: {
  case_id: string;
  dataset: 'qodo' | 'circl' | 'circl-negative-control';
  subgroup: string;
  truths: readonly HfTruthTarget[];
  findings: readonly PostedComment[];
  allowLeftSide?: boolean;
  lineSlack?: number;
  anthropicApiKey?: string;
  useJudge?: boolean;
}): Promise<HfCaseScore> {
  const slack = opts.lineSlack ?? DEFAULT_LINE_SLACK;
  const allowLeft = opts.allowLeftSide ?? false;
  const loc = scoreByLocationOverlap(opts.truths, opts.findings, slack, allowLeft);

  if (
    !opts.useJudge ||
    !opts.anthropicApiKey ||
    (opts.truths.length === 0 && opts.findings.length === 0)
  ) {
    const recall = opts.truths.length === 0 ? 1 : loc.tp / opts.truths.length;
    const precision =
      opts.truths.length === 0
        ? loc.fp === 0
          ? 1
          : 0
        : loc.tp + loc.fp === 0
          ? 0
          : loc.tp / (loc.tp + loc.fp);
    const matchedIndices = new Set(loc.matched.map((m) => m.finding_index));
    const matchedTruthIds = new Set(loc.matched.map((m) => m.truth_id));
    return {
      case_id: opts.case_id,
      dataset: opts.dataset,
      subgroup: opts.subgroup,
      truth_count: opts.truths.length,
      finding_count: opts.findings.length,
      loc_tp: loc.tp,
      loc_fn: loc.fn,
      loc_fp: loc.fp,
      judge_tp: loc.tp,
      judge_fn: loc.fn,
      judge_fp: loc.fp,
      real_unlisted_issues: 0,
      recall,
      precision,
      adjusted_precision: precision,
      matched_truths: loc.matched.map((m) => ({
        truth_id: m.truth_id,
        finding_index: m.finding_index,
        reason: 'Location overlap',
      })),
      missed_truths: opts.truths.filter((t) => !matchedTruthIds.has(t.id)),
      false_positives: opts.findings
        .map((f, i) => ({ f, i }))
        .filter(({ i }) => !matchedIndices.has(i))
        .map(({ f, i }) => ({
          finding_index: i,
          file_path: f.file_path,
          line: f.line,
          title: f.title,
          reason: 'Did not overlap any ground truth target',
        })),
    };
  }

  const judged = await runSemanticJudge({
    truths: opts.truths,
    findings: opts.findings,
    isNegativeControl: opts.dataset === 'circl-negative-control',
    anthropicApiKey: opts.anthropicApiKey,
  });

  return aggregateJudgeOutput({
    case_id: opts.case_id,
    dataset: opts.dataset,
    subgroup: opts.subgroup,
    truths: opts.truths,
    findings: opts.findings,
    loc,
    judged,
  });
}

/**
 * Pure aggregation of semantic-judge output into `HfCaseScore`. Supports
 * `finding_indices` so multi-component findings matching a single ground-truth
 * issue are not penalized as false positives.
 */
export function aggregateJudgeOutput(opts: {
  case_id: string;
  dataset: 'qodo' | 'circl' | 'circl-negative-control';
  subgroup: string;
  truths: readonly HfTruthTarget[];
  findings: readonly PostedComment[];
  loc: { tp: number; fn: number; fp: number };
  judged: JudgeRawOutput;
}): HfCaseScore {
  const { judged } = opts;
  const matchedTruthIds = new Set<string>();
  const matchedFindingIndices = new Set<number>();
  const matched_truths: HfCaseScore['matched_truths'] = [];

  for (const m of judged.truth_matches ?? []) {
    if (matchedTruthIds.has(m.truth_id)) continue;
    const rawIndices: number[] = [];
    if (typeof m.finding_index === 'number' && Number.isInteger(m.finding_index)) {
      rawIndices.push(m.finding_index);
    }
    if (Array.isArray(m.finding_indices)) {
      for (const idx of m.finding_indices) {
        if (typeof idx === 'number' && Number.isInteger(idx)) {
          rawIndices.push(idx);
        }
      }
    }
    const valid = [...new Set(rawIndices)].filter((idx) => idx >= 0 && idx < opts.findings.length);
    if (valid.length === 0) continue;

    matchedTruthIds.add(m.truth_id);
    for (const idx of valid) {
      matchedFindingIndices.add(idx);
    }
    matched_truths.push({
      truth_id: m.truth_id,
      finding_index: valid[0]!,
      reason: m.reason,
    });
  }

  const verdictByIdx = new Map(
    (judged.unmatched_assessments ?? []).map((u) => [u.finding_index, u]),
  );
  let real_unlisted_issues = 0;
  const false_positives: HfCaseScore['false_positives'] = [];
  for (let i = 0; i < opts.findings.length; i++) {
    if (matchedFindingIndices.has(i)) continue;
    const assessment = verdictByIdx.get(i);
    if (assessment?.verdict === 'real_unlisted_issue') {
      real_unlisted_issues += 1;
    } else {
      const f = opts.findings[i]!;
      false_positives.push({
        finding_index: i,
        file_path: f.file_path,
        line: f.line,
        title: f.title,
        reason: assessment?.reason ?? 'Not matched to ground truth',
      });
    }
  }

  const judge_tp = matched_truths.length;
  const judge_fn = opts.truths.length - judge_tp;
  const judge_fp = false_positives.length;
  const matchedFindingCount = matchedFindingIndices.size;
  const strictFp = Math.max(0, opts.findings.length - matchedFindingCount);

  const recall = opts.truths.length === 0 ? 1 : judge_tp / opts.truths.length;
  const precision =
    opts.truths.length === 0
      ? strictFp === 0
        ? 1
        : 0
      : opts.findings.length === 0
        ? 0
        : matchedFindingCount / opts.findings.length;
  const adjusted_precision =
    opts.truths.length === 0
      ? judge_fp === 0
        ? 1
        : 0
      : matchedFindingCount + judge_fp === 0
        ? 1
        : matchedFindingCount / (matchedFindingCount + judge_fp);

  return {
    case_id: opts.case_id,
    dataset: opts.dataset,
    subgroup: opts.subgroup,
    truth_count: opts.truths.length,
    finding_count: opts.findings.length,
    loc_tp: opts.loc.tp,
    loc_fn: opts.loc.fn,
    loc_fp: opts.loc.fp,
    judge_tp,
    judge_fn,
    judge_fp,
    real_unlisted_issues,
    recall,
    precision,
    adjusted_precision,
    matched_truths,
    missed_truths: opts.truths.filter((t) => !matchedTruthIds.has(t.id)),
    false_positives,
  };
}
