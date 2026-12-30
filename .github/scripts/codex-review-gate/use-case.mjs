import {
  DEFAULT_MAX_PAGES,
  FULL_SHA_RE,
  MAX_SHARED_HEAD_PRS,
  STATUS_CONTEXT,
  aggregateHeadDecisions,
  evaluateCodexGate,
  truncateStatusDescription,
} from './domain.mjs';

async function evaluateSurvivingSiblingsForSha({
  owner,
  repo,
  sha,
  targetBaseBranch,
  token,
  apiUrl,
  graphqlUrl,
  maxPages,
  sourceControl,
  onSiblingsConfirmed,
}) {
  const sharedPrsResult = await sourceControl.listOpenPullRequestsForHead({
    owner,
    repo,
    sha,
    targetBaseBranch,
    token,
    apiUrl,
    maxPages,
  });

  // Evaluate every currently associated open PR returned for `sha` so a PR
  // that returned to `sha` or reopened before this delayed job ran is not
  // dropped. Closed, off-base, or moved snapshots are filtered out below.
  // Addressing #219 (review comment 5102647664).
  const candidatePrNumbers = sharedPrsResult.pullNumbers;
  if (!sharedPrsResult.truncated && candidatePrNumbers.length === 0) {
    return null;
  }

  if (sharedPrsResult.truncated || candidatePrNumbers.length > MAX_SHARED_HEAD_PRS) {
    return {
      action: 'status',
      state: 'failure',
      reason: 'shared_head_limit_exceeded',
      description: truncateStatusDescription(
        `Codex gate failed: too many open PRs share head ${sha.slice(0, 10)}.`,
      ),
    };
  }

  if (typeof onSiblingsConfirmed === 'function') {
    onSiblingsConfirmed();
  }

  const targetHeadSha = sha.toLowerCase();
  const evaluations = [];
  for (const candidateNumber of candidatePrNumbers) {
    const siblingSnapshot = await sourceControl.fetchPullRequestSnapshot({
      owner,
      repo,
      pullNumber: candidateNumber,
      token,
      graphqlUrl,
      maxPages,
    });
    if (
      typeof siblingSnapshot.headRefOid !== 'string' ||
      siblingSnapshot.headRefOid.toLowerCase() !== targetHeadSha
    ) {
      continue;
    }
    const siblingDecision = evaluateCodexGate(siblingSnapshot, {
      eventAction: '',
      targetBaseBranch,
    });
    evaluations.push({ pullNumber: candidateNumber, decision: siblingDecision });
  }

  const decision = aggregateHeadDecisions(evaluations);
  return decision.action === 'skip' ? null : decision;
}

export async function resolveGateTargetsUseCase(config, ports) {
  const {
    owner,
    repo,
    pullNumber,
    token,
    targetBaseBranch,
    apiUrl,
    eventName,
    eventAction,
    fallbackHeadSha,
    previousHeadSha = null,
  } = config;
  const { sourceControl, logger } = ports;

  if (typeof fallbackHeadSha === 'string' && FULL_SHA_RE.test(fallbackHeadSha.toLowerCase())) {
    const headSha = fallbackHeadSha.toLowerCase();
    const beforeSha =
      eventAction === 'synchronize' &&
      typeof previousHeadSha === 'string' &&
      FULL_SHA_RE.test(previousHeadSha.toLowerCase()) &&
      previousHeadSha.toLowerCase() !== headSha
        ? previousHeadSha.toLowerCase()
        : '';
    return { headSha, beforeSha, shouldRun: true };
  }

  const head = await sourceControl.fetchPullRequestHead({
    owner,
    repo,
    pullNumber,
    token,
    apiUrl,
  });
  const headSha = typeof head?.headRefOid === 'string' ? head.headRefOid.trim().toLowerCase() : '';
  if (!FULL_SHA_RE.test(headSha)) {
    throw new Error(`Invalid PR head SHA for #${pullNumber}: ${String(head?.headRefOid ?? '')}`);
  }
  if (head.baseRefName !== targetBaseBranch) {
    logger.info(
      `codex-review-gate: skipped resolving PR #${pullNumber} (base_not_main: ${String(head.baseRefName)}).`,
    );
    return { headSha: '', beforeSha: '', shouldRun: false };
  }
  if (eventName === 'issue_comment' && head.state !== 'OPEN') {
    logger.info(
      `codex-review-gate: skipped resolving PR #${pullNumber} (pr_not_open: ${String(head.state)}).`,
    );
    return { headSha: '', beforeSha: '', shouldRun: false };
  }
  return { headSha, beforeSha: '', shouldRun: true };
}

export async function runReevaluateShaUseCase(config, ports) {
  const {
    owner,
    repo,
    pullNumber,
    token,
    targetBaseBranch,
    apiUrl,
    graphqlUrl,
    targetUrl,
    targetHeadSha,
  } = config;
  const maxPages = ports.maxPages ?? DEFAULT_MAX_PAGES;
  const { sourceControl, summarySink, logger } = ports;
  const normalizedTargetSha =
    typeof targetHeadSha === 'string' ? targetHeadSha.trim().toLowerCase() : '';
  if (!FULL_SHA_RE.test(normalizedTargetSha)) {
    throw new Error(`Invalid TARGET_HEAD_SHA: ${String(targetHeadSha ?? '')}`);
  }

  let siblingsConfirmed = false;
  let postingStatus = false;
  try {
    const decision = await evaluateSurvivingSiblingsForSha({
      owner,
      repo,
      sha: normalizedTargetSha,
      targetBaseBranch,
      token,
      apiUrl,
      graphqlUrl,
      maxPages,
      sourceControl,
      onSiblingsConfirmed: () => {
        siblingsConfirmed = true;
      },
    });
    if (decision === null) {
      const skipDecision = {
        action: 'skip',
        reason: 'no_surviving_siblings',
        description: `No open PRs targeting ${targetBaseBranch} remain on ${normalizedTargetSha.slice(0, 10)}.`,
      };
      logger.info(`codex-review-gate: skipped reevaluating ${normalizedTargetSha}`);
      summarySink.writeSummary([
        `### Codex Review Gate (previous head \`${normalizedTargetSha}\`)`,
        '',
        `- Action: skipped (\`${skipDecision.reason}\`)`,
      ]);
      return { decision: skipDecision, posted: false };
    }

    postingStatus = true;
    await sourceControl.postCommitStatus({
      owner,
      repo,
      sha: normalizedTargetSha,
      state: decision.state,
      description: decision.description,
      targetUrl,
      context: STATUS_CONTEXT,
      token,
      apiUrl,
    });
    postingStatus = false;

    logger.info(
      `codex-review-gate: previous head ${normalizedTargetSha} -> ${decision.state} (${decision.reason}): ${decision.description}`,
    );
    summarySink.writeSummary([
      `### Codex Review Gate (previous head \`${normalizedTargetSha}\`)`,
      '',
      `- Status: \`${decision.state}\` (\`${decision.reason}\`)`,
      `- Detail: ${decision.description}`,
    ]);
    return { decision, posted: true };
  } catch (error) {
    if (siblingsConfirmed && !postingStatus) {
      try {
        await sourceControl.postCommitStatus({
          owner,
          repo,
          sha: normalizedTargetSha,
          state: 'error',
          description: `Codex gate error: ${error instanceof Error ? error.message : String(error)}`,
          targetUrl,
          context: STATUS_CONTEXT,
          token,
          apiUrl,
        });
      } catch {
        /* Preserve the original failure when best-effort error status reporting also fails. */
      }
    }
    throw error;
  }
}

export async function runCodexGateUseCase(config, ports) {
  const {
    owner,
    repo,
    pullNumber,
    token,
    targetBaseBranch,
    apiUrl,
    graphqlUrl,
    targetUrl,
    eventAction,
    fallbackHeadSha,
    previousHeadSha = null,
    expectedHeadSha = null,
    previousBaseRef = null,
  } = config;
  const maxPages = ports.maxPages ?? DEFAULT_MAX_PAGES;
  const { sourceControl, summarySink, logger } = ports;
  const normalizedExpectedHeadSha =
    typeof expectedHeadSha === 'string' && FULL_SHA_RE.test(expectedHeadSha.trim().toLowerCase())
      ? expectedHeadSha.trim().toLowerCase()
      : null;

  let resolvedMeta = null;
  let postingStatus = false;
  let hasSurvivingOpenSiblings = false;
  let result;

  try {
    const snapshot = await sourceControl.fetchPullRequestSnapshot({
      owner,
      repo,
      pullNumber,
      token,
      graphqlUrl,
      maxPages,
      onHeadResolved: (meta) => {
        resolvedMeta = meta;
      },
    });

    // When serialized under a concurrency group keyed by `expectedHeadSha`,
    // never write a commit status for a different SHA if the PR moved since the
    // resolve job ran; only re-evaluate surviving siblings on the locked SHA.
    // Addressing #219 (review comment 5102586210).
    if (
      normalizedExpectedHeadSha !== null &&
      typeof snapshot.headRefOid === 'string' &&
      snapshot.headRefOid.toLowerCase() !== normalizedExpectedHeadSha
    ) {
      const survivingDecision = await evaluateSurvivingSiblingsForSha({
        owner,
        repo,
        sha: normalizedExpectedHeadSha,
        targetBaseBranch,
        token,
        apiUrl,
        graphqlUrl,
        maxPages,
        sourceControl,
        onSiblingsConfirmed: () => {
          hasSurvivingOpenSiblings = true;
        },
      });
      if (survivingDecision === null) {
        const skipDecision = {
          action: 'skip',
          reason: 'head_sha_moved',
          description: `PR #${pullNumber} moved off ${normalizedExpectedHeadSha.slice(0, 10)}; no surviving siblings remain.`,
        };
        logger.info(
          `codex-review-gate: skipped PR #${pullNumber} (${skipDecision.reason}): ${skipDecision.description}`,
        );
        summarySink.writeSummary([
          `### Codex Review Gate (PR #${pullNumber})`,
          '',
          `- Action: skipped (\`${skipDecision.reason}\`)`,
          `- Detail: ${skipDecision.description}`,
        ]);
        return { decision: skipDecision, snapshot, posted: false };
      }

      postingStatus = true;
      await sourceControl.postCommitStatus({
        owner,
        repo,
        sha: normalizedExpectedHeadSha,
        state: survivingDecision.state,
        description: survivingDecision.description,
        targetUrl,
        context: STATUS_CONTEXT,
        token,
        apiUrl,
      });
      postingStatus = false;

      logger.info(
        `codex-review-gate: PR #${pullNumber} moved off ${normalizedExpectedHeadSha}; surviving siblings -> ${survivingDecision.state} (${survivingDecision.reason})`,
      );
      summarySink.writeSummary([
        `### Codex Review Gate (PR #${pullNumber} moved off \`${normalizedExpectedHeadSha}\`)`,
        '',
        `- Status: \`${survivingDecision.state}\` (\`${survivingDecision.reason}\`)`,
        `- Detail: ${survivingDecision.description}`,
      ]);
      return { decision: survivingDecision, snapshot, posted: true };
    }

    const primaryDecision = evaluateCodexGate(snapshot, {
      eventAction,
      targetBaseBranch,
    });

    let decision = primaryDecision;
    let shouldEvaluateSiblings = true;

    if (primaryDecision.action === 'skip') {
      // Closing a duplicate PR or retargeting it off the base branch removes it
      // from aggregation, so re-evaluate any surviving open siblings on that SHA.
      // Addressing #219 (review comments 5102463628, 5102586220).
      const canReevaluateSiblings =
        typeof snapshot.headRefOid === 'string' &&
        FULL_SHA_RE.test(snapshot.headRefOid.toLowerCase()) &&
        ((primaryDecision.reason === 'pr_not_open' && snapshot.baseRefName === targetBaseBranch) ||
          (primaryDecision.reason === 'base_not_main' &&
            (eventAction === 'edited' || previousBaseRef === targetBaseBranch)));

      if (!canReevaluateSiblings) {
        logger.info(
          `codex-review-gate: skipped PR #${pullNumber} (${primaryDecision.reason}): ${primaryDecision.description}`,
        );
        summarySink.writeSummary([
          `### Codex Review Gate (PR #${pullNumber})`,
          '',
          `- Action: skipped (\`${primaryDecision.reason}\`)`,
          `- Detail: ${primaryDecision.description}`,
        ]);
        return { decision: primaryDecision, snapshot, posted: false };
      }

      // Closing a duplicate PR that shared a head SHA removes it from aggregation,
      // so re-evaluate any surviving open siblings targeting the base branch.
      // Addressing #219 (review comment 5102463628).
      const survivingDecision = await evaluateSurvivingSiblingsForSha({
        owner,
        repo,
        sha: snapshot.headRefOid,
        targetBaseBranch,
        token,
        apiUrl,
        graphqlUrl,
        maxPages,
        sourceControl,
        onSiblingsConfirmed: () => {
          hasSurvivingOpenSiblings = true;
        },
      });
      if (survivingDecision === null) {
        logger.info(
          `codex-review-gate: skipped PR #${pullNumber} (${primaryDecision.reason}): ${primaryDecision.description}`,
        );
        summarySink.writeSummary([
          `### Codex Review Gate (PR #${pullNumber})`,
          '',
          `- Action: skipped (\`${primaryDecision.reason}\`)`,
          `- Detail: ${primaryDecision.description}`,
        ]);
        return { decision: primaryDecision, snapshot, posted: false };
      }
      decision = survivingDecision;
      shouldEvaluateSiblings = false;
    }

    if (shouldEvaluateSiblings && primaryDecision.reason === 'invalid_head_sha') {
      throw new Error(primaryDecision.description);
    }

    if (shouldEvaluateSiblings) {
      const sharedPrsResult = await sourceControl.listOpenPullRequestsForHead({
        owner,
        repo,
        sha: snapshot.headRefOid,
        targetBaseBranch,
        token,
        apiUrl,
        maxPages,
      });

      const siblingPrNumbers = sharedPrsResult.pullNumbers.filter((num) => num !== pullNumber);
      if (sharedPrsResult.truncated || siblingPrNumbers.length > MAX_SHARED_HEAD_PRS) {
        decision = {
          action: 'status',
          state: 'failure',
          reason: 'shared_head_limit_exceeded',
          description: truncateStatusDescription(
            `Codex gate failed: too many open PRs share head ${snapshot.headRefOid.slice(0, 10)}.`,
          ),
        };
      } else if (siblingPrNumbers.length > 0) {
        const targetHeadSha = snapshot.headRefOid.toLowerCase();
        const evaluations = [{ pullNumber, decision: primaryDecision }];
        for (const siblingNumber of siblingPrNumbers) {
          const siblingSnapshot = await sourceControl.fetchPullRequestSnapshot({
            owner,
            repo,
            pullNumber: siblingNumber,
            token,
            graphqlUrl,
            maxPages,
          });
          // Recheck the fetched sibling head SHA to guard against stacked PRs or a
          // concurrent push moving the sibling off `snapshot.headRefOid` between
          // associated-PR lookup and GraphQL snapshot fetch. Addressing #219 (review).
          if (
            typeof siblingSnapshot.headRefOid !== 'string' ||
            siblingSnapshot.headRefOid.toLowerCase() !== targetHeadSha
          ) {
            continue;
          }
          // Sibling PRs are evaluated without the triggering PR's transient EVENT_ACTION.
          const siblingDecision = evaluateCodexGate(siblingSnapshot, {
            eventAction: '',
            targetBaseBranch,
          });
          evaluations.push({ pullNumber: siblingNumber, decision: siblingDecision });
        }
        decision = aggregateHeadDecisions(evaluations);
      }
    }

    postingStatus = true;
    await sourceControl.postCommitStatus({
      owner,
      repo,
      sha: snapshot.headRefOid,
      state: decision.state,
      description: decision.description,
      targetUrl,
      context: STATUS_CONTEXT,
      token,
      apiUrl,
    });
    postingStatus = false;

    logger.info(
      `codex-review-gate: PR #${pullNumber} head ${snapshot.headRefOid} -> ${decision.state} (${decision.reason}): ${decision.description}`,
    );
    summarySink.writeSummary([
      `### Codex Review Gate (PR #${pullNumber})`,
      '',
      `- Head commit: \`${snapshot.headRefOid}\``,
      `- Fork PR: \`${String(snapshot.isCrossRepository)}\``,
      `- Status: \`${decision.state}\` (\`${decision.reason}\`)`,
      `- Detail: ${decision.description}`,
    ]);
    result = { decision, snapshot, posted: true };
  } catch (error) {
    if (!postingStatus) {
      const resolvedOpenMain =
        resolvedMeta !== null &&
        resolvedMeta.state === 'OPEN' &&
        resolvedMeta.baseRefName === targetBaseBranch &&
        typeof resolvedMeta.headRefOid === 'string' &&
        FULL_SHA_RE.test(resolvedMeta.headRefOid.toLowerCase());
      const resolvedHasSurviving =
        hasSurvivingOpenSiblings &&
        resolvedMeta !== null &&
        typeof resolvedMeta.headRefOid === 'string' &&
        FULL_SHA_RE.test(resolvedMeta.headRefOid.toLowerCase());

      const candidateSha =
        resolvedOpenMain || resolvedHasSurviving
          ? resolvedMeta.headRefOid
          : resolvedMeta === null && fallbackHeadSha !== null && FULL_SHA_RE.test(fallbackHeadSha)
            ? fallbackHeadSha
            : null;
      const targetSha =
        normalizedExpectedHeadSha !== null
          ? hasSurvivingOpenSiblings ||
            (candidateSha !== null && candidateSha.toLowerCase() === normalizedExpectedHeadSha)
            ? normalizedExpectedHeadSha
            : null
          : candidateSha;

      if (targetSha !== null) {
        try {
          await sourceControl.postCommitStatus({
            owner,
            repo,
            sha: targetSha,
            state: 'error',
            description: `Codex gate error: ${error instanceof Error ? error.message : String(error)}`,
            targetUrl,
            context: STATUS_CONTEXT,
            token,
            apiUrl,
          });
        } catch {
          /* Preserve the original failure when best-effort error status reporting also fails. */
        }
      }
    }
    throw error;
  }

  // When a sibling PR advances via synchronize, re-evaluate surviving open PRs
  // on the previous head SHA in a separate try/catch so a failure here cannot
  // overwrite the current head status. Addressing #219 (review comment 5102511227).
  const normalizedPreviousHeadSha =
    typeof previousHeadSha === 'string' ? previousHeadSha.trim().toLowerCase() : '';
  const shouldReevaluatePreviousHead =
    eventAction === 'synchronize' &&
    result.snapshot.baseRefName === targetBaseBranch &&
    FULL_SHA_RE.test(normalizedPreviousHeadSha) &&
    normalizedPreviousHeadSha !== result.snapshot.headRefOid.toLowerCase();

  if (shouldReevaluatePreviousHead) {
    let prevSiblingsConfirmed = false;
    let postingPreviousStatus = false;
    try {
      const previousDecision = await evaluateSurvivingSiblingsForSha({
        owner,
        repo,
        sha: normalizedPreviousHeadSha,
        targetBaseBranch,
        token,
        apiUrl,
        graphqlUrl,
        maxPages,
        sourceControl,
        onSiblingsConfirmed: () => {
          prevSiblingsConfirmed = true;
        },
      });
      if (previousDecision !== null) {
        postingPreviousStatus = true;
        await sourceControl.postCommitStatus({
          owner,
          repo,
          sha: normalizedPreviousHeadSha,
          state: previousDecision.state,
          description: previousDecision.description,
          targetUrl,
          context: STATUS_CONTEXT,
          token,
          apiUrl,
        });
        postingPreviousStatus = false;

        logger.info(
          `codex-review-gate: previous head ${normalizedPreviousHeadSha} -> ${previousDecision.state} (${previousDecision.reason}): ${previousDecision.description}`,
        );
        summarySink.writeSummary([
          '',
          `- Previous head re-evaluated: \`${normalizedPreviousHeadSha}\` -> \`${previousDecision.state}\` (\`${previousDecision.reason}\`)`,
        ]);
      }
    } catch (error) {
      if (prevSiblingsConfirmed && !postingPreviousStatus) {
        try {
          await sourceControl.postCommitStatus({
            owner,
            repo,
            sha: normalizedPreviousHeadSha,
            state: 'error',
            description: `Codex gate error: ${error instanceof Error ? error.message : String(error)}`,
            targetUrl,
            context: STATUS_CONTEXT,
            token,
            apiUrl,
          });
        } catch {
          /* Preserve the original failure when best-effort error status reporting also fails. */
        }
      }
      throw error;
    }
  }

  return result;
}
