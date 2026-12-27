import { Box, Text } from 'ink';
import type { PrDetail, PrReviewResult, ReviewLogEntry } from '../../ports/pr-workbench.js';
import {
  SEVERITY_ORDER,
  computeViewportWindow,
  doesPrReviewMatchDetail,
  findingKey,
  formatRelativeTime,
  formatShortTime,
  renderDiffBar,
  sanitizeTerminalText,
  selectedFindings,
  selectedSummaryFindings,
  severityBadgeColor,
  summaryFindingKey,
  truncateText,
  wrapTerminalLines,
  type PrSubTab,
} from '../state.js';
import { TUI_THEME } from '../theme.js';
import { DiffView, EMPTY_FINDINGS } from './DiffView.js';
import { VorBannerLogo } from './VorLogo.js';

export interface PrDetailPaneProps {
  pr: PrDetail | null;
  loading: boolean;
  error: string | null;
  focused: boolean;
  width: number;
  height: number;
  subTab: PrSubTab;
  scrollOffset: number;
  fileIndex: number;
  threadIndex: number;
  findingIndex: number;
  reviewRunning: boolean;
  reviewLogs: readonly ReviewLogEntry[];
  reviewResult: PrReviewResult | null;
  triageSelection: Record<string, boolean>;
  summaryTriageSelection?: Record<string, boolean>;
  trustPrCode?: boolean;
}

export function PrDetailPane({
  pr,
  loading,
  error,
  focused,
  width,
  height,
  subTab,
  scrollOffset,
  fileIndex,
  threadIndex,
  findingIndex,
  reviewRunning,
  reviewLogs,
  reviewResult,
  triageSelection,
  summaryTriageSelection = {},
  trustPrCode = false,
}: PrDetailPaneProps) {
  const innerWidth = Math.max(20, width - 4);
  const bannerRows = pr ? 2 : 0;
  const bodyHeight = Math.max(4, height - 4 - bannerRows);
  const totalFindingsCount =
    (reviewResult?.findings.length ?? 0) + (reviewResult?.summaryFindings.length ?? 0);

  const subTabs: Array<{ id: PrSubTab; label: string }> = [
    { id: 'overview', label: '[o] Overview' },
    { id: 'diff', label: `[f] Diff (${pr?.files.length ?? 0})` },
    { id: 'threads', label: `[t] Threads (${pr?.threads.length ?? 0})` },
    { id: 'review', label: `[v] Vor Review (${totalFindingsCount})` },
  ];

  const bar = pr ? renderDiffBar(pr.additions, pr.deletions, 10) : null;

  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      borderStyle="round"
      borderColor={focused ? TUI_THEME.brand : TUI_THEME.borderDim}
      paddingX={1}
    >
      {pr && bar ? (
        <Box flexDirection="column" marginBottom={0}>
          <Box justifyContent="space-between">
            <Text bold color={TUI_THEME.text} wrap="truncate-end">
              {truncateText(`#${pr.number} ${pr.title}`, Math.max(16, innerWidth - 22))}
            </Text>
            <Box gap={1}>
              <Text color={TUI_THEME.green}>{`+${pr.additions}`}</Text>
              <Text color={TUI_THEME.red}>{`-${pr.deletions}`}</Text>
              <Box>
                <Text color={TUI_THEME.green}>{bar.plus}</Text>
                <Text color={TUI_THEME.red}>{bar.minus}</Text>
                <Text color={TUI_THEME.dim}>{bar.empty}</Text>
              </Box>
            </Box>
          </Box>
          <Box gap={1}>
            <Text color={pr.merged ? TUI_THEME.brand : pr.draft ? TUI_THEME.dim : TUI_THEME.green}>
              {pr.merged
                ? '● merged'
                : pr.draft
                  ? '○ draft'
                  : pr.state === 'closed'
                    ? '● closed'
                    : '● open'}
            </Text>
            <Text color={TUI_THEME.dim}>·</Text>
            <Text color={TUI_THEME.muted}>{`@${sanitizeTerminalText(pr.author)}`}</Text>
            <Text color={TUI_THEME.dim}>·</Text>
            <Text color={TUI_THEME.brandBright}>
              {`${sanitizeTerminalText(pr.baseRef)} ← ${sanitizeTerminalText(pr.headRef)}`}
            </Text>
          </Box>
        </Box>
      ) : null}

      <Box gap={2}>
        {subTabs.map((tab) => (
          <Text
            key={tab.id}
            bold={subTab === tab.id}
            color={subTab === tab.id ? TUI_THEME.brandBright : TUI_THEME.dim}
            underline={subTab === tab.id}
          >
            {tab.label}
          </Text>
        ))}
      </Box>

      {error ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.red} wrap="wrap">
            {sanitizeTerminalText(error)}
          </Text>
        </Box>
      ) : loading ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.muted}>Loading PR details…</Text>
        </Box>
      ) : !pr ? (
        <Box marginTop={1}>
          <Text color={TUI_THEME.muted}>Select a pull request on the left.</Text>
        </Box>
      ) : subTab === 'overview' ? (
        <OverviewTab pr={pr} width={innerWidth} height={bodyHeight} scrollOffset={scrollOffset} />
      ) : subTab === 'diff' ? (
        <DiffView
          files={pr.files}
          fileIndex={fileIndex}
          scrollOffset={scrollOffset}
          width={innerWidth}
          height={bodyHeight}
          // Match both head and base SHA so retargeted PRs never show stale
          // LEFT-side annotations on unrelated deleted lines.
          // addressing #5066925067, #5068466434 (Codex review).
          findings={
            doesPrReviewMatchDetail(reviewResult, pr) ? reviewResult!.findings : EMPTY_FINDINGS
          }
          threads={pr.threads}
        />
      ) : subTab === 'threads' ? (
        <ThreadsTab
          pr={pr}
          width={innerWidth}
          height={bodyHeight}
          threadIndex={threadIndex}
          scrollOffset={scrollOffset}
        />
      ) : (
        <VorReviewTab
          pr={pr}
          width={innerWidth}
          height={bodyHeight}
          running={reviewRunning}
          logs={reviewLogs}
          result={reviewResult}
          findingIndex={findingIndex}
          scrollOffset={scrollOffset}
          triageSelection={triageSelection}
          summaryTriageSelection={summaryTriageSelection}
          trustPrCode={trustPrCode}
        />
      )}
    </Box>
  );
}

function OverviewTab({
  pr,
  width,
  height,
  scrollOffset,
}: {
  pr: PrDetail;
  width: number;
  height: number;
  scrollOffset: number;
}) {
  const lines: Array<{ text: string; color?: string; bold?: boolean }> = [];
  if (pr.labels.length > 0) {
    lines.push({
      text: truncateText(`Labels: ${pr.labels.join(' · ')}`, width),
      color: TUI_THEME.coral,
    });
    lines.push({ text: '' });
  }
  lines.push({ text: 'DESCRIPTION', bold: true, color: TUI_THEME.brand });
  // Wrap all description lines (headings, checklists, paragraphs) before
  // slicing the scrollable viewport so long warnings are never truncated away.
  // addressing #5066786354 (Codex review).
  const descLines = (pr.body || '(no description)').split(/\r?\n/);
  for (const dl of descLines) {
    const trimmed = dl.trim();
    if (/^#{1,3}\s+/.test(trimmed)) {
      const heading = trimmed.replace(/^#{1,3}\s+/, '');
      for (const segment of wrapTerminalLines(heading, Math.max(10, width))) {
        lines.push({ text: segment, bold: true, color: TUI_THEME.brandBright });
      }
    } else if (/^[-*]\s+\[[xX]\]\s+/.test(trimmed)) {
      const item = trimmed.replace(/^[-*]\s+\[[xX]\]\s+/, '');
      const wrapped = wrapTerminalLines(item, Math.max(10, width - 4));
      wrapped.forEach((segment, idx) => {
        lines.push({
          text: `${idx === 0 ? '  ✓ ' : '    '}${segment}`,
          color: TUI_THEME.green,
        });
      });
    } else if (/^[-*]\s+\[\s\]\s+/.test(trimmed)) {
      const item = trimmed.replace(/^[-*]\s+\[\s\]\s+/, '');
      const wrapped = wrapTerminalLines(item, Math.max(10, width - 4));
      wrapped.forEach((segment, idx) => {
        lines.push({
          text: `${idx === 0 ? '  ○ ' : '    '}${segment}`,
          color: TUI_THEME.muted,
        });
      });
    } else {
      const wrapped = wrapTerminalLines(dl, Math.max(10, width));
      if (wrapped.length === 0) {
        lines.push({ text: '', color: TUI_THEME.text });
      } else {
        for (const segment of wrapped) {
          lines.push({ text: segment, color: TUI_THEME.text });
        }
      }
    }
  }
  if (pr.reviews.length > 0) {
    lines.push({ text: '' });
    lines.push({ text: `REVIEWS (${pr.reviews.length})`, bold: true, color: TUI_THEME.brand });
    for (const r of pr.reviews) {
      lines.push({
        text: truncateText(
          `${r.isVor ? '[VOR] ' : ''}@${r.author} · ${r.state} · ${formatShortTime(r.submittedAt)}`,
          width,
        ),
        color:
          r.state === 'APPROVED'
            ? TUI_THEME.green
            : r.state === 'CHANGES_REQUESTED'
              ? TUI_THEME.red
              : TUI_THEME.muted,
      });
      // Render submitted review bodies wrapped to viewport width so users can
      // read explanations behind summary-only approvals or change requests.
      // addressing #5066761633 (Codex review).
      if (r.body.trim()) {
        for (const bl of r.body.split(/\r?\n/)) {
          const wrapped = wrapTerminalLines(bl, Math.max(10, width - 2));
          if (wrapped.length === 0) {
            lines.push({ text: '', color: TUI_THEME.text });
          } else {
            for (const segment of wrapped) {
              lines.push({ text: `  ${segment}`, color: TUI_THEME.text });
            }
          }
        }
      }
    }
  }
  if (pr.issueComments.length > 0) {
    lines.push({ text: '' });
    lines.push({
      text: `CONVERSATION (${pr.issueComments.length})`,
      bold: true,
      color: TUI_THEME.brand,
    });
    for (const c of pr.issueComments) {
      lines.push({
        text: truncateText(`@${c.author} · ${formatRelativeTime(c.createdAt)}`, width),
        color: TUI_THEME.coral,
      });
      // Keep every line of general PR comments and wrap to terminal width so
      // rebuttals past line 4 remain reachable by scrolling.
      // addressing #5066698011 (Codex review).
      for (const bl of c.body.split(/\r?\n/)) {
        const wrapped = wrapTerminalLines(bl, Math.max(10, width - 2));
        if (wrapped.length === 0) {
          lines.push({ text: '', color: TUI_THEME.text });
        } else {
          for (const segment of wrapped) {
            lines.push({ text: `  ${segment}`, color: TUI_THEME.text });
          }
        }
      }
    }
  }

  const maxScroll = Math.max(0, lines.length - height);
  const clamped = Math.min(Math.max(scrollOffset, 0), maxScroll);
  const visible = lines.slice(clamped, clamped + height);

  return (
    <Box flexDirection="column" marginTop={1} height={height}>
      {visible.map((l, idx) => (
        <Text key={idx} bold={l.bold} color={l.color} wrap="truncate-end">
          {l.text}
        </Text>
      ))}
    </Box>
  );
}

function ThreadsTab({
  pr,
  width,
  height,
  threadIndex,
  scrollOffset,
}: {
  pr: PrDetail;
  width: number;
  height: number;
  threadIndex: number;
  scrollOffset: number;
}) {
  if (pr.threads.length === 0) {
    return (
      <Box marginTop={1}>
        <Text color={TUI_THEME.muted}>No inline review threads on this pull request.</Text>
      </Box>
    );
  }

  const safeIdx = Math.min(Math.max(threadIndex, 0), pr.threads.length - 1);
  const listHeight = Math.max(4, Math.floor(height * 0.45));
  const win = computeViewportWindow(pr.threads.length, safeIdx, listHeight);
  const selected = pr.threads[safeIdx]!;
  // Flatten all comments into wrapped terminal lines so both long comment
  // bodies and replies beyond the first page remain reachable via scrolling.
  // addressing #5063026085, #5063218846 (Codex review).
  const replyLines: Array<{ text: string; color: string; bold?: boolean }> = [];
  const bodyWidth = Math.max(10, width - 2);
  for (const c of selected.comments) {
    replyLines.push({
      text: truncateText(`@${c.author} · ${formatRelativeTime(c.createdAt)}`, width),
      color: TUI_THEME.coral,
      bold: true,
    });
    const paragraphs = c.body.split(/\r?\n/);
    for (const para of paragraphs) {
      if (!para.trim()) continue;
      for (const wrapped of wrapTerminalLines(para, bodyWidth)) {
        replyLines.push({ text: `  ${wrapped}`, color: TUI_THEME.text });
      }
    }
  }
  const replyAreaHeight = Math.max(2, height - listHeight - 2);
  const maxLineStart = Math.max(0, replyLines.length - replyAreaHeight);
  const lineStart = Math.min(Math.max(scrollOffset, 0), maxLineStart);
  const visibleLines = replyLines.slice(lineStart, lineStart + replyAreaHeight);

  return (
    <Box flexDirection="column" marginTop={1} height={height}>
      <Box flexDirection="column" height={listHeight}>
        {pr.threads.slice(win.start, win.end).map((t, idx) => {
          const actual = win.start + idx;
          const isSel = actual === safeIdx;
          const first = t.comments[0];
          const label = `${t.path}:${t.line ?? t.originalLine ?? '?'}${t.outdated ? ' [outdated]' : ''}`;
          return (
            <Box
              key={t.id}
              gap={1}
              {...(isSel ? { backgroundColor: TUI_THEME.rowHighlightBg } : {})}
            >
              <Text color={isSel ? TUI_THEME.brand : TUI_THEME.dim}>{isSel ? '▸' : ' '}</Text>
              <Text color={t.isVorFinding ? TUI_THEME.brand : TUI_THEME.coral}>
                {t.isVorFinding ? 'VOR' : 'USR'}
              </Text>
              <Text
                bold={isSel}
                color={isSel ? TUI_THEME.text : TUI_THEME.muted}
                wrap="truncate-end"
              >
                {truncateText(
                  `${label} (${t.comments.length}) — @${first?.author ?? '?'}`,
                  width - 8,
                )}
              </Text>
            </Box>
          );
        })}
      </Box>

      <Box
        flexDirection="column"
        borderStyle="single"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderColor={TUI_THEME.borderDim}
      >
        <Text bold color={TUI_THEME.brandBright}>
          {`${sanitizeTerminalText(selected.path)}:${selected.line ?? selected.originalLine ?? '?'} · ${selected.comments.length} comment(s) · lines ${replyLines.length === 0 ? 0 : lineStart + 1}-${lineStart + visibleLines.length}/${replyLines.length} · n/p:scroll · c:reply`}
        </Text>
        {visibleLines.map((entry, i) => (
          <Text key={i} color={entry.color} bold={Boolean(entry.bold)} wrap="truncate-end">
            {entry.text}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

function VorReviewTab({
  pr,
  width,
  height,
  running,
  logs,
  result,
  findingIndex,
  scrollOffset,
  triageSelection,
  summaryTriageSelection,
  trustPrCode,
}: {
  pr: PrDetail;
  width: number;
  height: number;
  running: boolean;
  logs: readonly ReviewLogEntry[];
  result: PrReviewResult | null;
  findingIndex: number;
  scrollOffset: number;
  triageSelection: Record<string, boolean>;
  summaryTriageSelection: Record<string, boolean>;
  trustPrCode: boolean;
}) {
  if (running) {
    const tail = logs.slice(-Math.max(1, height - 4));
    return (
      <Box flexDirection="column" marginTop={1} height={height}>
        <Text bold color={TUI_THEME.coral}>
          {`● Running Vor review on ${pr.owner}/${pr.repo}#${pr.number}…`}
        </Text>
        <Text color={TUI_THEME.dim}>Live orchestrator logs (redacted):</Text>
        <Box flexDirection="column" marginTop={1}>
          {tail.length === 0 ? (
            <Text color={TUI_THEME.muted}>Waiting for first log line…</Text>
          ) : (
            tail.map((entry, idx) => (
              <Text
                key={idx}
                color={entry.level === 'debug' ? TUI_THEME.dim : TUI_THEME.muted}
                wrap="truncate-end"
              >
                {truncateText(`[${entry.level}] ${entry.message}`, width)}
              </Text>
            ))
          )}
        </Box>
      </Box>
    );
  }

  if (!result) {
    return (
      <Box flexDirection="column" marginTop={1} height={height} gap={1}>
        <VorBannerLogo />
        <Text color={TUI_THEME.text}>
          {`Press R to run deterministic scanners + LLM review on PR #${pr.number}.`}
        </Text>
        <Text color={trustPrCode ? TUI_THEME.amber : TUI_THEME.muted}>
          {trustPrCode
            ? 'PR checkout trust: ON (local linters enabled) — press T to disable.'
            : 'PR checkout trust: OFF (safe mode; local linters skipped) — press T to enable.'}
        </Text>
        <Text color={TUI_THEME.muted}>
          Runs in dry-run mode — nothing posts to GitHub until you triage and submit (S).
        </Text>
      </Box>
    );
  }

  const findings = result.findings;
  const summaryFindings = result.summaryFindings ?? [];
  const chosenInline = selectedFindings(findings, triageSelection);
  const chosenSummary = selectedSummaryFindings(summaryFindings, summaryTriageSelection);
  const allItems = [
    ...findings.map((f, i) => ({
      kind: 'inline' as const,
      key: findingKey(f, i),
      checked: triageSelection[findingKey(f, i)] ?? true,
      severity: f.severity,
      category: f.category,
      title: f.title,
      location: `${f.file_path}:${f.line}`,
      detail: f.why_it_matters,
      remediation: f.remediation,
      suggestion: f.suggestion,
      tag: '',
    })),
    ...summaryFindings.map((f, i) => ({
      kind: 'summary' as const,
      key: summaryFindingKey(f, i),
      checked: summaryTriageSelection[summaryFindingKey(f, i)] ?? true,
      severity: f.severity,
      category: f.category,
      title: f.title,
      location: f.file_path,
      detail: f.description,
      remediation: undefined,
      suggestion: undefined,
      tag: f.kind === 'binary' ? '[binary] ' : '[rename] ',
    })),
  ];

  const countBySev = SEVERITY_ORDER.map((s) => ({
    s,
    n: allItems.filter((item) => item.severity === s).length,
  })).filter((x) => x.n > 0);
  const incompleteReview = result.ended !== 'summary_posted';

  if (allItems.length === 0) {
    return (
      <Box flexDirection="column" marginTop={1} height={height}>
        {incompleteReview ? (
          <Text color={TUI_THEME.amber} bold wrap="wrap">
            {`! Review ended early (${result.ended}) — coverage may be incomplete.`}
          </Text>
        ) : (
          <Text color={TUI_THEME.green} bold>
            ✓ No findings reported.
          </Text>
        )}
        <Text color={TUI_THEME.muted}>
          {`${result.turns} turns · $${result.costUsd.toFixed(4)} · ${result.ended}`}
        </Text>
        <Text color={TUI_THEME.dim}>
          Press R to re-run or S to submit an approval/comment review.
        </Text>
      </Box>
    );
  }

  const safeIdx = Math.min(Math.max(findingIndex, 0), allItems.length - 1);
  const listHeight = Math.max(4, Math.floor(height * 0.45));
  const win = computeViewportWindow(allItems.length, safeIdx, listHeight);
  const active = allItems[safeIdx]!;
  const chosenCount = chosenInline.length + chosenSummary.length;

  // Wrap full finding explanation, remediation, and suggestion into a
  // scrollable viewport instead of truncating at two terminal lines.
  // addressing #5063135290 (Codex review).
  const detailLines: string[] = [
    ...wrapTerminalLines(active.detail, width),
    ...(active.remediation ? wrapTerminalLines(`Refactor: ${active.remediation}`, width) : []),
    ...(active.suggestion ? wrapTerminalLines(`Suggestion: ${active.suggestion}`, width) : []),
  ];
  const detailRows = Math.max(2, height - listHeight - (incompleteReview ? 5 : 4));
  const maxDetailStart = Math.max(0, detailLines.length - detailRows);
  const detailStart = Math.min(Math.max(0, scrollOffset), maxDetailStart);
  const visibleDetail = detailLines.slice(detailStart, detailStart + detailRows);
  const isScrollable = detailLines.length > detailRows;

  return (
    <Box flexDirection="column" marginTop={1} height={height}>
      {incompleteReview ? (
        <Text color={TUI_THEME.amber} bold wrap="truncate-end">
          {truncateText(
            `! Review ended early (${result.ended}) — coverage may be incomplete.`,
            width,
          )}
        </Text>
      ) : null}
      <Box justifyContent="space-between">
        <Text color={TUI_THEME.text}>
          {`${allItems.length} finding(s) · ${chosenCount} selected · ${result.turns} turns · $${result.costUsd.toFixed(4)}`}
        </Text>
        <Box gap={1}>
          {countBySev.map(({ s, n }) => (
            <Text key={s} bold color={severityBadgeColor(s)}>
              {`${n}${s[0]}`}
            </Text>
          ))}
        </Box>
      </Box>

      <Box flexDirection="column" height={listHeight}>
        {allItems.slice(win.start, win.end).map((item, idx) => {
          const actual = win.start + idx;
          const isSel = actual === safeIdx;
          return (
            <Box
              key={item.key}
              gap={1}
              {...(isSel ? { backgroundColor: TUI_THEME.rowHighlightBg } : {})}
            >
              <Text color={isSel ? TUI_THEME.brand : TUI_THEME.dim}>{isSel ? '▸' : ' '}</Text>
              <Text color={item.checked ? TUI_THEME.green : TUI_THEME.dim}>
                {item.checked ? '[✓]' : '[ ]'}
              </Text>
              <Text bold color={severityBadgeColor(item.severity)}>
                {item.severity.slice(0, 4)}
              </Text>
              <Text bold={isSel} color={TUI_THEME.text} wrap="truncate-end">
                {truncateText(
                  `${item.tag}${item.title} (${item.location})`,
                  Math.max(10, width - 16),
                )}
              </Text>
            </Box>
          );
        })}
      </Box>

      <Box
        flexDirection="column"
        borderStyle="single"
        borderBottom={false}
        borderLeft={false}
        borderRight={false}
        borderColor={TUI_THEME.borderDim}
      >
        <Text bold color={severityBadgeColor(active.severity)}>
          {`[${active.severity} · ${active.category}] ${active.tag}${sanitizeTerminalText(active.title)}`}
        </Text>
        <Text color={TUI_THEME.dim}>
          {active.kind === 'inline'
            ? `${sanitizeTerminalText(active.location)} · d:jump · Space:toggle · a:all · x:none · S:submit`
            : `${sanitizeTerminalText(active.location)} · non-inline summary finding · Space:toggle · a:all · x:none · S:submit`}
        </Text>
        {visibleDetail.map((line, i) => (
          <Text key={i} color={TUI_THEME.text} wrap="truncate-end">
            {line}
          </Text>
        ))}
        {isScrollable ? (
          <Text color={TUI_THEME.dim}>
            {`lines ${detailStart + 1}-${detailStart + visibleDetail.length}/${detailLines.length} · n/p:scroll`}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}
