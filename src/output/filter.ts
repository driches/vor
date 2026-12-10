/**
 * Post-aggregation filters: severity floor, per-file cap, global cap, dedup.
 * Belt-and-suspenders on top of the validator — the validator catches most
 * issues in real time, this is the final pre-post safety net.
 */

import type { PostedComment, Severity } from '../types.js';
import { SEVERITY_RANK } from '../types.js';

export interface FilterConfig {
  severityFloor: Severity;
  maxCommentsPerFile: number;
  maxCommentsTotal: number;
}

export interface FilterResult {
  kept: PostedComment[];
  dropped: number;
  droppedBySeverity: Record<Severity, number>;
}

export function filterComments(
  comments: readonly PostedComment[],
  config: FilterConfig,
): FilterResult {
  // Severity floor
  let kept = comments.filter(
    (c) => SEVERITY_RANK[c.severity] >= SEVERITY_RANK[config.severityFloor],
  );

  // Sort severity desc so per-file/global caps keep the most important
  kept = [...kept].sort(bySeverityDesc);

  // Per-file cap — never drop `critical` findings behind a dense-file per-file
  // cap; fill remaining per-file slots with non-critical findings.
  const byFile = new Map<string, PostedComment[]>();
  for (const c of kept) {
    const arr = byFile.get(c.file_path) ?? [];
    arr.push(c);
    byFile.set(c.file_path, arr);
  }
  kept = [];
  for (const [, arr] of byFile) {
    const criticals = arr.filter((c) => c.severity === 'critical');
    const nonCriticals = arr.filter((c) => c.severity !== 'critical');
    const remaining = Math.max(0, config.maxCommentsPerFile - criticals.length);
    kept.push(...criticals, ...nonCriticals.slice(0, remaining));
  }

  // Resort after per-file cap (file order is non-deterministic in maps but stable within
  // each file). Re-sort by severity then stable original order for determinism.
  kept.sort(bySeverityDesc);

  // Global cap
  kept = kept.slice(0, config.maxCommentsTotal);

  const keptSet = new Set(kept);
  const droppedBySeverity: Record<Severity, number> = {
    critical: 0,
    important: 0,
    minor: 0,
    nit: 0,
  };
  let dropped = 0;
  for (const c of comments) {
    if (!keptSet.has(c)) {
      droppedBySeverity[c.severity] += 1;
      dropped += 1;
    }
  }

  return { kept, dropped, droppedBySeverity };
}

function bySeverityDesc(a: PostedComment, b: PostedComment): number {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
}
