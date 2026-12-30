export const STATUS_CONTEXT = 'codex-review-gate';
export const CODEX_BOT_LOGIN = 'chatgpt-codex-connector';
export const CODEX_BOT_USER_ID = 199175422;
export const TARGET_BASE_BRANCH = 'main';
export const DEFAULT_MAX_PAGES = 20;
export const MAX_SHARED_HEAD_PRS = 10;

export const FULL_SHA_RE = /^[0-9a-f]{40}$/;
export const POSITIVE_PR_NUMBER_RE = /^[1-9]\d*$/;
export const REPO_FULL_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const MAX_STATUS_DESCRIPTION_LENGTH = 140;
const RECEIPT_HEADLINE_RE =
  /^\s*Codex Review:\s*Didn't find any major issues\.\s*(?:\u{1F44D}|:\+1:)\s*$/mu;
const REVIEWED_COMMIT_RE = /^\s*(?:\*\*)?Reviewed commit:(?:\*\*)?\s*`?([0-9a-f]{10,40})`?\s*$/gim;
const SUMMARY_HTML_MARKER = '<!-- codex-pull-request-review-summary -->';
const SUMMARY_STATE_MARKER = '<!-- codex-review-state:v1';
const SUMMARY_STATE_RE = /<!--\s*codex-review-state:v1\s+(\{[\s\S]*?\})\s*-->/g;
const NEGATIVE_MARKER_RE =
  /something went wrong|automated review suggestions|codex-review-turn:[^:\s]+:findings|didn't review|could not review|failed to review|unable to review|usage limit|rate limit/i;
const RUNNING_STATUSES = new Set(['running', 'queued', 'in_progress', 'pending']);

/**
 * GraphQL Bot.login omits the `[bot]` suffix that REST/webhook payloads include.
 * Match typename, login, and numeric databaseId together to prevent spoofing.
 */
export function isTrustedCodexActor(actor) {
  return (
    actor !== null &&
    typeof actor === 'object' &&
    actor.typename === 'Bot' &&
    actor.login === CODEX_BOT_LOGIN &&
    actor.databaseId === CODEX_BOT_USER_ID
  );
}

function extractReviewedCommits(body) {
  if (typeof body !== 'string') return [];
  const commits = [];
  REVIEWED_COMMIT_RE.lastIndex = 0;
  let match = REVIEWED_COMMIT_RE.exec(body);
  while (match !== null) {
    commits.push(match[1].toLowerCase());
    match = REVIEWED_COMMIT_RE.exec(body);
  }
  return commits;
}

export function parseCodexReceiptComment(body) {
  if (typeof body !== 'string' || body.length === 0) {
    return { matched: false, reason: 'empty_body' };
  }
  if (NEGATIVE_MARKER_RE.test(body)) {
    return { matched: false, reason: 'negative_marker_present' };
  }
  if (!RECEIPT_HEADLINE_RE.test(body)) {
    return { matched: false, reason: 'missing_positive_headline' };
  }
  const commits = extractReviewedCommits(body);
  if (commits.length === 0) {
    return { matched: false, reason: 'missing_reviewed_commit' };
  }
  const uniqueCommits = new Set(commits);
  if (uniqueCommits.size > 1) {
    return { matched: false, reason: 'conflicting_reviewed_commits' };
  }
  return { matched: true, commitSha: commits[0] };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateSummarySection(section, required) {
  if (section === null || section === undefined) {
    return required ? { valid: false, error: 'missing_section' } : { valid: true, active: false };
  }
  if (!isPlainObject(section)) {
    return { valid: false, error: 'section_not_object' };
  }
  const commitSha = section.commit_sha;
  const status = section.status;
  const hasAnyFindings = section.has_any_findings;
  const hasUnresolvedFindings = section.has_unresolved_findings;

  const isAllNull =
    commitSha === null &&
    status === null &&
    hasAnyFindings === null &&
    hasUnresolvedFindings === null;
  if (!required && isAllNull) {
    return { valid: true, active: false };
  }

  if (
    commitSha !== null &&
    (typeof commitSha !== 'string' || !FULL_SHA_RE.test(commitSha.toLowerCase()))
  ) {
    return { valid: false, error: 'invalid_commit_sha' };
  }
  if (status !== null && typeof status !== 'string') {
    return { valid: false, error: 'invalid_status' };
  }
  if (hasAnyFindings !== null && typeof hasAnyFindings !== 'boolean') {
    return { valid: false, error: 'invalid_has_any_findings' };
  }
  if (hasUnresolvedFindings !== null && typeof hasUnresolvedFindings !== 'boolean') {
    return { valid: false, error: 'invalid_has_unresolved_findings' };
  }

  return {
    valid: true,
    active: true,
    commitSha: commitSha === null ? null : commitSha.toLowerCase(),
    status,
    hasAnyFindings,
    hasUnresolvedFindings,
  };
}

export function parseCodexSummaryComment(body) {
  if (typeof body !== 'string') {
    return { isSummary: false, valid: false };
  }
  if (!body.includes(SUMMARY_HTML_MARKER) && !body.includes(SUMMARY_STATE_MARKER)) {
    return { isSummary: false, valid: false };
  }
  SUMMARY_STATE_RE.lastIndex = 0;
  const matches = [];
  let match = SUMMARY_STATE_RE.exec(body);
  while (match !== null) {
    matches.push(match[1]);
    match = SUMMARY_STATE_RE.exec(body);
  }
  if (matches.length !== 1) {
    return {
      isSummary: true,
      valid: false,
      error: matches.length === 0 ? 'missing_state_json' : 'multiple_state_json_blocks',
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(matches[0]);
  } catch {
    return { isSummary: true, valid: false, error: 'invalid_state_json' };
  }
  if (!isPlainObject(parsed)) {
    return { isSummary: true, valid: false, error: 'state_not_object' };
  }
  const codeReview = validateSummarySection(parsed.code_review, true);
  if (!codeReview.valid) {
    return { isSummary: true, valid: false, error: `code_review:${codeReview.error}` };
  }
  const securityReview = validateSummarySection(parsed.security_review, false);
  if (!securityReview.valid) {
    return { isSummary: true, valid: false, error: `security_review:${securityReview.error}` };
  }
  return {
    isSummary: true,
    valid: true,
    codeReview,
    securityReview,
  };
}

export function isNegativeCodexIssueComment(body) {
  if (typeof body !== 'string' || !NEGATIVE_MARKER_RE.test(body)) {
    return { negative: false, commitShas: [] };
  }
  return { negative: true, commitShas: extractReviewedCommits(body) };
}

export function truncateStatusDescription(text) {
  const normalized = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= MAX_STATUS_DESCRIPTION_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_STATUS_DESCRIPTION_LENGTH - 3).trimEnd()}...`;
}

function parseTimestamp(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isNewerRecord(candidate, current) {
  if (current === null) return true;
  if (candidate.ts !== current.ts) return candidate.ts > current.ts;
  return candidate.databaseId > current.databaseId;
}

function matchesHeadSha(candidateSha, headSha) {
  if (typeof candidateSha !== 'string') return false;
  const normalized = candidateSha.toLowerCase();
  if (normalized.length < 10 || normalized.length > 40) return false;
  return headSha.startsWith(normalized);
}

function formatShortSha(sha) {
  return sha.slice(0, 10);
}

function isApprovalBeforeBoundary(ts, boundaries) {
  // Base-branch retargeting requires a strictly newer approval so a review of
  // a prior non-main diff never satisfies main. Push/force-push timestamps use
  // `>=` so same-second GitHub events do not false-fail.
  if (boundaries.baseRefChangedTs !== null && ts <= boundaries.baseRefChangedTs) return true;
  if (boundaries.forcePushedTs !== null && ts < boundaries.forcePushedTs) return true;
  if (boundaries.headPushedTs !== null && ts < boundaries.headPushedTs) return true;
  return false;
}

function getMinEditScopeTs(boundaries) {
  const candidates = [
    boundaries.baseRefChangedTs,
    boundaries.forcePushedTs,
    boundaries.headPushedTs,
  ].filter((value) => value !== null);
  if (candidates.length === 0) return null;
  return Math.max(...candidates);
}

export function evaluateCodexGate(snapshot, options = {}) {
  const targetBaseBranch = options.targetBaseBranch ?? TARGET_BASE_BRANCH;
  const eventAction = options.eventAction ?? '';
  const headSha = typeof snapshot?.headRefOid === 'string' ? snapshot.headRefOid.toLowerCase() : '';

  if (!FULL_SHA_RE.test(headSha)) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'invalid_head_sha',
      description: truncateStatusDescription(
        'Codex gate failed: PR head SHA is missing or invalid.',
      ),
    };
  }

  if (snapshot.state !== 'OPEN') {
    return {
      action: 'skip',
      reason: 'pr_not_open',
      description: `PR state is ${String(snapshot.state)}; skipping Codex gate.`,
    };
  }

  if (snapshot.baseRefName !== targetBaseBranch) {
    return {
      action: 'skip',
      reason: 'base_not_main',
      description: `PR base branch is ${String(snapshot.baseRefName)}; skipping Codex gate.`,
    };
  }

  if (snapshot.commentsTruncated || snapshot.reviewsTruncated || snapshot.timelineTruncated) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'pagination_incomplete',
      description: truncateStatusDescription(
        'Codex gate failed: PR comments, reviews, or timeline exceeded pagination limit.',
      ),
    };
  }

  const baseRefChangedTs =
    snapshot.latestBaseRefChangedAt == null
      ? null
      : parseTimestamp(snapshot.latestBaseRefChangedAt);
  const forcePushedTs =
    snapshot.latestForcePushedAt == null ? null : parseTimestamp(snapshot.latestForcePushedAt);
  const headPushedTs = snapshot.headPushedAt == null ? null : parseTimestamp(snapshot.headPushedAt);

  if (
    (snapshot.latestBaseRefChangedAt != null && baseRefChangedTs === null) ||
    (snapshot.latestForcePushedAt != null && forcePushedTs === null) ||
    (snapshot.headPushedAt != null && headPushedTs === null)
  ) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'unparseable_timeline_timestamp',
      description: truncateStatusDescription(
        'Codex gate failed: PR timeline or push timestamp could not be parsed.',
      ),
    };
  }

  const boundaries = { baseRefChangedTs, forcePushedTs, headPushedTs };
  const minEditScopeTs = getMinEditScopeTs(boundaries);
  const shortHead = formatShortSha(headSha);
  const tamperedReasons = [];
  let latestSummary = null;
  let latestPositiveReceipt = null;
  let hasStaleApproval = false;
  let staleCommitSha = null;
  const negativeIssueComments = [];
  const negativeReviews = [];

  for (const comment of snapshot.comments ?? []) {
    if (!isTrustedCodexActor(comment.author)) continue;

    const wasEdited =
      comment.lastEditedAt !== null ||
      comment.editor !== null ||
      comment.updatedAt !== comment.createdAt;
    const summaryParsed = parseCodexSummaryComment(comment.body);
    const editTs = parseTimestamp(comment.lastEditedAt ?? comment.updatedAt ?? comment.createdAt);
    const mentionsHead =
      typeof comment.body === 'string' &&
      (comment.body.toLowerCase().includes(shortHead) ||
        comment.body.toLowerCase().includes(headSha));

    if (summaryParsed.isSummary) {
      if (wasEdited && !isTrustedCodexActor(comment.editor)) {
        if (
          editTs === null ||
          minEditScopeTs === null ||
          editTs >= minEditScopeTs ||
          mentionsHead
        ) {
          tamperedReasons.push('tampered_summary_comment');
        }
        continue;
      }
      if (editTs === null) {
        tamperedReasons.push('unparseable_summary_timestamp');
        continue;
      }
      const record = {
        databaseId: Number(comment.databaseId ?? 0),
        ts: editTs,
        parsed: summaryParsed,
      };
      if (isNewerRecord(record, latestSummary)) {
        latestSummary = record;
      }
      continue;
    }

    const receipt = parseCodexReceiptComment(comment.body);
    const negativeCheck = isNegativeCodexIssueComment(comment.body);

    if (wasEdited) {
      if (!isTrustedCodexActor(comment.editor)) {
        // Detect any non-Codex edit in the current head window regardless of
        // remaining body markers or EVENT_ACTION so stripping markers cannot
        // bypass tamper detection on a subsequent run.
        if (
          editTs === null ||
          minEditScopeTs === null ||
          editTs >= minEditScopeTs ||
          mentionsHead
        ) {
          tamperedReasons.push('tampered_codex_comment');
        }
        continue;
      }
      // Codex never edits receipt comments; fail closed if it ever does.
      if (
        receipt.matched ||
        (typeof comment.body === 'string' && RECEIPT_HEADLINE_RE.test(comment.body))
      ) {
        tamperedReasons.push('tampered_receipt_comment');
        continue;
      }
      // Allow Codex-edited negative error comments to fall through so they are
      // still enforced against the head SHA.
    }

    const ts = parseTimestamp(comment.createdAt);
    if (receipt.matched) {
      if (ts === null) {
        tamperedReasons.push('unparseable_receipt_timestamp');
        continue;
      }
      if (matchesHeadSha(receipt.commitSha, headSha)) {
        if (isApprovalBeforeBoundary(ts, boundaries)) {
          hasStaleApproval = true;
          staleCommitSha = receipt.commitSha;
          continue;
        }
        const record = {
          databaseId: Number(comment.databaseId ?? 0),
          ts,
          commitSha: receipt.commitSha,
        };
        if (isNewerRecord(record, latestPositiveReceipt)) {
          latestPositiveReceipt = record;
        }
      } else {
        hasStaleApproval = true;
        staleCommitSha = receipt.commitSha;
      }
      continue;
    }

    if (negativeCheck.negative) {
      const explicitCommits = negativeCheck.commitShas;
      const targetsOtherCommitOnly =
        explicitCommits.length > 0 &&
        !explicitCommits.some((commit) => matchesHeadSha(commit, headSha));
      if (targetsOtherCommitOnly) {
        continue;
      }
      const negativeTs = wasEdited
        ? parseTimestamp(comment.lastEditedAt ?? comment.updatedAt ?? comment.createdAt)
        : ts;
      negativeIssueComments.push({
        databaseId: Number(comment.databaseId ?? 0),
        ts: negativeTs ?? Number.POSITIVE_INFINITY,
      });
    }
  }

  for (const review of snapshot.reviews ?? []) {
    if (!isTrustedCodexActor(review.author)) continue;
    const explicitCommits = extractReviewedCommits(review.body);
    const matchesCommit =
      matchesHeadSha(review.commitOid, headSha) ||
      explicitCommits.some((commit) => matchesHeadSha(commit, headSha));
    if (!matchesCommit) continue;

    // GitHub updates PullRequestReview.updatedAt on non-edit activity (e.g.
    // thread resolution), so rely on lastEditedAt/editor for review-body edits.
    const reviewWasEdited = review.lastEditedAt !== null || review.editor !== null;
    if (reviewWasEdited && !isTrustedCodexActor(review.editor)) {
      tamperedReasons.push('tampered_codex_review');
      continue;
    }

    if (review.state === 'CHANGES_REQUESTED' || review.state === 'COMMENTED') {
      const ts = parseTimestamp(review.submittedAt ?? review.createdAt);
      negativeReviews.push({
        databaseId: Number(review.databaseId ?? 0),
        state: review.state,
        ts: ts ?? Number.POSITIVE_INFINITY,
      });
    }
  }

  if (tamperedReasons.length > 0) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'edited_codex_comment',
      description: truncateStatusDescription(
        `Codex gate failed: edited or untrusted Codex comment detected (${tamperedReasons[0]}).`,
      ),
    };
  }

  if (latestSummary !== null) {
    if (!latestSummary.parsed.valid) {
      return {
        action: 'status',
        state: 'failure',
        reason: 'malformed_codex_summary',
        description: truncateStatusDescription(
          `Codex gate failed: malformed Codex summary state (${latestSummary.parsed.error}).`,
        ),
      };
    }

    const sec = latestSummary.parsed.securityReview;
    if (sec.active) {
      const secStatus = typeof sec.status === 'string' ? sec.status.toLowerCase() : '';
      if (RUNNING_STATUSES.has(secStatus)) {
        return {
          action: 'status',
          state: 'pending',
          reason: 'codex_security_review_running',
          description: truncateStatusDescription(
            `Waiting for Codex security review on ${shortHead}.`,
          ),
        };
      }
      if (
        secStatus !== 'completed' ||
        sec.hasAnyFindings !== false ||
        sec.hasUnresolvedFindings !== false
      ) {
        return {
          action: 'status',
          state: 'failure',
          reason: 'codex_security_review_negative',
          description: truncateStatusDescription(
            `Codex security review reported findings or failed on ${shortHead}.`,
          ),
        };
      }
      if (
        sec.commitSha === null ||
        !matchesHeadSha(sec.commitSha, headSha) ||
        isApprovalBeforeBoundary(latestSummary.ts, boundaries)
      ) {
        return {
          action: 'status',
          state: 'pending',
          reason: 'stale_codex_security_review',
          description: truncateStatusDescription(
            `Codex security review is stale; waiting for review of ${shortHead}.`,
          ),
        };
      }
    }
  }

  // If a newer full-SHA summary names a different commit that shares a short
  // receipt's prefix, treat that short receipt as belonging to the older commit
  // (mitigates SHA-1 prefix grinding).
  if (
    latestSummary !== null &&
    latestSummary.parsed.valid &&
    latestPositiveReceipt !== null &&
    latestPositiveReceipt.commitSha.length < 40
  ) {
    const summaryCommit = latestSummary.parsed.codeReview.commitSha;
    if (
      summaryCommit !== null &&
      summaryCommit.length === 40 &&
      !matchesHeadSha(summaryCommit, headSha) &&
      summaryCommit.startsWith(latestPositiveReceipt.commitSha) &&
      latestSummary.ts >= latestPositiveReceipt.ts
    ) {
      hasStaleApproval = true;
      staleCommitSha = summaryCommit;
      latestPositiveReceipt = null;
    }
  }

  let latestPositiveSummary = null;
  if (latestSummary !== null && latestSummary.parsed.valid) {
    const cr = latestSummary.parsed.codeReview;
    const crStatus = typeof cr.status === 'string' ? cr.status.toLowerCase() : '';
    if (
      cr.commitSha !== null &&
      crStatus === 'completed' &&
      cr.hasAnyFindings === false &&
      cr.hasUnresolvedFindings === false
    ) {
      if (
        matchesHeadSha(cr.commitSha, headSha) &&
        !isApprovalBeforeBoundary(latestSummary.ts, boundaries)
      ) {
        latestPositiveSummary = latestSummary;
      } else {
        hasStaleApproval = true;
        staleCommitSha = cr.commitSha;
      }
    }
  }

  const bestPositiveTs =
    latestPositiveReceipt !== null && latestPositiveSummary !== null
      ? Math.max(latestPositiveReceipt.ts, latestPositiveSummary.ts)
      : latestPositiveReceipt !== null
        ? latestPositiveReceipt.ts
        : latestPositiveSummary !== null
          ? latestPositiveSummary.ts
          : null;

  if (latestSummary !== null && latestSummary.parsed.valid) {
    const cr = latestSummary.parsed.codeReview;
    const crStatus = typeof cr.status === 'string' ? cr.status.toLowerCase() : '';
    const supersedesReceipt =
      latestPositiveReceipt === null || latestSummary.ts >= latestPositiveReceipt.ts;
    if (cr.commitSha === null && supersedesReceipt) {
      if (RUNNING_STATUSES.has(crStatus)) {
        return {
          action: 'status',
          state: 'pending',
          reason: 'codex_review_running',
          description: truncateStatusDescription(`Codex review is running on ${shortHead}.`),
        };
      }
      if (crStatus !== '' || cr.hasAnyFindings === true || cr.hasUnresolvedFindings === true) {
        return {
          action: 'status',
          state: 'failure',
          reason: 'codex_review_negative',
          description: truncateStatusDescription(
            `Codex review reported findings or did not complete cleanly on ${shortHead}.`,
          ),
        };
      }
    }
    if (cr.commitSha !== null && matchesHeadSha(cr.commitSha, headSha)) {
      if (RUNNING_STATUSES.has(crStatus) && supersedesReceipt) {
        return {
          action: 'status',
          state: 'pending',
          reason: 'codex_review_running',
          description: truncateStatusDescription(`Codex review is running on ${shortHead}.`),
        };
      }
      if (
        (crStatus !== 'completed' ||
          cr.hasAnyFindings !== false ||
          cr.hasUnresolvedFindings !== false) &&
        supersedesReceipt
      ) {
        return {
          action: 'status',
          state: 'failure',
          reason: 'codex_review_negative',
          description: truncateStatusDescription(
            `Codex review reported findings or did not complete cleanly on ${shortHead}.`,
          ),
        };
      }
    }
  }

  if (negativeReviews.some((review) => review.state === 'CHANGES_REQUESTED')) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'codex_changes_requested',
      description: truncateStatusDescription(`Codex requested changes on ${shortHead}.`),
    };
  }

  const threshold = bestPositiveTs ?? Number.NEGATIVE_INFINITY;
  if (negativeReviews.some((review) => review.state === 'COMMENTED' && review.ts >= threshold)) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'codex_review_findings',
      description: truncateStatusDescription(`Codex posted review findings on ${shortHead}.`),
    };
  }

  if (negativeIssueComments.some((comment) => comment.ts >= threshold)) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'codex_review_error',
      description: truncateStatusDescription(
        `Codex review reported an error or negative result on ${shortHead}.`,
      ),
    };
  }

  if (bestPositiveTs !== null) {
    const source =
      latestPositiveReceipt !== null && latestPositiveSummary !== null
        ? 'receipt + summary'
        : latestPositiveReceipt !== null
          ? 'receipt'
          : 'summary';
    return {
      action: 'status',
      state: 'success',
      reason: 'codex_approved',
      description: truncateStatusDescription(`Codex approved ${shortHead} (${source}).`),
    };
  }

  if (hasStaleApproval) {
    const staleShort = staleCommitSha ? formatShortSha(staleCommitSha) : 'prior commit';
    return {
      action: 'status',
      state: 'pending',
      reason: 'stale_codex_review',
      description: truncateStatusDescription(
        `Codex approval is stale (${staleShort}); waiting for review of ${shortHead}.`,
      ),
    };
  }

  if (eventAction === 'deleted') {
    return {
      action: 'status',
      state: 'failure',
      reason: 'codex_review_deleted',
      description: truncateStatusDescription(
        `Codex review comment was deleted; no valid approval remains for ${shortHead}.`,
      ),
    };
  }

  return {
    action: 'status',
    state: 'pending',
    reason: 'missing_codex_review',
    description: truncateStatusDescription(`Waiting for Codex review approval on ${shortHead}.`),
  };
}

/**
 * Aggregate gate decisions across all open PRs targeting the base branch that
 * share the same head SHA. Fails closed on any negative decision, keeps active
 * reviews pending, and preserves a valid approval against unreviewed fork clones.
 */
export function aggregateHeadDecisions(evaluations) {
  const entries = evaluations.filter(
    (entry) => entry && entry.decision && entry.decision.action !== 'skip',
  );
  if (entries.length === 0) {
    return (
      evaluations[0]?.decision ?? {
        action: 'skip',
        reason: 'no_open_prs',
        description: 'No open PRs targeting base branch.',
      }
    );
  }
  if (entries.length === 1) {
    return entries[0].decision;
  }

  const failing = entries.find(
    (entry) => entry.decision.state === 'failure' || entry.decision.state === 'error',
  );
  if (failing) {
    return {
      action: 'status',
      state: failing.decision.state,
      reason: failing.decision.reason,
      description: truncateStatusDescription(
        `PR #${failing.pullNumber}: ${failing.decision.description}`,
      ),
    };
  }

  const running = entries.find(
    (entry) =>
      entry.decision.state === 'pending' &&
      (entry.decision.reason === 'codex_review_running' ||
        entry.decision.reason === 'codex_security_review_running'),
  );
  if (running) {
    return {
      action: 'status',
      state: 'pending',
      reason: running.decision.reason,
      description: truncateStatusDescription(
        `PR #${running.pullNumber}: ${running.decision.description}`,
      ),
    };
  }

  const approved = entries.find((entry) => entry.decision.state === 'success');
  if (approved) {
    return {
      action: 'status',
      state: 'success',
      reason: approved.decision.reason,
      description: truncateStatusDescription(
        `PR #${approved.pullNumber}: ${approved.decision.description}`,
      ),
    };
  }

  return entries[0].decision;
}

export function parseGateEnv(env = {}) {
  const repository = env.GITHUB_REPOSITORY ?? '';
  if (!REPO_FULL_NAME_RE.test(repository)) {
    throw new Error(`Invalid GITHUB_REPOSITORY: ${repository}`);
  }
  const [owner, repo] = repository.split('/');

  const rawPrNumber = String(env.PR_NUMBER ?? '').trim();
  if (!POSITIVE_PR_NUMBER_RE.test(rawPrNumber)) {
    throw new Error(`Invalid PR_NUMBER: ${rawPrNumber}`);
  }
  const pullNumber = Number(rawPrNumber);

  const token = env.GITHUB_TOKEN ?? '';
  if (!token) {
    throw new Error('Missing GITHUB_TOKEN.');
  }

  const targetBaseBranch = env.TARGET_BASE_BRANCH || TARGET_BASE_BRANCH;
  const apiUrl = (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const graphqlUrl = (env.GITHUB_GRAPHQL_URL || `${apiUrl}/graphql`).replace(/\/+$/, '');
  const serverUrl = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const runId = env.GITHUB_RUN_ID ?? '';
  const targetUrl = runId ? `${serverUrl}/${repository}/actions/runs/${runId}` : undefined;
  const rawFallbackHeadSha = String(env.EVENT_HEAD_SHA ?? '')
    .trim()
    .toLowerCase();
  const fallbackHeadSha = FULL_SHA_RE.test(rawFallbackHeadSha) ? rawFallbackHeadSha : null;
  const rawPreviousHeadSha = String(env.EVENT_BEFORE_SHA ?? '')
    .trim()
    .toLowerCase();
  const previousHeadSha = FULL_SHA_RE.test(rawPreviousHeadSha) ? rawPreviousHeadSha : null;
  const rawGateMode = String(env.GATE_MODE ?? '')
    .trim()
    .toLowerCase();
  const gateMode = rawGateMode === '' ? 'evaluate' : rawGateMode;
  if (gateMode !== 'evaluate' && gateMode !== 'resolve' && gateMode !== 'reevaluate-sha') {
    throw new Error(`Invalid GATE_MODE: ${gateMode}`);
  }
  const rawExpectedHeadSha = String(env.EXPECTED_HEAD_SHA ?? '')
    .trim()
    .toLowerCase();
  const expectedHeadSha = FULL_SHA_RE.test(rawExpectedHeadSha) ? rawExpectedHeadSha : null;
  const rawTargetHeadSha = String(env.TARGET_HEAD_SHA ?? '')
    .trim()
    .toLowerCase();
  const targetHeadSha = FULL_SHA_RE.test(rawTargetHeadSha) ? rawTargetHeadSha : null;
  if (gateMode === 'reevaluate-sha' && targetHeadSha === null) {
    throw new Error(`Invalid TARGET_HEAD_SHA: ${String(env.TARGET_HEAD_SHA ?? '')}`);
  }
  const rawPreviousBaseRef = String(env.EVENT_PREVIOUS_BASE_REF ?? '').trim();
  const previousBaseRef = rawPreviousBaseRef.length > 0 ? rawPreviousBaseRef : null;

  return {
    owner,
    repo,
    repository,
    pullNumber,
    token,
    targetBaseBranch,
    apiUrl,
    graphqlUrl,
    serverUrl,
    runId,
    targetUrl,
    eventName: env.EVENT_NAME ?? '',
    eventAction: env.EVENT_ACTION ?? '',
    fallbackHeadSha,
    previousHeadSha,
    gateMode,
    expectedHeadSha,
    targetHeadSha,
    previousBaseRef,
    githubOutputPath: env.GITHUB_OUTPUT || undefined,
    stepSummaryPath: env.GITHUB_STEP_SUMMARY || undefined,
  };
}
