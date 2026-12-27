/**
 * Render a markdown summary comparing each config against a baseline.
 *
 * Win/loss colors (per the design spec, "same recall, lower cost"):
 *   🟢 — recall ≥ baseline AND cost < baseline × 0.75
 *   🟡 — recall ≥ baseline AND (cost < baseline  OR
 *        recall improved by >5pp AND cost didn't regress by >5%)
 *   🔴 — recall < baseline  OR  (recall flat AND cost up by >5%)
 *   ⚪ — within ±5% on both axes  OR  ambiguous tradeoff
 *        (recall improved AND cost regressed by >5%)
 *
 * 🔴 covers regression on EITHER axis: a recall drop is the spec's strict
 * case, and "same recall but the challenger costs >5% more" is also a
 * meaningful regression that the dogfood reviewer (PR #10 comment
 * 3295026563) called out should not silently render as ⚪.
 *
 * ⚪ also catches the mixed-result tradeoff (recall up, cost also up)
 * called out in PR #10 comment 3295156531 — a 5% recall gain at 2× cost
 * is not a clear win, so render it as ambiguous instead of 🟡.
 */
import type { EvalDomain, ScoreResult, SuiteAccuracyReport } from './types.js';

export interface RenderSummaryInput {
  timestamp: string;
  baseline_config: string;
  scores: readonly ScoreResult[];
}

const COST_WIN_RATIO = 0.75;
const INCONCLUSIVE_EPSILON = 0.05;

export function renderSummaryReport(input: RenderSummaryInput): string {
  const cases = unique(input.scores.map((s) => s.case_id));
  const configs = unique(input.scores.map((s) => s.config_name));
  // Fail fast if the named baseline isn't present in `scores`. A misspelled
  // baseline_config or a missing baseline run otherwise renders a table
  // where every challenger column shows the "no baseline available" branch
  // and `plants` silently shows 0 for every row — looks like a valid
  // report but every comparison is meaningless. See PR #10 comment 3295052527.
  if (!configs.includes(input.baseline_config)) {
    throw new Error(
      `baseline_config "${input.baseline_config}" not found in scores. ` +
        `Available configs: ${configs.join(', ') || '(none)'}`,
    );
  }
  const get = (caseId: string, cfg: string): ScoreResult | undefined =>
    input.scores.find((s) => s.case_id === caseId && s.config_name === cfg);

  const lines: string[] = [];
  lines.push(`# Eval run ${input.timestamp}`);
  lines.push('');
  lines.push(`Baseline: \`${input.baseline_config}\``);
  lines.push('');
  lines.push(`| Case | Plants | ${configs.join(' | ')} |`);
  lines.push(`| --- | --- | ${configs.map(() => '---').join(' | ')} |`);
  // Pre-flight: every case row must have a baseline run. Without it, the
  // `plants` count silently renders as 0 and challenger cells lose their
  // comparison. An incomplete eval matrix that looks valid is worse than
  // a hard fail — the operator can't tell the difference between "haiku
  // didn't catch anything" and "baseline didn't run". See PR #10 Codex P2
  // 3295092572.
  const casesMissingBaseline = cases.filter(
    (caseId) =>
      !input.scores.some((s) => s.case_id === caseId && s.config_name === input.baseline_config),
  );
  if (casesMissingBaseline.length > 0) {
    throw new Error(
      `baseline_config "${input.baseline_config}" is missing scores for ` +
        `${casesMissingBaseline.length} case(s): ${casesMissingBaseline.join(', ')}. ` +
        `Re-run the baseline for those cases, or remove them from the score input.`,
    );
  }
  for (const caseId of cases) {
    // `baseline` is guaranteed defined by the pre-flight check above.
    const baseline = get(caseId, input.baseline_config)!;
    const plants = baseline.tp + baseline.fn;
    const row: string[] = [caseId, String(plants)];
    for (const cfg of configs) {
      const s = get(caseId, cfg);
      if (!s) {
        row.push('—');
        continue;
      }
      if (cfg === input.baseline_config) {
        row.push(`R ${pct(s.recall)} / $${s.cost.cost_usd.toFixed(2)} (base)`);
      } else {
        row.push(formatCell(s, baseline));
      }
    }
    lines.push(`| ${row.join(' | ')} |`);
  }
  lines.push('');

  const hasArchOrRefMetrics = input.scores.some((s) => hasBreakdownMetrics(s));
  if (hasArchOrRefMetrics) {
    lines.push('## Architecture & Reference Metrics');
    lines.push('');
    lines.push(
      '| Case | Config | Det. Arch R | Sem. Arch R | Scanner/AI Dups | Citation Acc | Ref Read P | Ref Read R |',
    );
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const s of input.scores) {
      if (!s.metrics) continue;
      lines.push(
        `| ${s.case_id} | ${s.config_name} | ${optPct(s.metrics.deterministic_arch_recall)} | ${optPct(s.metrics.semantic_arch_recall)} | ${s.metrics.scanner_ai_duplicates} | ${optPct(s.metrics.citation_accuracy)} | ${optPct(s.metrics.reference_read_precision)} | ${optPct(s.metrics.reference_read_recall)} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

function hasBreakdownMetrics(s: ScoreResult): boolean {
  const m = s.metrics;
  if (!m) return false;
  return (
    m.deterministic_arch_recall !== undefined ||
    m.semantic_arch_recall !== undefined ||
    m.citation_accuracy !== undefined ||
    m.reference_read_precision !== undefined ||
    m.reference_read_recall !== undefined ||
    m.scanner_ai_duplicates > 0
  );
}

function optPct(v: number | undefined): string {
  return v === undefined ? '—' : pct(v);
}

function formatCell(s: ScoreResult, baseline: ScoreResult): string {
  // Strict comparison: any recall drop below baseline is a 🔴 regression.
  // The earlier `>= baseline.recall - INCONCLUSIVE_EPSILON` softened this and
  // let a 4pp drop sneak through as ⚪. See PR #10 comment 3294915018.
  const recallOK = s.recall >= baseline.recall;
  const recallEqual = Math.abs(s.recall - baseline.recall) <= INCONCLUSIVE_EPSILON;
  const costRatio = baseline.cost.cost_usd === 0 ? 1 : s.cost.cost_usd / baseline.cost.cost_usd;
  let icon = '⚪';
  if (!recallOK) icon = '🔴';
  else if (costRatio < COST_WIN_RATIO) icon = '🟢';
  else if (costRatio < 1 - INCONCLUSIVE_EPSILON) icon = '🟡';
  // Spec's 4 cells don't cover "recall improved + cost neutral". The default
  // ⚪ would silently misrepresent a recall win. Surface a genuine recall
  // improvement at flat-or-reduced cost as 🟡; when cost regressed
  // significantly alongside the recall gain, render ⚪ instead — a 5%
  // recall gain at 2× cost is an ambiguous tradeoff, not a clear win.
  // See PR #10 comments 3294976845 and 3295156531.
  else if (!recallEqual && s.recall > baseline.recall) {
    icon = costRatio > 1 + INCONCLUSIVE_EPSILON ? '⚪' : '🟡';
  }
  // Same-recall-but-cost-regressed should not silently render as ⚪. The
  // previous branch here unconditionally set `⚪` (a no-op since that's
  // already the default), masking the case where a challenger keeps recall
  // flat but pays >5% more. Flag it as 🔴 — it's a regression on the cost
  // axis. See PR #10 comment 3295026563.
  else if (recallEqual && costRatio > 1 + INCONCLUSIVE_EPSILON) icon = '🔴';
  const recallDelta =
    s.recall >= baseline.recall
      ? `+${pct(s.recall - baseline.recall)}`
      : `-${pct(baseline.recall - s.recall)}`;
  const costPct = Math.round((costRatio - 1) * 100);
  const costStr = costPct > 0 ? `+${costPct}%` : `${costPct}%`;
  return `R ${pct(s.recall)} (${recallDelta}) / $${s.cost.cost_usd.toFixed(2)} (${costStr}) ${icon}`;
}

function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

function unique<T>(arr: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const x of arr) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

/**
 * Render a clean, emoji-free Markdown capability accuracy scorecard across all
 * evaluated domains and cases.
 */
export function renderCapabilityScorecard(
  report: SuiteAccuracyReport,
  domainOf?: (caseId: string) => EvalDomain,
): string {
  const lines: string[] = [];
  lines.push(`# Vor Capability Accuracy Scorecard (${report.suite})`);
  lines.push('');
  lines.push(
    `- Timestamp: \`${report.timestamp}\` | Model: \`${report.model}\` | Cases: \`${report.totals.cases}\``,
  );
  const cachePart =
    report.totals.cache_hit_rate !== undefined
      ? ` | Cache Hit: \`${pct(report.totals.cache_hit_rate)}\``
      : '';
  lines.push(
    `- Totals: Recall \`${pct(report.totals.recall)}\` | Precision \`${pct(report.totals.precision)}\` | F1 \`${pct(report.totals.f1)}\` | TP/FP/FN \`${report.totals.tp}/${report.totals.fp}/${report.totals.fn}\` | Neg-Ctrl FP \`${report.totals.negative_control_fp}\` | Cost \`$${report.totals.cost_usd.toFixed(4)}\`${cachePart}`,
  );
  lines.push('');
  lines.push('## Capability Accuracy Matrix');
  lines.push('');
  lines.push('| Domain | Cases | TP | FP | FN | Recall | Precision | F1 | FP/Case | Cost |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const d of report.domains) {
    lines.push(
      `| ${d.domain} | ${d.cases} | ${d.tp} | ${d.fp} | ${d.fn} | ${pct(d.recall)} | ${pct(d.precision)} | ${pct(d.f1)} | ${d.fp_per_case.toFixed(2)} | $${d.cost_usd.toFixed(4)} |`,
    );
  }
  lines.push('');

  lines.push('## Case Breakdown');
  lines.push('');
  lines.push('| Domain | Case | TP | FP | FN | Recall | Precision | F1 | Cost |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const sortedCases = [...report.cases].sort((a, b) => {
    const da = domainOf ? domainOf(a.case_id) : '';
    const db = domainOf ? domainOf(b.case_id) : '';
    const dCmp = da.localeCompare(db);
    return dCmp !== 0 ? dCmp : a.case_id.localeCompare(b.case_id);
  });
  for (const c of sortedCases) {
    const dom = domainOf ? domainOf(c.case_id) : '—';
    lines.push(
      `| ${dom} | ${c.case_id} | ${c.tp} | ${c.fp} | ${c.fn} | ${pct(c.recall)} | ${pct(c.precision)} | ${pct(c.f1)} | $${c.cost.cost_usd.toFixed(4)} |`,
    );
  }
  lines.push('');

  if (report.cases.some((s) => hasBreakdownMetrics(s))) {
    lines.push('## Architecture & Reference Metrics');
    lines.push('');
    lines.push(
      '| Case | Config | Det. Arch R | Sem. Arch R | Scanner/AI Dups | Citation Acc | Ref Read P | Ref Read R |',
    );
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const s of sortedCases) {
      if (!s.metrics) continue;
      lines.push(
        `| ${s.case_id} | ${s.config_name} | ${optPct(s.metrics.deterministic_arch_recall)} | ${optPct(s.metrics.semantic_arch_recall)} | ${s.metrics.scanner_ai_duplicates} | ${optPct(s.metrics.citation_accuracy)} | ${optPct(s.metrics.reference_read_precision)} | ${optPct(s.metrics.reference_read_recall)} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}
